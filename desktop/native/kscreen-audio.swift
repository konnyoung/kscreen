// kscreen-audio (macOS): captures what the Mac is playing without the kScreen app itself (so
// friends never hear their own voices back) and without other apps chosen by the user.
// Same command line as the Windows helper (kscreen-audio.cs):
//
//   kscreen-audio <pid> [--exclude discord,spotify]   PCM s16le 48 kHz stereo on stdout
//                                                     until stdin closes
//   kscreen-audio --list <pid>    JSON: [{ exe, name }] apps with audio open, minus <pid>'s app
//   kscreen-audio --probe         exit code 0 when this Mac can capture system audio
//
// ScreenCaptureKit does the capture: it needs only the Screen Recording permission, which the
// share itself already requires. An app is identified by its outermost bundle, so the helper
// processes of Electron/Chromium apps (where their sound comes from) count as the app.
//
// Built by scripts/build-audio-mac.js (Command Line Tools are enough, no Xcode).
import AppKit
import CoreAudio
import CoreMedia
import Foundation
import ScreenCaptureKit

func log(_ text: String) {
    FileHandle.standardError.write((text + "\n").data(using: .utf8)!)
}

// ---- apps -------------------------------------------------------------------------------------

func executablePath(_ pid: pid_t) -> String? {
    var buffer = [CChar](repeating: 0, count: 4096)
    return proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 ? String(cString: buffer) : nil
}

/// "/Applications/Discord.app/Contents/Frameworks/Discord Helper.app/..." -> "/Applications/Discord.app"
func outerBundle(_ path: String) -> String? {
    var out = ""
    for part in path.split(separator: "/") {
        out += "/" + part
        if part.lowercased().hasSuffix(".app") { return out }
    }
    return nil
}

func outerBundle(pid: pid_t) -> String? { executablePath(pid).flatMap { outerBundle($0) } }

/// Every running process that belongs to an app bundle accepted by `match`: pid -> bundle. Only asks
/// the kernel, so it is cheap enough to repeat (unlike SCShareableContent, see Capture.watch).
func processes(where match: (String) -> Bool) -> [pid_t: String] {
    var pids = [pid_t](repeating: 0, count: Int(max(0, proc_listallpids(nil, 0))) + 64)
    let count = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
    var found: [pid_t: String] = [:]
    for pid in pids.prefix(Int(max(0, count))) where pid > 0 {
        if let bundle = outerBundle(pid: pid), match(bundle) { found[pid] = bundle }
    }
    return found
}

/// The name exclusions are stored by: the bundle's file name, which never changes with the language.
func exeName(_ bundle: String) -> String {
    ((bundle as NSString).lastPathComponent as NSString).deletingPathExtension
}

/// Pids of the processes that have audio open (macOS 14.2+), playing right now or not.
func audioPids() -> [pid_t]? {
    guard #available(macOS 14.2, *) else { return nil }
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyProcessObjectList,
        mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    let system = AudioObjectID(kAudioObjectSystemObject)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr, size > 0 else { return nil }
    var objects = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &objects) == noErr else { return nil }
    return objects.prefix(Int(size) / MemoryLayout<AudioObjectID>.size).compactMap { object in
        var pidAddress = AudioObjectPropertyAddress(mSelector: kAudioProcessPropertyPID,
            mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var pid: pid_t = 0
        var pidSize = UInt32(MemoryLayout<pid_t>.size)
        return AudioObjectGetPropertyData(object, &pidAddress, 0, nil, &pidSize, &pid) == noErr && pid > 0 ? pid : nil
    }
}

func listApps(selfPid: pid_t) -> Int32 {
    let own = outerBundle(pid: selfPid)
    // Only apps the user sees: system agents with audio open would just be noise.
    var visible: [String: String] = [:]
    for app in NSWorkspace.shared.runningApplications where app.activationPolicy != .prohibited {
        guard let path = app.bundleURL?.path, let bundle = outerBundle(path), !bundle.hasPrefix("/System/Library/") else { continue }
        if visible[bundle] == nil || path == bundle { visible[bundle] = app.localizedName ?? exeName(bundle) }
    }
    let bundles: Set<String>
    if let pids = audioPids() {
        bundles = Set(pids.compactMap { outerBundle(pid: $0) }).intersection(visible.keys)
    } else {
        // Before macOS 14.2 nothing tells who has audio open: every open app.
        bundles = Set(visible.keys)
    }
    let list = bundles.filter { $0 != own }
        .map { ["exe": exeName($0), "name": visible[$0] ?? exeName($0)] }
        .sorted { $0["name"]!.localizedCaseInsensitiveCompare($1["name"]!) == .orderedAscending }
    let json = try? JSONSerialization.data(withJSONObject: list)
    FileHandle.standardOutput.write(json ?? "[]".data(using: .utf8)!)
    return 0
}

// ---- capture ----------------------------------------------------------------------------------

/// Writes everything, or ends the program when the app closed the pipe.
func writeOut(_ bytes: UnsafeRawBufferPointer) {
    var offset = 0
    while offset < bytes.count {
        let n = write(STDOUT_FILENO, bytes.baseAddress! + offset, bytes.count - offset)
        if n > 0 { offset += n } else if errno != EINTR { exit(0) }
    }
}

/// Decides when to list the shareable content again. That listing walks every window of the Mac, and
/// doing it every 2 s made the share stutter: it is only worth it when a process of kScreen or of an
/// excluded app starts, or the main display changes.
struct RefreshPlan {
    var watched: Set<pid_t> = []
    var display: CGDirectDisplayID = 0
    private var rounds = 0
    private var delay: TimeInterval = 2
    private var nextRetry = Date.distantPast

    /// now: running processes to leave out (pid -> bundle); covered: pids the current filter excludes.
    mutating func shouldRefresh(now: [pid_t: String], covered: Set<pid_t>, display: CGDirectDisplayID, at date: Date) -> Bool {
        if !watched.isSuperset(of: now.keys) || display != self.display {
            rounds = 3 // a new app takes a moment to show up in ScreenCaptureKit
            delay = 2
            nextRetry = .distantPast
        }
        watched = Set(now.keys)
        self.display = display
        if rounds > 0 {
            rounds -= 1
            return true
        }
        // An excluded app that runs but isn't listed yet (no window so far): retry less and less often.
        guard !Set(now.values).isSubset(of: covered.compactMap { now[$0] }), date >= nextRetry else { return false }
        delay = min(30, delay * 2)
        nextRetry = date.addingTimeInterval(delay)
        return true
    }
}

final class Capture: NSObject, SCStreamOutput, SCStreamDelegate {
    private let selfPid: pid_t
    private let ownBundle: String?
    private let excludes: Set<String>
    private var stream: SCStream?
    private var excludedPids: Set<pid_t> = []
    private var displayID: CGDirectDisplayID = 0
    private var plan = RefreshPlan()
    private let queue = DispatchQueue(label: "kscreen.audio", qos: .userInteractive)
    private var pcm: [Int16] = []

    init(selfPid: pid_t, excludes: Set<String>) {
        self.selfPid = selfPid
        self.ownBundle = outerBundle(pid: selfPid)
        self.excludes = excludes
    }

    private func isExcluded(_ app: SCRunningApplication) -> Bool {
        if app.processID == selfPid { return true }
        guard let bundle = outerBundle(pid: app.processID) else { return false }
        return isExcluded(bundle: bundle)
    }

    private func isExcluded(bundle: String) -> Bool {
        bundle == ownBundle || excludes.contains(exeName(bundle).lowercased())
    }

    private func currentFilter() async throws -> (filter: SCContentFilter, pids: Set<pid_t>, display: CGDirectDisplayID) {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
            throw NSError(domain: "kscreen", code: 1, userInfo: [NSLocalizedDescriptionKey: "nenhuma tela encontrada"])
        }
        let apps = content.applications.filter(isExcluded)
        // Never capture without leaving kScreen out: the room would hear its own voices back.
        guard apps.contains(where: { $0.processID == selfPid || outerBundle(pid: $0.processID) == ownBundle }) else {
            throw NSError(domain: "kscreen", code: 2, userInfo: [NSLocalizedDescriptionKey: "kScreen não encontrado para excluir do áudio"])
        }
        return (SCContentFilter(display: display, excludingApplications: apps, exceptingWindows: []),
                Set(apps.map(\.processID)), display.displayID)
    }

    func start() async throws {
        plan.watched = Set(processes(where: isExcluded(bundle:)).keys)
        plan.display = CGMainDisplayID()
        let current = try await currentFilter()
        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = true
        config.sampleRate = 48_000
        config.channelCount = 2
        // ScreenCaptureKit always captures video too: as little of it as possible, thrown away.
        config.width = 2
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        config.showsCursor = false
        let stream = SCStream(filter: current.filter, configuration: config, delegate: self)
        try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        try await stream.startCapture()
        self.stream = stream
        excludedPids = current.pids
        displayID = current.display
    }

    /// Excluded apps opened (or restarted) during the share are left out too.
    func watch() async {
        let now = processes(where: isExcluded(bundle:))
        if plan.shouldRefresh(now: now, covered: excludedPids, display: CGMainDisplayID(), at: Date()) { await refresh() }
    }

    private func refresh() async {
        guard let stream, let current = try? await currentFilter(),
              current.pids != excludedPids || current.display != displayID else { return }
        do {
            try await stream.updateContentFilter(current.filter)
            excludedPids = current.pids
            displayID = current.display
        } catch { log("filtro não atualizado: \(error.localizedDescription)") }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        log("captura encerrada: \(error.localizedDescription)")
        exit(1)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sample.isValid, CMSampleBufferGetNumSamples(sample) > 0 else { return }
        try? sample.withAudioBufferList { list, _ in
            guard let format = sample.formatDescription?.audioStreamBasicDescription,
                  format.mFormatFlags & kAudioFormatFlagIsFloat != 0, format.mBitsPerChannel == 32,
                  let first = list.first, first.mData != nil else { return }
            // Planar (one buffer per channel) is what ScreenCaptureKit delivers; interleaved also works.
            let channels = list.count > 1 ? list.count : Int(max(1, first.mNumberChannels))
            let planar = list.count > 1
            let frames = Int(first.mDataByteSize) / MemoryLayout<Float32>.size / (planar ? 1 : channels)
            pcm.removeAll(keepingCapacity: true)
            pcm.reserveCapacity(frames * 2)
            let planes = list.map { $0.mData?.assumingMemoryBound(to: Float32.self) }
            for i in 0..<frames {
                for c in 0..<2 {
                    let source = min(c, channels - 1)
                    let value = planar ? (planes[source]?[i] ?? 0) : (planes[0]?[i * channels + source] ?? 0)
                    pcm.append(Int16(max(-1, min(1, value.isFinite ? value : 0)) * 32767))
                }
            }
            pcm.withUnsafeBytes(writeOut)
        }
    }
}

// ---- main -------------------------------------------------------------------------------------

signal(SIGPIPE, SIG_IGN)
let args = Array(CommandLine.arguments.dropFirst())

if args == ["--probe"] {
    exit(0) // built for macOS 13+, where ScreenCaptureKit always has audio
}
if args.count == 2, args[0] == "--list", let pid = pid_t(args[1]) {
    exit(listApps(selfPid: pid))
}
guard let first = args.first, let selfPid = pid_t(first) else {
    log("uso: kscreen-audio <pid> [--exclude a,b] | --list <pid> | --probe")
    exit(2)
}
var excludes = Set<String>()
if args.count >= 3, args[1] == "--exclude" {
    excludes = Set(args[2].split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces).lowercased() }.filter { !$0.isEmpty })
}

// The app closes our stdin when the share stops (or when it dies): exit then.
Thread.detachNewThread {
    var byte = [UInt8](repeating: 0, count: 64)
    while true {
        let n = read(STDIN_FILENO, &byte, byte.count)
        if n == 0 || (n < 0 && errno != EINTR) { exit(0) }
    }
}

let capture = Capture(selfPid: selfPid, excludes: excludes)
Task {
    do {
        try await capture.start()
    } catch {
        log("erro: \(error.localizedDescription)")
        exit(3)
    }
    while true {
        try? await Task.sleep(nanoseconds: 2_000_000_000)
        await capture.watch()
    }
}
dispatchMain()

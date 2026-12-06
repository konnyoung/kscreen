import CoreMedia
import Foundation
@preconcurrency import ScreenCaptureKit
import SwiftUI

@available(iOS 27.0, *)
@MainActor
struct ScreenCaptureCheckView: View {
    @StateObject private var capture = ScreenCaptureCheck()

    var body: some View {
        switch capture.phase {
        case .idle:
            Button("Testar captura de tela", systemImage: "rectangle.dashed.badge.record") {
                capture.presentPicker()
            }
        case .selecting:
            ProgressView("Aguardando seleção")
        case .starting:
            ProgressView("Iniciando captura")
        case .running:
            Button("Parar captura", systemImage: "stop.circle", role: .destructive) {
                Task { await capture.stop() }
            }
        case .stopping:
            ProgressView("Encerrando captura")
        }

        TimelineView(.periodic(from: .now, by: 1)) { _ in
            LabeledContent("Quadros recebidos", value: capture.frames.count.formatted())
        }

        if let message = capture.message {
            Text(message)
                .foregroundStyle(.secondary)
        }
    }
}

@available(iOS 27.0, *)
@MainActor
private final class ScreenCaptureCheck: NSObject, ObservableObject,
    SCContentSharingPickerObserver, SCStreamDelegate {
    enum Phase {
        case idle, selecting, starting, running, stopping
    }

    @Published private(set) var phase = Phase.idle
    @Published private(set) var message: String?
    let frames = ScreenFrameCounter()
    private let frameQueue = DispatchQueue(label: "br.com.kennyy.kscreen.screen-test")
    private let picker = SCContentSharingPicker.shared
    private var stream: SCStream?

    func presentPicker() {
        guard phase == .idle else { return }
        message = nil
        phase = .selecting

        var configuration = SCContentSharingPickerConfiguration()
        configuration.showsMicrophoneControl = false
        picker.defaultConfiguration = configuration
        picker.add(self)
        picker.isActive = true
        picker.present()
    }

    private func start(with filter: SCContentFilter) async {
        guard phase == .selecting else { return }
        phase = .starting
        frames.reset()

        let configuration = SCStreamConfiguration()
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: 10)
        let newStream = SCStream(filter: filter, configuration: configuration, delegate: self)
        stream = newStream
        do {
            try newStream.addStreamOutput(frames, type: .screen, sampleHandlerQueue: frameQueue)
            try await newStream.startCapture()
            guard stream === newStream else { return }
            phase = .running
        } catch {
            guard stream === newStream else { return }
            finish(message: error.localizedDescription)
        }
    }

    func stop() async {
        guard phase == .running, let stream else { return }
        phase = .stopping
        do {
            try await stream.stopCapture()
            guard self.stream === stream else { return }
            finish(message: "Captura encerrada.")
        } catch {
            guard self.stream === stream else { return }
            finish(message: error.localizedDescription)
        }
    }

    private func finish(message: String) {
        stream = nil
        picker.remove(self)
        picker.isActive = false
        self.message = message
        phase = .idle
    }

    nonisolated func contentSharingPicker(
        _ picker: SCContentSharingPicker,
        didUpdateWith filter: SCContentFilter,
        for stream: SCStream?
    ) {
        Task { @MainActor in await start(with: filter) }
    }

    nonisolated func contentSharingPicker(
        _ picker: SCContentSharingPicker,
        didCancelFor stream: SCStream?
    ) {
        Task { @MainActor in
            guard phase == .selecting else { return }
            finish(message: "Seleção cancelada.")
        }
    }

    nonisolated func contentSharingPickerStartDidFailWithError(_ error: Error) {
        Task { @MainActor in
            guard phase == .selecting else { return }
            finish(message: error.localizedDescription)
        }
    }

    nonisolated func stream(_ stream: SCStream, didStopWithError error: Error) {
        Task { @MainActor in
            guard self.stream === stream else { return }
            finish(message: error.localizedDescription)
        }
    }
}

@available(iOS 27.0, *)
private final class ScreenFrameCounter: NSObject, SCStreamOutput {
    private let lock = NSLock()
    private var received = 0

    var count: Int { lock.withLock { received } }

    func reset() {
        lock.withLock { received = 0 }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, CMSampleBufferGetImageBuffer(sampleBuffer) != nil else { return }
        lock.withLock { received += 1 }
    }
}

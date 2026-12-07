import Foundation
import LiveKit
import SwiftUI

@MainActor
final class ScreenRoom: ObservableObject {
    enum Media: Equatable {
        case waiting, connecting, ready, reconnecting
    }

    struct VideoStats: Equatable {
        let captureFPS: Double?
        let sendFPS: Double?
    }

    @Published private(set) var roomCode: String?
    @Published private(set) var media = Media.waiting
    @Published private(set) var busy = false
    @Published private(set) var changingShare = false
    @Published private(set) var sharing = false
    @Published private(set) var videoStats: VideoStats?
    @Published private(set) var message: String?
    @Published private(set) var connectionIssue: String?
    @Published private(set) var otherParticipants = 0

    private let api = RoomAPI()
    private var peer: RoomPeer?
    private var pollTask: Task<Void, Never>?
    private var liveKitRoom: Room?
    private var mediaKey: String?

    var inviteURL: URL? {
        guard let roomCode else { return nil }
        var components = URLComponents(url: RoomAPI.origin, resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "room", value: roomCode)]
        return components?.url
    }

    func enter(name: String, code: String?, password: String) async {
        guard !busy, peer == nil else { return }
        busy = true
        defer { busy = false }
        message = nil

        let randomId = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        let peerId = "p_" + randomId.prefix(16)
        var attemptedRoom: RoomPeer?
        do {
            try await api.signIn(name: name.trimmingCharacters(in: .whitespacesAndNewlines))
            let target: String
            if let code {
                target = code.trimmingCharacters(in: .whitespacesAndNewlines)
            } else {
                target = try await api.create(password: password)
            }
            let requested = RoomPeer(roomId: target, peerId: peerId)
            attemptedRoom = requested
            let canonicalCode = try await api.join(requested, password: password)
            let joined = RoomPeer(roomId: canonicalCode, peerId: peerId)
            peer = joined
            roomCode = canonicalCode
            pollTask = Task { [weak self] in
                await self?.poll(joined)
            }
        } catch {
            if let attemptedRoom { await api.leave(attemptedRoom) }
            message = error.localizedDescription
        }
    }

    func toggleShare() async {
        guard sharing || media == .ready, let room = liveKitRoom, !changingShare else { return }
        changingShare = true
        message = nil
        defer { changingShare = false }

        let enabling = !sharing
        do {
            let publication = try await room.localParticipant.setScreenShare(enabled: enabling)
            guard liveKitRoom === room else { return }
            sharing = enabling && publication != nil
            if sharing {
                await publication?.track?.set(reportStatistics: true)
            } else {
                videoStats = nil
            }
        } catch {
            guard liveKitRoom === room else { return }
            refreshPublication()
            message = enabling ? "A transmissão não iniciou. Confirme a seleção de tela e tente novamente. \(error.localizedDescription)" :
                "Não foi possível parar a transmissão. Você pode sair da sala para encerrá-la."
        }
    }

    func leave() async {
        guard let leaving = peer, !busy, !changingShare else { return }
        busy = true
        defer { busy = false }
        pollTask?.cancel()
        pollTask = nil
        await close(leaving)
        message = nil
    }

    private func close(_ leaving: RoomPeer) async {
        peer = nil
        await disconnectMedia()
        await api.leave(leaving)
        roomCode = nil
        otherParticipants = 0
        connectionIssue = nil
        media = .waiting
    }

    private func poll(_ joined: RoomPeer) async {
        var meshPeers: [String] = []
        while isCurrent(joined) {
            refreshPublication()
            do {
                let status = try await api.poll(joined, sharing: sharing, meshPeers: meshPeers)
                guard isCurrent(joined) else { return }
                otherParticipants = status.peers.filter { $0.id != joined.peerId }.count
                meshPeers = status.mode == "mesh" ?
                    status.peers.filter { $0.id != joined.peerId }.map(\.id) : []
                do {
                    try await updateMedia(status, for: joined)
                    connectionIssue = nil
                } catch {
                    guard isCurrent(joined) else { return }
                    media = .waiting
                    connectionIssue = "Servidor de mídia indisponível. Tentando novamente. \(error.localizedDescription)"
                }
            } catch let error as RoomAPI.Failure where error.sessionEnded {
                guard isCurrent(joined) else { return }
                busy = true
                await close(joined)
                busy = false
                message = error.localizedDescription
                return
            } catch {
                guard isCurrent(joined) else { return }
                connectionIssue = "Tentando retomar a conexão com a sala. \(error.localizedDescription)"
            }
            try? await Task.sleep(for: .seconds(2))
        }
    }

    private func isCurrent(_ member: RoomPeer) -> Bool {
        !Task.isCancelled && peer?.peerId == member.peerId
    }

    private func updateMedia(_ status: RoomStatus, for member: RoomPeer) async throws {
        if status.mode != "sfu" {
            if liveKitRoom != nil { await disconnectMedia() }
            media = .waiting
            return
        }

        if let room = liveKitRoom, status.sfu == nil || mediaKey == status.sfu {
            switch room.connectionState {
            case .connected:
                media = .ready
                return
            case .connecting, .reconnecting:
                media = .reconnecting
                return
            default:
                break
            }
        }

        media = .connecting
        await disconnectMedia()
        guard isCurrent(member) else { return }
        let grant = try await api.grant(for: member)
        guard isCurrent(member) else { return }

        let room = Room()
        liveKitRoom = room
        mediaKey = grant.key ?? status.sfu
        do {
            try await room.connect(
                url: grant.url,
                token: grant.token,
                connectOptions: ConnectOptions(autoSubscribe: false),
                roomOptions: RoomOptions(
                    defaultScreenShareCaptureOptions: ScreenShareCaptureOptions(dimensions: .h720_169),
                    defaultVideoPublishOptions: VideoPublishOptions(
                        // The SDK's automatic screen-share presets can cap this resolution at 5 FPS.
                        screenShareEncoding: VideoEncoding(maxBitrate: 2_500_000, maxFps: 30),
                        simulcast: false,
                        preferredCodec: .h264,
                        degradationPreference: .maintainFramerate
                    ),
                    suspendLocalVideoTracksInBackground: false
                )
            )
            guard isCurrent(member), liveKitRoom === room else {
                await room.disconnect()
                return
            }
            media = .ready
        } catch {
            if liveKitRoom === room { await disconnectMedia() }
            throw error
        }
    }

    private func refreshPublication() {
        guard !changingShare else { return }
        let publication = liveKitRoom?.localParticipant.videoTracks.first {
            $0.source == .screenShareVideo && !$0.isMuted
        }
        sharing = publication != nil
        let measuredStats = publication?.track?.statistics.map { stats in
            VideoStats(
                captureFPS: stats.videoSource.first?.framesPerSecond,
                sendFPS: stats.outboundRtpStream.first?.framesPerSecond
            )
        }
        if videoStats != measuredStats { videoStats = measuredStats }
    }

    private func disconnectMedia() async {
        let room = liveKitRoom
        liveKitRoom = nil
        mediaKey = nil
        sharing = false
        videoStats = nil
        // This also releases a system picker if the media server switched while it was open.
        _ = try? await room?.localParticipant.setScreenShare(enabled: false)
        await room?.disconnect()
    }
}

import Foundation

struct RoomPeer: Encodable {
    let roomId: String
    let peerId: String
}

struct RoomStatus: Decodable {
    struct Peer: Decodable {
        let id: String
    }

    let mode: String
    let sfu: String?
    let peers: [Peer]
}

struct MediaGrant: Decodable {
    let url: String
    let token: String
    let key: String?
}

final class RoomAPI {
    static let origin = URL(string: "https://screen.kennyy.com.br")!

    struct Failure: LocalizedError {
        let status: Int
        let message: String

        var errorDescription: String? { message }
        var sessionEnded: Bool { [401, 403, 404, 409].contains(status) }
    }

    private struct Empty: Decodable {}
    private struct ErrorResponse: Decodable { let error: String }
    private struct Guest: Encodable { let name: String }
    private struct CreatedRoom: Decodable { let roomId: String }
    private struct CreateRoom: Encodable {
        let password: String
        let sfu = true
        let mode = "sfu"
    }

    private struct JoinRoom: Encodable {
        struct Network: Encodable {
            let nat = "relay"
        }

        let roomId: String
        let peerId: String
        let password: String
        let fresh = true
        let device = "mobile"
        let sfu = true
        let hybrid = true
        let net = Network()
    }

    private struct LeaveRoom: Encodable {
        let roomId: String
        let peerId: String
        let final = true
    }

    private struct Presence: Encodable {
        let v = 1
        let s: Bool
        let n = true
        let m = true
        let d = true
    }

    private let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 15
        return URLSession(configuration: config)
    }()

    func signIn(name: String) async throws {
        let _: Empty = try await post("auth/guest", Guest(name: name))
    }

    func create(password: String) async throws -> String {
        let created: CreatedRoom = try await post("room/create", CreateRoom(password: password))
        return created.roomId
    }

    func join(_ peer: RoomPeer, password: String) async throws -> String {
        let joined: CreatedRoom = try await post("room/join", JoinRoom(
            roomId: peer.roomId, peerId: peer.peerId, password: password
        ))
        return joined.roomId
    }

    func poll(_ peer: RoomPeer, sharing: Bool, meshPeers: [String]) async throws -> RoomStatus {
        let state = try JSONEncoder().encode(Presence(s: sharing))
        var url = URLComponents(url: Self.origin.appendingPathComponent("api/room/poll"), resolvingAgainstBaseURL: false)!
        url.queryItems = [
            URLQueryItem(name: "roomId", value: peer.roomId),
            URLQueryItem(name: "peerId", value: peer.peerId),
            URLQueryItem(name: "st", value: String(decoding: state, as: UTF8.self))
        ]
        // The kScreen server uses failed direct routes to move an existing room to LiveKit.
        // This client has no direct transport for these peers.
        if !meshPeers.isEmpty {
            url.queryItems?.append(URLQueryItem(name: "fail", value: meshPeers.joined(separator: ",")))
        }
        return try await send(URLRequest(url: url.url!, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    func grant(for peer: RoomPeer) async throws -> MediaGrant {
        try await post("sfu/token", peer)
    }

    func leave(_ peer: RoomPeer) async {
        let _: Empty? = try? await post("room/leave", LeaveRoom(roomId: peer.roomId, peerId: peer.peerId))
    }

    private func post<Body: Encodable, Response: Decodable>(_ path: String, _ body: Body) async throws -> Response {
        var request = URLRequest(url: Self.origin.appendingPathComponent("api/\(path)"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        return try await send(request)
    }

    private func send<Response: Decodable>(_ request: URLRequest) async throws -> Response {
        let (data, response) = try await session.data(for: request)
        guard let response = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        let decoder = JSONDecoder()
        guard (200..<300).contains(response.statusCode) else {
            let error = try? decoder.decode(ErrorResponse.self, from: data)
            throw Failure(status: response.statusCode, message: error?.error ?? "Erro HTTP \(response.statusCode).")
        }
        return try decoder.decode(Response.self, from: data)
    }
}

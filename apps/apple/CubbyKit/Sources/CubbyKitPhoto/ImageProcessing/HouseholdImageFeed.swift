import CubbyKitCore
import Foundation
import Synchronization

/// Images the server says changed, by shortcode. `nil` means any image may have.
public struct ImageChanges: Equatable, Sendable {
    /// Processing state, analysis or description.
    public private(set) var status: Set<String>?
    /// The pixels shown for the image: its cutout became ready or was withdrawn.
    public private(set) var pictures: Set<String>?

    static let unknown = ImageChanges(status: nil, pictures: nil)

    public init(status: Set<String>?, pictures: Set<String>?) {
        self.status = status
        self.pictures = pictures
    }

    /// `changes` is a `household.changed` hint; its other categories are not about image work.
    init(changes: [String: [String]?]) {
        func ids(_ category: String) -> Set<String>? {
            guard let named = changes[category] else { return [] }
            return named.map(Set.init)
        }
        self.init(status: ids("imageStatus"), pictures: ids("imagePicture"))
    }

    var isEmpty: Bool { status?.isEmpty == true && pictures?.isEmpty == true }

    public mutating func merge(_ other: ImageChanges) {
        status = status.flatMap { mine in other.status.map(mine.union) }
        pictures = pictures.flatMap { mine in other.pictures.map(mine.union) }
    }

    public func concerns(_ image: String) -> Bool {
        status?.contains(image) ?? true || pictures?.contains(image) ?? true
    }
}

struct HouseholdFrame: Decodable, Sendable {
    let type: String
    let revision: String?
    let previous: String?
    let changes: [String: [String]?]?

    init(_ message: URLSessionWebSocketTask.Message) throws {
        guard let data = AuthenticatedSocketSupport.data(from: message) else {
            throw URLError(.cannotDecodeRawData)
        }
        self = try JSONDecoder().decode(Self.self, from: data)
    }
}

/// Follows the household revision so a missed ring reads as "any image may have changed".
struct HouseholdImageCursor {
    private(set) var revision: String?

    mutating func receive(_ frame: HouseholdFrame) -> ImageChanges? {
        let last = revision
        revision = frame.revision
        // A greeting names at most the one publication after `since`; a ring names its predecessor.
        // The first one of all follows screens that loaded before anyone was listening.
        let gap = last == nil || (frame.type == "ring" && frame.previous != last)
        guard !gap, let changes = frame.changes else { return .unknown }
        return Self.named(changes)
    }

    private static func named(_ changes: [String: [String]?]) -> ImageChanges? {
        let images = ImageChanges(changes: changes)
        return images.isEmpty ? nil : images
    }
}

/// One `household.changed` subscription for the signed-in, foreground app. It reports image work
/// only: the app already knows about its own writes.
public actor HouseholdImageFeed {
    public nonisolated let credentials: CredentialProvider
    private static let heartbeatInterval = Duration.seconds(30)
    private static let heartbeatDeadline = Duration.seconds(15)
    private let baseURL: URL
    private let identity: ClientIdentity
    private var cursor = HouseholdImageCursor()
    private var greetedAt: ContinuousClock.Instant?

    public init(baseURL: URL, credentials: CredentialProvider, identity: ClientIdentity) {
        self.baseURL = baseURL
        self.credentials = credentials
        self.identity = identity
    }

    /// Runs until cancelled, reconnecting from the last revision seen.
    public func run(
        onFailure: @escaping @Sendable (any Error) -> Void,
        onChange: @escaping @MainActor @Sendable (ImageChanges) -> Void
    ) async {
        var streak = CompanionReconnectStreak()
        while !Task.isCancelled {
            greetedAt = nil
            do {
                try await subscribe(onChange: onChange)
            } catch {
                guard !Task.isCancelled else { return }
                if streak.record(error, greetedAt: greetedAt, now: .now) == .capture { onFailure(error) }
                try? await Task.sleep(for: AuthenticatedSocketSupport.reconnectDelay(attempt: streak.attempt))
            }
        }
    }

    /// A lost network can leave the socket open with nothing arriving, so ask the server for a sign
    /// of life; closing the socket makes the receive loop reconnect.
    private static func closeWhenSilent(_ socket: URLSessionWebSocketTask) async {
        while true {
            let answered = Mutex(false)
            guard (try? await Task.sleep(for: heartbeatInterval)) != nil else { return }
            socket.sendPing { error in if error == nil { answered.withLock { $0 = true } } }
            guard (try? await Task.sleep(for: heartbeatDeadline)) != nil else { return }
            if !answered.withLock({ $0 }) { return socket.cancel(with: .goingAway, reason: nil) }
        }
    }

    private func subscribe(
        onChange: @escaping @MainActor @Sendable (ImageChanges) -> Void
    ) async throws {
        let url = try AuthenticatedSocketSupport.socketURL(
            baseURL: baseURL, path: CompanionImageProcessingProtocol.doorbellPath,
            queryItems: [
                URLQueryItem(name: "topic", value: "household.changed"),
                // Asking with `since`, even empty, opts in to the greeting.
                URLQueryItem(name: "since", value: cursor.revision ?? ""),
            ])
        let socket = URLSession.shared.webSocketTask(
            with: try AuthenticatedSocketSupport.request(
                url: url, bearerToken: await credentials.bearerToken(), userAgent: identity.userAgent))
        try await withTaskCancellationHandler {
            defer { socket.cancel(with: .goingAway, reason: nil) }
            socket.resume()
            var frame = try await awaitFirstFrame(
                within: CompanionImageProcessingProtocol.openDeadline,
                receive: { try await HouseholdFrame(socket.receive()) },
                cancel: { socket.cancel(with: .goingAway, reason: nil) })
            greetedAt = .now
            let heartbeat = Task { await Self.closeWhenSilent(socket) }
            defer { heartbeat.cancel() }
            while true {
                try Task.checkCancellation()
                if let changes = cursor.receive(frame) { await onChange(changes) }
                frame = try await HouseholdFrame(socket.receive())
            }
        } onCancel: {
            socket.cancel(with: .goingAway, reason: nil)
        }
    }
}

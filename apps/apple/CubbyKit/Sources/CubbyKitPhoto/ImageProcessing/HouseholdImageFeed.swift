import CubbyAPI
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

/// Non-image entity categories the server says changed on `household.changed`.
/// `entities == nil` means an unknown gap where any entity category may have changed.
public struct HouseholdEntityChanges: Equatable, Sendable {
    private static let catalogSyncCategoryNames: Set<String> = Set(
        CatalogSyncEntity.allCases.map(\.rawValue)
    ).union(["search"])

    /// Changed shortcodes per entity key (`nil` value means any record of that entity).
    /// `nil` map means any entity may have changed (gap or unexplained reconnect).
    public private(set) var entities: [EntityKey: Set<String>?]?
    /// True when the publication carried only image-processing categories (`imageStatus`,
    /// `imagePicture`, `imageJob`), matching web's `isImageProcessingOnlyChanges`.
    public let isImageProcessingOnly: Bool
    /// True when the publication carried `"search"` (search-projection publication), any
    /// `CatalogSyncEntity` raw category name, or an unknown gap — ensuring on-device catalog sync
    /// always wakes even when zero `EntityKey` values matched.
    public let catalogSearchChanged: Bool

    public static let unknown = HouseholdEntityChanges(
        entities: nil,
        isImageProcessingOnly: false,
        catalogSearchChanged: true
    )

    public init(
        entities: [EntityKey: Set<String>?]?,
        isImageProcessingOnly: Bool = false,
        catalogSearchChanged: Bool? = nil
    ) {
        self.entities = entities
        self.isImageProcessingOnly = isImageProcessingOnly
        if let catalogSearchChanged {
            self.catalogSearchChanged = catalogSearchChanged
        } else if let entities {
            self.catalogSearchChanged = entities.keys.contains { $0.catalogSyncEntity != nil }
        } else {
            self.catalogSearchChanged = !isImageProcessingOnly
        }
    }

    /// `changes` is a `household.changed` hint; `imageStatus` and `imagePicture` belong to
    /// `ImageChanges`.
    init(changes: [String: [String]?]) {
        let categories = Array(changes.keys)
        let imageOnly =
            !categories.isEmpty
            && categories.allSatisfy {
                $0 == "imageStatus" || $0 == "imagePicture" || $0 == "imageJob"
            }
        let catalogChanged = categories.contains { Self.catalogSyncCategoryNames.contains($0) }
        var mapped: [EntityKey: Set<String>?] = [:]
        for (category, ids) in changes {
            guard category != "imageStatus", category != "imagePicture" else { continue }
            guard let key = EntityKey(rawValue: category) else { continue }
            mapped.updateValue(ids.map(Set.init), forKey: key)
        }
        self.init(
            entities: mapped,
            isImageProcessingOnly: imageOnly,
            catalogSearchChanged: catalogChanged
        )
    }

    public var isEmpty: Bool { entities?.isEmpty == true && !catalogSearchChanged }

    /// Every `EntityKey` that should refresh: all keys on an unknown gap, else the named keys.
    public var affectedKeys: Set<EntityKey> {
        guard let entities else { return Set(EntityKey.allCases) }
        return Set(entities.keys)
    }
}

/// One decoded `household.changed` publication split into image work and entity invalidation.
public struct HouseholdChanges: Equatable, Sendable {
    public let images: ImageChanges?
    public let entities: HouseholdEntityChanges?

    public init(images: ImageChanges?, entities: HouseholdEntityChanges?) {
        self.images = images
        self.entities = entities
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

/// Follows the household revision so a missed ring reads as "any image or entity may have changed".
struct HouseholdImageCursor {
    private(set) var revision: String?

    mutating func receive(_ frame: HouseholdFrame) -> ImageChanges? {
        receiveHousehold(frame).images
    }

    mutating func receiveHousehold(
        _ frame: HouseholdFrame, isInitialAttempt: Bool = true
    ) -> HouseholdChanges {
        let last = revision
        revision = frame.revision
        // Only the very first connection attempt's greeting reuses freshly loaded screens without
        // causing redundant cold-start reloads (matching web's `if (initial) return;`). If that
        // first attempt failed or was interrupted before a greeting arrived (`isInitialAttempt ==
        // false`), fall through to an unknown gap so already-open screens catch up.
        if last == nil, frame.type == "greeting", isInitialAttempt {
            return HouseholdChanges(images: .unknown, entities: nil)
        }
        // A greeting names at most the one publication after `since`; a ring names its predecessor.
        let gap = last == nil || (frame.type == "ring" && frame.previous != last)
        guard !gap, let changes = frame.changes else {
            return HouseholdChanges(images: .unknown, entities: .unknown)
        }
        let images = ImageChanges(changes: changes)
        let entities = HouseholdEntityChanges(changes: changes)
        return HouseholdChanges(
            images: images.isEmpty ? nil : images,
            entities: entities.isEmpty ? nil : entities
        )
    }
}

/// One `household.changed` subscription for the signed-in, foreground app. Reports both image
/// work (`ImageChanges`) and cross-device entity invalidations (`HouseholdEntityChanges`).
public actor HouseholdImageFeed {
    public nonisolated let credentials: CredentialProvider
    private static let heartbeatInterval = Duration.seconds(30)
    private static let heartbeatDeadline = Duration.seconds(15)
    private let baseURL: URL
    private let identity: ClientIdentity
    private var cursor = HouseholdImageCursor()
    private var hasAttemptedConnection = false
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
        await run(onFailure: onFailure, onImageChange: onChange, onEntityChange: { _ in })
    }

    /// Runs until cancelled, reconnecting from the last revision seen and delivering both image
    /// and non-image entity changes.
    public func run(
        onFailure: @escaping @Sendable (any Error) -> Void,
        onImageChange: @escaping @MainActor @Sendable (ImageChanges) -> Void,
        onEntityChange: @escaping @MainActor @Sendable (HouseholdEntityChanges) -> Void
    ) async {
        var streak = CompanionReconnectStreak()
        while !Task.isCancelled {
            greetedAt = nil
            do {
                try await subscribe(onImageChange: onImageChange, onEntityChange: onEntityChange)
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
        onImageChange: @escaping @MainActor @Sendable (ImageChanges) -> Void,
        onEntityChange: @escaping @MainActor @Sendable (HouseholdEntityChanges) -> Void
    ) async throws {
        let isInitialAttempt = !hasAttemptedConnection
        hasAttemptedConnection = true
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
                let changes = cursor.receiveHousehold(frame, isInitialAttempt: isInitialAttempt)
                if let images = changes.images { await onImageChange(images) }
                if let entities = changes.entities { await onEntityChange(entities) }
                frame = try await HouseholdFrame(socket.receive())
            }
        } onCancel: {
            socket.cancel(with: .goingAway, reason: nil)
        }
    }
}

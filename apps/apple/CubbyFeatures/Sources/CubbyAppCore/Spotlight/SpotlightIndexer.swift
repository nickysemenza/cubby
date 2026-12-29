import CoreSpotlight
import CubbyAppServices
import CubbyKit
import Foundation

/// Publishes every intent-exposed entity to Spotlight so a product or bin can be found from the
/// home screen. Generic over the catalog; one table of per-kind list filters is the only
/// per-entity knowledge. Items open through the same `cubby://entity/<id>` path as deep links.
///
/// An actor, not a MainActor class: the refresh pages through every exposed entity right after
/// sign-in, and projecting thousands of rows into searchable items must not stall the UI.
package actor SpotlightIndexer {
    package static let refreshInterval: TimeInterval = 24 * 60 * 60
    package static let pageSize = 100
    /// Per-kind cap; a kitchen has a few hundred products, not tens of thousands.
    package static let maxPerKind = 2_000

    private var refresh: Task<Void, Never>?
    private var wiping: Task<Void, Never>?
    private var minimumSession = 0

    private static func stampKey(_ host: String) -> String { "cubby.spotlight.refreshed.\(host)" }

    package static func uniqueIdentifier(_ key: EntityKey, id: String) -> String { "\(key.rawValue)|\(id)" }

    /// The `(kind, id)` behind a Spotlight result's `CSSearchableItemActivityIdentifier`.
    package static func link(from uniqueIdentifier: String) -> CubbyLink? {
        let parts = uniqueIdentifier.split(separator: "|", maxSplits: 1).map(String.init)
        guard parts.count == 2, let key = EntityKey(rawValue: parts[0]) else { return nil }
        return .entity(key, id: parts[1])
    }

    package func refreshIfNeeded(client: CubbyClient, host: String, session: Int, force: Bool = false) async {
        guard CSSearchableIndex.isIndexingAvailable() else { return }
        while let wiping { await wiping.value }
        guard session >= minimumSession, !Task.isCancelled else { return }
        if let refresh {
            await refresh.value
            return
        }
        let stamp = UserDefaults.standard.double(forKey: Self.stampKey(host))
        if !force, Date().timeIntervalSince1970 - stamp < Self.refreshInterval { return }
        let task = Task {
            await indexRecords(client: client, host: host)
            refresh = nil
        }
        refresh = task
        await task.value
    }

    private func indexRecords(client: CubbyClient, host: String) async {
        let index = CSSearchableIndex.default()
        do {
            // Native actions include generic resources and explicitly enabled typed RPC reads.
            for descriptor in EntityCatalog.intentExposed where descriptor.key.nativeActions.contains(.list) {
                try Task.checkCancellation()
                let items = try await Self.items(for: descriptor, client: client)
                try Task.checkCancellation()
                try await index.deleteSearchableItems(withDomainIdentifiers: [
                    "cubby.\(descriptor.key.rawValue)"
                ])
                try Task.checkCancellation()
                if !items.isEmpty { try await index.indexSearchableItems(items) }
            }
            try Task.checkCancellation()
            UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: Self.stampKey(host))
        } catch {
            // Spotlight is a convenience; a failed refresh retries on the next launch.
            if !error.isCancellation { Diagnostics.report(error, context: "spotlight.refresh") }
        }
    }

    /// Drops every entry: on sign-out and when the base URL changes (another server's ids must
    /// never open against this one).
    package func wipe(before session: Int) async {
        guard session >= minimumSession else { return }
        minimumSession = session
        if let wiping {
            await wiping.value
            return
        }
        let active = refresh
        active?.cancel()
        let task = Task {
            await active?.value
            if CSSearchableIndex.isIndexingAvailable() {
                do {
                    try await CSSearchableIndex.default().deleteAllSearchableItems()
                } catch {
                    Diagnostics.report(error, context: "spotlight.wipe")
                }
            }
            for key in UserDefaults.standard.dictionaryRepresentation().keys
            where key.hasPrefix("cubby.spotlight.refreshed.") {
                UserDefaults.standard.removeObject(forKey: key)
            }
            wiping = nil
        }
        wiping = task
        await task.value
    }

    private static func items(for descriptor: EntityDescriptor, client: CubbyClient) async throws
        -> [CSSearchableItem]
    {
        let rows = try await ListPage.collectAll(limit: maxPerKind, pageSize: pageSize) { page, size in
            try Task.checkCancellation()
            return try await client.spotlightPage(descriptor, page: page, pageSize: size)
        }
        return rows.map { row in
            let attributes = CSSearchableItemAttributeSet(contentType: .text)
            attributes.title = row.title
            let path = row.raw.pathValue("primaryPlacement.path")?.stringValue
            attributes.contentDescription = path ?? row.subtitle ?? descriptor.singular.capitalized
            attributes.keywords = [descriptor.singular, descriptor.plural, row.id]
            if let location = path?.components(separatedBy: " › ").last {
                attributes.keywords?.append(location)
            }
            attributes.thumbnailURL = row.imageURL
            return CSSearchableItem(
                uniqueIdentifier: uniqueIdentifier(descriptor.key, id: row.id),
                domainIdentifier: "cubby.\(descriptor.key.rawValue)",
                attributeSet: attributes
            )
        }
    }
}

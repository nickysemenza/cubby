import CubbyAPI
import CubbyAPISupport
import Foundation

/// Guard errors raised when the server sends a malformed or non-terminating delta stream.
public enum LocalCatalogSyncError: Error, Equatable, Sendable {
    /// The server returned `resetRequired: true` repeatedly within one sync pass.
    case resetLoopDetected(attempts: Int)
    /// The server returned `hasMore: true` without advancing `nextCursor`.
    case stalledCursor(String?)
}

/// Summary of one completed sync pass.
public struct LocalCatalogSyncReport: Equatable, Sendable {
    public let pagesFetched: Int
    public let upsertedCount: Int
    public let deletedCount: Int
    public let resetCount: Int
    public let finalCursor: String?
    public let isBootstrapped: Bool
}

/// Drives `sync.catalogDelta` catch-up into a `LocalCatalogStore`, coalescing concurrent wake
/// signals from the `household.changed` doorbell, foreground transitions, and local mutations.
///
/// The doorbell is strictly a wake signal — cursor state always lives inside `LocalCatalogStore`
/// (`catalog_meta`), and each page is applied atomically in one GRDB write transaction.
public actor LocalCatalogSyncCoordinator {
    public typealias DeltaFetcher = @Sendable (CatalogDeltaInput) async throws -> CatalogDeltaOutput

    public static let defaultPageLimit = 500
    public static let defaultMaxResetsPerPass = 2

    public let store: LocalCatalogStore
    private let fetchDelta: DeltaFetcher
    private let pageLimit: Int
    private let maxResetsPerPass: Int
    private let onError: (@Sendable (any Error) -> Void)?

    private var isSyncing = false
    private var needsResync = false
    private var stopped = false
    private var activeTask: Task<LocalCatalogSyncReport?, Never>?
    private var passCount = 0

    public init(
        client: CubbyClient,
        store: LocalCatalogStore,
        pageLimit: Int = defaultPageLimit,
        maxResetsPerPass: Int = defaultMaxResetsPerPass,
        onError: (@Sendable (any Error) -> Void)? = nil
    ) {
        self.store = store
        self.fetchDelta = { input in try await client.syncCatalogDelta(input) }
        self.pageLimit = pageLimit
        self.maxResetsPerPass = maxResetsPerPass
        self.onError = onError
    }

    public init(
        store: LocalCatalogStore,
        pageLimit: Int = defaultPageLimit,
        maxResetsPerPass: Int = defaultMaxResetsPerPass,
        onError: (@Sendable (any Error) -> Void)? = nil,
        fetchDelta: @escaping DeltaFetcher
    ) {
        self.store = store
        self.fetchDelta = fetchDelta
        self.pageLimit = pageLimit
        self.maxResetsPerPass = maxResetsPerPass
        self.onError = onError
    }

    /// Number of sync passes started by this coordinator (diagnostics & tests).
    public var completedPassCount: Int { passCount }

    /// Schedules a catch-up pass if idle, or coalesces into one trailing catch-up pass if a sync
    /// is already running. Never blocks the caller.
    public func wake() {
        guard !stopped else { return }
        if isSyncing {
            needsResync = true
            return
        }
        startLoop()
    }

    /// Runs a catch-up pass (or coalesces behind an in-flight pass) and awaits its completion.
    @discardableResult
    public func syncNow() async -> LocalCatalogSyncReport? {
        guard !stopped else { return nil }
        if isSyncing {
            needsResync = true
        } else {
            startLoop()
        }
        return await activeTask?.value
    }

    /// Stops syncing, cancels any in-flight delta request, and optionally wipes the underlying
    /// `LocalCatalogStore` (used on explicit sign-out).
    public func stop(clearStore: Bool = false) async {
        stopped = true
        needsResync = false
        let running = activeTask
        running?.cancel()
        _ = await running?.value
        activeTask = nil
        isSyncing = false
        if clearStore {
            do {
                try await store.clear()
            } catch {
                onError?(error)
            }
        }
    }

    private func startLoop() {
        isSyncing = true
        needsResync = false
        activeTask = Task { [weak self] in
            guard let self else { return nil }
            return await self.runCoalescedLoop()
        }
    }

    private func runCoalescedLoop() async -> LocalCatalogSyncReport? {
        var lastReport: LocalCatalogSyncReport?
        while !stopped && !Task.isCancelled {
            do {
                lastReport = try await drainDeltaPages()
                passCount += 1
            } catch is CancellationError {
                break
            } catch {
                if !stopped && !Task.isCancelled {
                    onError?(error)
                }
            }
            guard !stopped && !Task.isCancelled else { break }
            if needsResync {
                needsResync = false
                continue
            }
            break
        }
        isSyncing = false
        activeTask = nil
        return lastReport
    }

    private func drainDeltaPages() async throws -> LocalCatalogSyncReport {
        var pagesFetched = 0
        var totalUpserted = 0
        var totalDeleted = 0
        var resetCount = 0
        var previousCursor = try await store.metadata().cursor

        while true {
            try Task.checkCancellation()
            guard !stopped else { throw CancellationError() }

            let input = CatalogDeltaInput(
                cursor: previousCursor.map(NativeField.value) ?? .absent,
                schemaVersion: store.scope.schemaVersion,
                limit: pageLimit
            )
            let output = try await fetchDelta(input)
            try Task.checkCancellation()
            guard !stopped else { throw CancellationError() }

            pagesFetched += 1
            let result = try await store.applyDelta(output)

            switch result {
            case .resetRequired:
                resetCount += 1
                if resetCount > maxResetsPerPass {
                    throw LocalCatalogSyncError.resetLoopDetected(attempts: resetCount)
                }
                previousCursor = nil
                continue

            case .applied(let upserted, let deleted, let hasMore, let nextCursor):
                totalUpserted += upserted
                totalDeleted += deleted
                if !hasMore {
                    return LocalCatalogSyncReport(
                        pagesFetched: pagesFetched,
                        upsertedCount: totalUpserted,
                        deletedCount: totalDeleted,
                        resetCount: resetCount,
                        finalCursor: nextCursor,
                        isBootstrapped: store.isReady
                    )
                }
                guard let nextCursor, !nextCursor.isEmpty, nextCursor != previousCursor else {
                    throw LocalCatalogSyncError.stalledCursor(nextCursor)
                }
                previousCursor = nextCursor
            }
        }
    }
}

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
    public let hasPendingCommits: Bool
}

/// Drives `sync.catalogDelta` catch-up into a `LocalCatalogStore`, coalescing concurrent wake
/// signals from the `household.changed` doorbell, foreground transitions, and local mutations.
///
/// The doorbell is strictly a wake signal — cursor state always lives inside `LocalCatalogStore`
/// (`catalog_meta`), and each page is applied atomically in one GRDB write transaction.
public actor LocalCatalogSyncCoordinator {
    public typealias DeltaFetcher = @Sendable (CatalogDeltaInput) async throws -> CatalogDeltaOutput
    public typealias RetrySleeper = @Sendable (Duration) async throws -> Void

    public static let defaultPageLimit = 500
    public static let defaultMaxResetsPerPass = 2
    public static let defaultPendingCommitRetryDelays: [Duration] = [
        .milliseconds(250),
        .milliseconds(500),
        .milliseconds(1_000),
        .milliseconds(2_000),
        .milliseconds(4_000),
    ]

    public let store: LocalCatalogStore
    private let fetchDelta: DeltaFetcher
    private let pageLimit: Int
    private let maxResetsPerPass: Int
    private let pendingCommitRetryDelays: [Duration]
    private let retrySleeper: RetrySleeper
    private let onError: (@Sendable (any Error) -> Void)?

    private var isSyncing = false
    private var needsResync = false
    private var stopped = false
    private var activeTask: Task<LocalCatalogSyncReport?, Never>?
    private var passCount = 0
    private var pendingCommitRetryAttempt = 0
    private var pendingCommitRetryTask: Task<Void, Never>?
    private var pendingCommitRetryToken: UUID?

    public init(
        client: CubbyClient,
        store: LocalCatalogStore,
        pageLimit: Int = defaultPageLimit,
        maxResetsPerPass: Int = defaultMaxResetsPerPass,
        pendingCommitRetryDelays: [Duration] = defaultPendingCommitRetryDelays,
        retrySleeper: @escaping RetrySleeper = { try await Task.sleep(for: $0) },
        onError: (@Sendable (any Error) -> Void)? = nil
    ) {
        self.store = store
        self.fetchDelta = { input in try await client.syncCatalogDelta(input) }
        self.pageLimit = pageLimit
        self.maxResetsPerPass = maxResetsPerPass
        self.pendingCommitRetryDelays = pendingCommitRetryDelays
        self.retrySleeper = retrySleeper
        self.onError = onError
    }

    public init(
        store: LocalCatalogStore,
        pageLimit: Int = defaultPageLimit,
        maxResetsPerPass: Int = defaultMaxResetsPerPass,
        pendingCommitRetryDelays: [Duration] = defaultPendingCommitRetryDelays,
        retrySleeper: @escaping RetrySleeper = { try await Task.sleep(for: $0) },
        onError: (@Sendable (any Error) -> Void)? = nil,
        fetchDelta: @escaping DeltaFetcher
    ) {
        self.store = store
        self.fetchDelta = fetchDelta
        self.pageLimit = pageLimit
        self.maxResetsPerPass = maxResetsPerPass
        self.pendingCommitRetryDelays = pendingCommitRetryDelays
        self.retrySleeper = retrySleeper
        self.onError = onError
    }

    /// Number of sync passes started by this coordinator (diagnostics & tests).
    public var completedPassCount: Int { passCount }

    /// Whether a bounded `hasPendingCommits` backoff retry task is currently scheduled.
    public var hasScheduledPendingCommitRetry: Bool { pendingCommitRetryTask != nil }

    /// Schedules a catch-up pass if idle, or coalesces into one trailing catch-up pass if a sync
    /// is already running. Never blocks the caller.
    public func wake() {
        guard !stopped else { return }
        cancelPendingCommitRetry()
        pendingCommitRetryAttempt = 0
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
        cancelPendingCommitRetry()
        pendingCommitRetryAttempt = 0
        if isSyncing {
            needsResync = true
        } else {
            startLoop()
        }
        return await activeTask?.value
    }

    /// Awaits any currently running sync pass without triggering a new one.
    public func waitUntilIdle() async {
        _ = await activeTask?.value
    }

    /// Stops syncing, cancels any in-flight delta request or pending-commit retry timer, and
    /// optionally wipes (and removes from disk) the underlying `LocalCatalogStore`.
    public func stop(clearStore: Bool = false, removeFiles: Bool = false) async {
        stopped = true
        needsResync = false
        pendingCommitRetryAttempt = 0
        let scheduledRetry = pendingCommitRetryTask
        cancelPendingCommitRetry()
        let running = activeTask
        running?.cancel()
        _ = await scheduledRetry?.value
        _ = await running?.value
        activeTask = nil
        isSyncing = false
        if clearStore {
            do {
                try await store.clear(removeFiles: removeFiles)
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
        var shouldSchedulePendingCommitRetry = false

        while !stopped && !Task.isCancelled {
            shouldSchedulePendingCommitRetry = false
            do {
                let report = try await drainDeltaPages()
                lastReport = report
                passCount += 1
                if report.hasPendingCommits {
                    if report.upsertedCount > 0 || report.deletedCount > 0 {
                        pendingCommitRetryAttempt = 0
                    }
                    shouldSchedulePendingCommitRetry = true
                } else {
                    pendingCommitRetryAttempt = 0
                    cancelPendingCommitRetry()
                }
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

        if !stopped && !Task.isCancelled && shouldSchedulePendingCommitRetry {
            schedulePendingCommitRetry()
        }
        return lastReport
    }

    private func schedulePendingCommitRetry() {
        guard !stopped, pendingCommitRetryAttempt < pendingCommitRetryDelays.count else { return }
        let delay = pendingCommitRetryDelays[pendingCommitRetryAttempt]
        pendingCommitRetryAttempt += 1
        cancelPendingCommitRetry()
        let token = UUID()
        pendingCommitRetryToken = token
        let sleeper = retrySleeper
        pendingCommitRetryTask = Task { [weak self] in
            do {
                try await sleeper(delay)
            } catch {
                return
            }
            guard !Task.isCancelled, let self else { return }
            await self.firePendingCommitRetry(token: token)
        }
    }

    private func firePendingCommitRetry(token: UUID) {
        guard !stopped, pendingCommitRetryToken == token else { return }
        pendingCommitRetryToken = nil
        pendingCommitRetryTask = nil
        if isSyncing {
            needsResync = true
            return
        }
        startLoop()
    }

    private func cancelPendingCommitRetry() {
        pendingCommitRetryToken = nil
        pendingCommitRetryTask?.cancel()
        pendingCommitRetryTask = nil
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
                        isBootstrapped: store.isReady,
                        hasPendingCommits: output.hasPendingCommits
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

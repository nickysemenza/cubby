import Foundation
import Observation

/// What a `PolledRead` keeps fresh: one read, and whether the server says the record is live.
@MainActor
protocol PolledReadOwner: AnyObject {
    var live: Bool { get }
    func refresh() async
}

/// One server read kept fresh while live, shared by the report slot and batch models: reads
/// never overlap, readers retain and release the poll loop, and a status the screen does not
/// show asks it once to reload. Polling is the only refresh mechanism; there is no realtime
/// transport.
@MainActor @Observable
final class PolledRead {
    nonisolated static let pollInterval: Duration = .seconds(3)

    private(set) var isLoading = false
    /// Callers waiting for the read in flight to finish. Observed, so a test can see a read
    /// queue behind the one in flight.
    private var loadWaiters: [CheckedContinuation<Void, Never>] = []
    /// Callers waiting to share one coalesced follow-up refresh after the in-flight read finishes.
    private var followUpWaiters: [CheckedContinuation<Bool, Never>] = []
    /// Co-waiters attached to an in-progress follow-up refresh (including after leader handoff).
    @ObservationIgnored private var activeFollowUpWaiters: [CheckedContinuation<Bool, Never>] = []
    @ObservationIgnored private var followUpBody: (() async -> Void)?
    var queuedLoads: Int { loadWaiters.count + (followUpWaiters.isEmpty ? 0 : 1) }

    @ObservationIgnored weak var owner: (any PolledReadOwner)?
    @ObservationIgnored private let waitForNextPoll: @Sendable () async throws -> Void
    @ObservationIgnored private var watchers = 0
    @ObservationIgnored private(set) var pollTask: Task<Void, Never>?
    @ObservationIgnored private var staleStatusReported: (status: String, shown: String)?

    init(waitForNextPoll: @escaping @Sendable () async throws -> Void) {
        self.waitForNextPoll = waitForNextPoll
    }

    /// Runs `body` once the read in flight finishes; a later read never overlaps it.
    func read(_ body: () async -> Void) async {
        while isLoading { await withCheckedContinuation { loadWaiters.append($0) } }
        guard !Task.isCancelled else { return }
        isLoading = true
        await runAndDrain(body)
    }

    func waitForRead() async {
        while isLoading { await withCheckedContinuation { loadWaiters.append($0) } }
    }

    /// Runs a refresh `body`, coalescing all additional refreshes requested while a read is in
    /// flight into ONE follow-up read once the in-flight read completes.
    func refresh(_ body: @escaping () async -> Void) async {
        while isLoading {
            followUpBody = body
            let shouldLead = await withCheckedContinuation {
                (continuation: CheckedContinuation<Bool, Never>) in
                followUpWaiters.append(continuation)
            }
            if !shouldLead { return }
            if Task.isCancelled {
                promoteNextFollowUpOrUnlock()
                return
            }
            await runAndDrain(body)
            return
        }
        guard !Task.isCancelled else { return }
        isLoading = true
        await runAndDrain(body)
    }

    private func runAndDrain(_ initialBody: () async -> Void) async {
        var handedOff = false
        defer {
            if !handedOff {
                promoteNextFollowUpOrUnlock()
            }
        }
        await initialBody()
        if !Task.isCancelled {
            let batch = activeFollowUpWaiters
            activeFollowUpWaiters = []
            for waiter in batch { waiter.resume(returning: false) }
        }
        while !Task.isCancelled, !followUpWaiters.isEmpty, let body = followUpBody {
            let waiters = followUpWaiters
            followUpWaiters = []
            followUpBody = nil
            activeFollowUpWaiters = waiters
            await body()
            if !Task.isCancelled {
                let done = activeFollowUpWaiters
                activeFollowUpWaiters = []
                for waiter in done { waiter.resume(returning: false) }
            }
        }
        if !activeFollowUpWaiters.isEmpty || !followUpWaiters.isEmpty {
            handedOff = true
            promoteNextFollowUpOrUnlock()
        }
    }

    private func promoteNextFollowUpOrUnlock() {
        if !activeFollowUpWaiters.isEmpty {
            let nextLeader = activeFollowUpWaiters.removeFirst()
            nextLeader.resume(returning: true)
        } else if !followUpWaiters.isEmpty {
            let nextLeader = followUpWaiters.removeFirst()
            activeFollowUpWaiters = followUpWaiters
            followUpWaiters = []
            followUpBody = nil
            nextLeader.resume(returning: true)
        } else {
            isLoading = false
            followUpBody = nil
            let waiters = loadWaiters
            loadWaiters = []
            for waiter in waiters { waiter.resume() }
        }
    }

    /// Whether `status` should make the screen reload its record: it differs from `shown` and
    /// has not been reported already.
    func isStale(_ status: String?, shown: String?) -> Bool {
        guard let status, let shown, shown != status else {
            staleStatusReported = nil
            return false
        }
        if let report = staleStatusReported, report.status == status, report.shown == shown { return false }
        staleStatusReported = (status, shown)
        return true
    }

    /// The first reader starts the loop and the last stops it.
    func retain(skipInitialRefresh: Bool = false) {
        watchers += 1
        startPolling(skipInitialRefresh: skipInitialRefresh)
    }

    func release() {
        watchers = max(0, watchers - 1)
        if watchers == 0 {
            pollTask?.cancel()
            pollTask = nil
        }
    }

    /// Retains until the calling task is cancelled, then releases.
    func hold() async {
        retain()
        defer { release() }
        let (cancelled, continuation) = AsyncStream<Never>.makeStream()
        for await _ in cancelled {}
        continuation.finish()
    }

    /// Starts the loop if a reader waits and none runs: after the record's status changes (a
    /// stopped run resumed) or an action ran.
    func startPolling(skipInitialRefresh: Bool = false) {
        guard pollTask == nil, watchers > 0 else { return }
        if skipInitialRefresh, owner?.live != true { return }
        pollTask = Task { [weak self] in
            guard let self else { return }
            if !skipInitialRefresh {
                await self.owner?.refresh()
            }
            while !Task.isCancelled, self.owner?.live == true {
                do {
                    try await self.waitForNextPoll()
                } catch {
                    break
                }
                if Task.isCancelled { return }
                await self.owner?.refresh()
            }
            // A stopped record is not polled; a later `retain()` or action starts it again.
            // release() cancels this loop before retain() can install a replacement.
            if !Task.isCancelled {
                self.pollTask = nil
            }
        }
    }
}

extension PolledRead {
    nonisolated static let defaultPause: @Sendable () async throws -> Void = {
        try await Task.sleep(for: pollInterval)
    }
}

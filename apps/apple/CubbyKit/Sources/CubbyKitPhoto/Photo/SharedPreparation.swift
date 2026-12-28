import Foundation

/// Work that several callers need finished before they go on, such as a system model download.
/// Callers that arrive while it runs share that run and its outcome. A caller that arrives later
/// starts it again, so a failure is retried and assets the system removed are fetched again.
///
/// A cancelled caller leaves at once. The run carries on for the others, and for the next lift.
actor SharedPreparation {
    private let work: @Sendable () async throws -> Void
    private var running: Task<Void, Never>?
    private var waiters: [UInt64: CheckedContinuation<Void, any Error>] = [:]
    private var nextWaiterID: UInt64 = 0

    init(_ work: @escaping @Sendable () async throws -> Void) {
        self.work = work
    }

    func run() async throws {
        let id = nextWaiterID
        nextWaiterID += 1
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation {
                (continuation: CheckedContinuation<Void, any Error>) in
                // Runs synchronously on this actor, so a cancellation that landed before this
                // point is caught here, and one that lands after finds the waiter below.
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                waiters[id] = continuation
                if running == nil { running = Task { await self.perform() } }
            }
        } onCancel: {
            Task { await self.leave(id) }
        }
    }

    /// Callers waiting on the current run, for tests.
    var waitingCount: Int { waiters.count }

    private func perform() async {
        let outcome: Result<Void, any Error>
        do {
            try await work()
            outcome = .success(())
        } catch {
            outcome = .failure(error)
        }
        running = nil
        let finished = waiters
        waiters = [:]
        for waiter in finished.values { waiter.resume(with: outcome) }
    }

    private func leave(_ id: UInt64) {
        waiters.removeValue(forKey: id)?.resume(throwing: CancellationError())
    }
}

import CubbyKitCore
import Foundation

/// One bounded pool of Vision permits shared by every on-device photo analysis in the process:
/// the review sheet's `LocalPhotoAnalyzer` and the library's background classification sweep
/// both run through `PhotoVisionGate.shared`, so their combined Vision work never exceeds
/// `permits` at once.
///
/// Waiters queue in two FIFO lanes. Whenever a permit frees, every queued `.interactive` waiter
/// is served before any `.background` one, so a review sheet opened mid-sweep takes the next free
/// slots and the sweep resumes once the sheet's analysis drains. In-flight work is never
/// interrupted; only queued work yields.
///
/// A permit is handed straight from the releasing holder to the next waiter, so a waiter that
/// arrives in between can never jump the queue. A waiter cancelled before it is granted leaves the
/// queue and throws `CancellationError`; a holder releases its permit however its operation ends.
public actor PhotoVisionGate {
    public enum Lane: Sendable, Hashable {
        /// Work the person is waiting on (the import review sheet, Diagnostics).
        case interactive
        /// Work nobody is waiting on (the classification sweep, a bulk import run).
        case background
    }

    public static let shared = PhotoVisionGate(permits: 4)

    /// Subject lifts running at once, whatever the number of image-work slots. Each holds a
    /// decoded source and many full-size planes (hundreds of megabytes at its peak), so a phone
    /// runs one at a time and its other slots stay free for descriptions and transfers. A Mac
    /// keeps the four that the server leases across all devices.
    #if os(macOS)
        static let subjectLifts = PhotoVisionGate(permits: 4)
    #else
        static let subjectLifts = PhotoVisionGate(permits: 1)
    #endif

    public nonisolated let permits: Int
    private var held = 0
    private var interactiveWaiters: [Waiter] = []
    private var backgroundWaiters: [Waiter] = []

    private struct Waiter {
        let id: UInt64
        let continuation: CheckedContinuation<Void, any Error>
    }
    private var nextWaiterID: UInt64 = 0
    /// Test seam: called on this actor each time a caller joins a lane's queue.
    private let onEnqueue: (@Sendable (Lane) -> Void)?

    public init(permits: Int) {
        self.init(permits: permits, onEnqueue: nil)
    }

    init(permits: Int, onEnqueue: (@Sendable (Lane) -> Void)?) {
        self.permits = max(1, permits)
        self.onEnqueue = onEnqueue
    }

    /// Runs `operation` while holding one permit from `lane`, waiting for one if all are held.
    /// Throws `CancellationError` if the calling task is cancelled before a permit is granted.
    public func withPermit<T>(
        _ lane: Lane,
        isolation: isolated (any Actor)? = #isolation,
        _ operation: () async throws -> sending T
    ) async throws -> sending T {
        try await acquire(lane)
        do {
            let value = try await operation()
            await release()
            return value
        } catch {
            await release()
            throw error
        }
    }

    /// Permits currently held, for tests and diagnostics.
    public var heldCount: Int { held }

    /// Queued waiters per lane, for tests and diagnostics.
    public func waitingCount(_ lane: Lane) -> Int {
        switch lane {
        case .interactive: interactiveWaiters.count
        case .background: backgroundWaiters.count
        }
    }

    private func acquire(_ lane: Lane) async throws {
        try Task.checkCancellation()
        // A release hands its permit straight to a queued waiter, so a free permit means both
        // lanes are empty and nobody is skipped.
        if held < permits {
            held += 1
            return
        }
        let id = nextWaiterID
        nextWaiterID += 1
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation {
                (continuation: CheckedContinuation<Void, any Error>) in
                // Runs synchronously on this actor, so a cancellation that landed before this
                // point is caught here, and one that lands after finds the queued waiter below.
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                let waiter = Waiter(id: id, continuation: continuation)
                switch lane {
                case .interactive: interactiveWaiters.append(waiter)
                case .background: backgroundWaiters.append(waiter)
                }
                onEnqueue?(lane)
            }
        } onCancel: {
            Task { await self.cancelWaiter(id) }
        }
    }

    private func release() {
        if !interactiveWaiters.isEmpty {
            interactiveWaiters.removeFirst().continuation.resume()
        } else if !backgroundWaiters.isEmpty {
            backgroundWaiters.removeFirst().continuation.resume()
        } else {
            held -= 1
        }
    }

    /// A no-op when the waiter was already granted its permit: that task then holds the permit
    /// and its `withPermit` releases it as usual.
    private func cancelWaiter(_ id: UInt64) {
        if let index = interactiveWaiters.firstIndex(where: { $0.id == id }) {
            interactiveWaiters.remove(at: index).continuation.resume(throwing: CancellationError())
        } else if let index = backgroundWaiters.firstIndex(where: { $0.id == id }) {
            backgroundWaiters.remove(at: index).continuation.resume(throwing: CancellationError())
        }
    }
}

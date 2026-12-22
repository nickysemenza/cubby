import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto

@Suite("PhotoVisionGate", .timeLimit(.minutes(1)))
struct PhotoVisionGateTests {
    /// Records which holders got a permit, in order, and the most that held one at once.
    final class Ledger: Sendable {
        private struct State {
            var admitted: [String] = []
            var inside = 0
            var maxInside = 0
        }
        private let state = Mutex(State())

        func enter(_ name: String) {
            state.withLock {
                $0.admitted.append(name)
                $0.inside += 1
                $0.maxInside = max($0.maxInside, $0.inside)
            }
        }

        func exit() { state.withLock { $0.inside -= 1 } }

        var admitted: [String] { state.withLock { $0.admitted } }
        var maxInside: Int { state.withLock { $0.maxInside } }
    }

    struct Boom: Error {}

    /// A gate whose every enqueue arrives at `queued`, plus holders that park on `parked` inside
    /// their permit, so the test sequences admission without timing.
    struct Harness {
        let queued = Gate()
        let parked = Gate()
        let ledger = Ledger()
        let gate: PhotoVisionGate

        init(permits: Int) {
            let queued = queued
            gate = PhotoVisionGate(permits: permits) { _ in queued.signal() }
        }

        func start(_ name: String, _ lane: PhotoVisionGate.Lane) -> Task<Void, any Error> {
            Task { [gate, ledger, parked] in
                try await gate.withPermit(lane) {
                    ledger.enter(name)
                    defer { ledger.exit() }
                    try await parked.pass()
                }
            }
        }

        func waiting() async -> Int {
            await gate.waitingCount(.interactive) + gate.waitingCount(.background)
        }
    }

    @Test func capHoldsAcrossMixedLanes() async throws {
        let harness = Harness(permits: 2)
        let names = ["i1", "b1", "i2", "b2", "i3", "b3"]
        let tasks = names.map { harness.start($0, $0.hasPrefix("i") ? .interactive : .background) }
        await harness.parked.arrivals(2)
        await harness.queued.arrivals(4)
        #expect(await harness.gate.heldCount == 2)
        #expect(await harness.waiting() == 4)

        // Each release lets one holder out and admits exactly one waiter into its permit.
        for released in 1...names.count {
            harness.parked.release()
            await harness.parked.arrivals(min(names.count, released + 2))
            #expect(harness.ledger.maxInside <= 2)
        }
        for task in tasks { try await task.value }

        #expect(harness.ledger.maxInside == 2)
        #expect(Set(harness.ledger.admitted) == Set(names))
        #expect(await harness.gate.heldCount == 0)
        #expect(await harness.waiting() == 0)
    }

    @Test func interactiveWaitersPreemptQueuedBackgroundWaiters() async throws {
        let harness = Harness(permits: 1)
        var tasks = [harness.start("sweep-0", .background)]
        await harness.parked.arrivals(1)
        // Queue the sweep first, then the sheet, one at a time so each lane's FIFO order is fixed.
        for (index, name) in ["sweep-1", "sweep-2", "sheet-1", "sheet-2"].enumerated() {
            tasks.append(harness.start(name, name.hasPrefix("sheet") ? .interactive : .background))
            await harness.queued.arrivals(index + 1)
        }
        #expect(await harness.gate.waitingCount(.background) == 2)
        #expect(await harness.gate.waitingCount(.interactive) == 2)

        for admitted in 2...5 {
            harness.parked.release()
            await harness.parked.arrivals(admitted)
        }
        harness.parked.release()
        for task in tasks { try await task.value }

        #expect(harness.ledger.admitted == ["sweep-0", "sheet-1", "sheet-2", "sweep-1", "sweep-2"])
        #expect(harness.ledger.maxInside == 1)
        #expect(await harness.gate.heldCount == 0)
    }

    @Test func cancelledWaitersAndFailedHoldersNeverLeakPermits() async throws {
        let harness = Harness(permits: 1)
        let gate = harness.gate
        let owner = harness.start("owner", .background)
        await harness.parked.arrivals(1)

        // A queued waiter cancelled before it is granted leaves the queue and throws.
        let cancelledSheet = harness.start("cancelled-sheet", .interactive)
        await harness.queued.arrivals(1)
        let survivor = harness.start("survivor", .background)
        await harness.queued.arrivals(2)
        cancelledSheet.cancel()
        await #expect(throws: CancellationError.self) { try await cancelledSheet.value }
        #expect(await harness.waiting() == 1)
        #expect(await gate.heldCount == 1)

        // The permit passes over the cancelled waiter to the one behind it.
        harness.parked.release()
        try await owner.value
        await harness.parked.arrivals(2)
        harness.parked.release()
        try await survivor.value
        #expect(harness.ledger.admitted == ["owner", "survivor"])
        #expect(await gate.heldCount == 0)

        // A task already cancelled never takes a permit.
        let preCancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await gate.withPermit(.interactive) { 1 }
        }
        await #expect(throws: CancellationError.self) { try await preCancelled.value }
        #expect(await gate.heldCount == 0)

        // A holder that throws releases its permit.
        await #expect(throws: Boom.self) {
            try await gate.withPermit(.interactive) { () async throws -> Int in throw Boom() }
        }
        #expect(await gate.heldCount == 0)

        // A holder cancelled mid-operation releases its permit once the operation unwinds.
        let blocker = Gate()
        let cancelledHolder = Task { try await gate.withPermit(.background) { try await blocker.pass() } }
        await blocker.arrivals(1)
        #expect(await gate.heldCount == 1)
        cancelledHolder.cancel()
        await #expect(throws: CancellationError.self) { try await cancelledHolder.value }
        #expect(await gate.heldCount == 0)

        // Nothing is wedged: the next caller gets a permit straight away.
        #expect(try await gate.withPermit(.background) { 42 } == 42)
        #expect(await gate.heldCount == 0)
        #expect(await harness.waiting() == 0)
    }
}

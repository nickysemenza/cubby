import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKitPhoto

@Suite("SharedPreparation", .timeLimit(.minutes(1)))
struct SharedPreparationTests {
    struct Boom: Error {}

    private func waitForWaiters(_ count: Int, on preparation: SharedPreparation) async {
        while await preparation.waitingCount != count, !Task.isCancelled { await Task.yield() }
    }

    @Test func concurrentCallersShareOneRun() async throws {
        let downloading = Gate()
        let preparation = SharedPreparation { try await downloading.pass() }
        let callers = (0..<4).map { _ in Task { try await preparation.run() } }
        await waitForWaiters(4, on: preparation)
        await downloading.arrivals(1)
        downloading.open()
        for caller in callers { try await caller.value }
        #expect(downloading.arrived == 1)

        // Later callers check again rather than trust an old answer.
        try await preparation.run()
        #expect(downloading.arrived == 2)
    }

    @Test func aCancelledCallerLeavesWithoutStoppingTheOthers() async throws {
        let downloading = Gate()
        let preparation = SharedPreparation { try await downloading.pass() }
        let first = Task { try await preparation.run() }
        await downloading.arrivals(1)
        let second = Task { try await preparation.run() }
        await waitForWaiters(2, on: preparation)

        first.cancel()
        await #expect(throws: CancellationError.self) { try await first.value }
        #expect(await preparation.waitingCount == 1)

        downloading.release()
        try await second.value
        #expect(downloading.arrived == 1)
    }

    @Test func aFailureReachesEveryCallerAndTheNextOneTriesAgain() async throws {
        let downloading = Gate()
        let fails = Mutex(true)
        let preparation = SharedPreparation {
            try await downloading.pass()
            if fails.withLock({ $0 }) { throw Boom() }
        }
        let callers = (0..<2).map { _ in Task { try await preparation.run() } }
        await waitForWaiters(2, on: preparation)
        downloading.open()
        for caller in callers {
            await #expect(throws: Boom.self) { try await caller.value }
        }
        #expect(downloading.arrived == 1)

        fails.withLock { $0 = false }
        try await preparation.run()
        #expect(downloading.arrived == 2)
    }
}

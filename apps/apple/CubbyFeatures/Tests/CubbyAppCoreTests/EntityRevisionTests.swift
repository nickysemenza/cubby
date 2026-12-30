import CubbyKit
import CubbyTestSupport
import Observation
import Synchronization
import Testing

@testable import CubbyAppCore

@Suite("Entity revisions", .timeLimit(.minutes(1)))
@MainActor
struct EntityRevisionTests {
    @Test("Reading one key's revision observes writes to that key only")
    func isolated() {
        let revisions = EntityRevisions()
        let changed = Mutex(false)
        withObservationTracking {
            _ = revisions.revision(of: [.product])
        } onChange: {
            changed.withLock { $0 = true }
        }
        revisions.record([.location])
        #expect(!changed.withLock { $0 })
        revisions.record([.product])
        #expect(changed.withLock { $0 })
        #expect(revisions.revision(of: [.product, .location]) == 2)
    }

    @Test("Mid-load entity changes stay unacknowledged until ready and trigger one catch-up reload")
    func midLoadChangesDeferUntilReadyAndReloadOnce() async {
        let catchUp = ScreenCatchUp()
        let keys: Set<EntityKey> = [.product]
        var reloadCount = 0

        // Baseline recorded while the initial load is in flight (`ready: false`).
        await EntityChangeReloadStep.run(catchUp: catchUp, keys: keys, revision: 5, ready: false) {
            reloadCount += 1
        }
        #expect(reloadCount == 0)
        #expect(catchUp.writes?.revision == 5)

        // Two remote mutations arrive while the initial load is still in flight: neither runs
        // reload nor advances `catchUp.writes`.
        await EntityChangeReloadStep.run(catchUp: catchUp, keys: keys, revision: 6, ready: false) {
            reloadCount += 1
        }
        await EntityChangeReloadStep.run(catchUp: catchUp, keys: keys, revision: 7, ready: false) {
            reloadCount += 1
        }
        #expect(reloadCount == 0)
        #expect(catchUp.writes?.revision == 5)

        // Once the initial load settles (`ready: true`), one catch-up reload runs and acknowledges
        // revision 7.
        await EntityChangeReloadStep.run(catchUp: catchUp, keys: keys, revision: 7, ready: true) {
            reloadCount += 1
        }
        #expect(reloadCount == 1)
        #expect(catchUp.writes?.revision == 7)

        // Re-evaluating at the same revision does not reload again.
        await EntityChangeReloadStep.run(catchUp: catchUp, keys: keys, revision: 7, ready: true) {
            reloadCount += 1
        }
        #expect(reloadCount == 1)
    }

    @Test("Cancelled catch-up reload leaves revision unacknowledged so the next step retries")
    func cancelledReloadRetriesOnNextStep() async {
        let catchUp = ScreenCatchUp()
        let keys: Set<EntityKey> = [.vendor]
        catchUp.writes = (keys, 1)

        let started = Gate()
        let release = Gate()
        defer { release.open() }
        var reloadCount = 0

        let cancelledTask = Task {
            await EntityChangeReloadStep.run(catchUp: catchUp, keys: keys, revision: 2, ready: true) {
                reloadCount += 1
                started.signal()
                try? await release.pass()
            }
        }
        await started.arrivals(1)
        cancelledTask.cancel()
        release.open()
        await cancelledTask.value

        #expect(reloadCount == 1)
        #expect(catchUp.writes?.revision == 1)

        await EntityChangeReloadStep.run(catchUp: catchUp, keys: keys, revision: 2, ready: true) {
            reloadCount += 1
        }
        #expect(reloadCount == 2)
        #expect(catchUp.writes?.revision == 2)
    }
}

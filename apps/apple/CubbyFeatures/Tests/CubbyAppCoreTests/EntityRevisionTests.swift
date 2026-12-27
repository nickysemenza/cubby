import CubbyKit
import Observation
import Synchronization
import Testing

@testable import CubbyAppCore

@Suite("Entity revisions")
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
}

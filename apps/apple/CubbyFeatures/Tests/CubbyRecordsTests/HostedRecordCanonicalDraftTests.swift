import CubbyKit
import Foundation
import Testing

@testable import CubbyRecords

@MainActor
@Suite("Hosted record drafts after a merge")
struct HostedRecordCanonicalDraftTests {
    private final class Page: HostedRecordRetaining {
        var canonicalPath: HostedRecordPath?
        var isDirty = false
        var isUsable = true
        let isWarm = true

        func setVisible(_ visible: Bool) {}
        func stop() { isUsable = false }
    }

    @Test func aCoveredOwnerKeepsItsPageUntilTheDraftIsReleased() {
        let pool = HostedRecordPool<Page>()
        let original = HostedRecordPath.record(.product, id: "PRD-A")
        let survivor = HostedRecordPath.record(.product, id: "PRD-B")
        let firstOwner = UUID()
        let page = pool.show(original, owner: firstOwner) { Page() }.host
        page.canonicalPath = survivor
        page.isDirty = true

        pool.hide(owner: firstOwner)
        let otherOwner = UUID()
        #expect(pool.show(survivor, owner: otherOwner) { Page() }.host !== page)
        #expect(pool.show(original, owner: firstOwner) { Page() }.host === page)
        #expect(pool.show(survivor, owner: firstOwner) { Page() }.host === page)
        pool.release(owner: firstOwner)

        let reopened = pool.show(survivor, owner: UUID()) { Page() }
        #expect(reopened.host === page)
        #expect(reopened.source == .retained)
        #expect(page.isUsable && page.isDirty)
    }

    @Test func aDetachedDraftMatchesItsSurvivorEvenWhenItsOwnerOpenedTheOldRoute() {
        let pool = HostedRecordPool<Page>()
        let original = HostedRecordPath.record(.product, id: "PRD-A")
        let survivor = HostedRecordPath.record(.product, id: "PRD-B")
        let firstOwner = UUID()
        let page = pool.show(original, owner: firstOwner) { Page() }.host
        page.canonicalPath = survivor
        page.isDirty = true
        pool.release(owner: firstOwner)

        #expect(pool.show(original, owner: UUID()) { Page() }.host !== page)
        #expect(pool.show(survivor, owner: UUID()) { Page() }.host === page)
    }
}

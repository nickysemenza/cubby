import CubbyAppCore
import CubbyKit
import Foundation
import Testing

@testable import CubbyRecords

@MainActor
private final class FakePage: HostedRecordRetaining {
    var isDirty = false
    var isUsable = true
    var isWarm = true
    var stopped = false
    var visible = true
    func setVisible(_ visible: Bool) { self.visible = visible }
    func stop() { stopped = true; isUsable = false }
}

// Failure modes: a pushed screen losing the page beneath it; an unsaved draft discarded by Back,
// by memory pressure or by newer clean pages; web views accumulating without bound; an unready
// spare stranding a screen.
@MainActor
@Suite("Hosted record web view pool")
struct HostedRecordPoolTests {
    private let pool = HostedRecordPool<FakePage>()

    private func path(_ id: String) -> HostedRecordPath { .record(.product, id: id) }

    @discardableResult
    private func show(_ id: String, _ owner: UUID) -> FakePage {
        pool.show(path(id), owner: owner) { FakePage() }.host
    }

    @Test func coveredScreenKeepsItsPageAndAClosedOneDoesNot() {
        let owner = UUID()
        let page = show("PRD-A", owner)
        pool.hide(owner: owner)
        #expect(!page.visible)
        #expect(show("PRD-A", owner) === page)
        #expect(page.visible)
        pool.release(owner: owner)
        #expect(page.stopped)
    }

    @Test func draftOutlivesItsScreenAndReattachesToTheSameRecordOnly() {
        let first = UUID()
        let page = show("PRD-A", first)
        page.isDirty = true
        pool.release(owner: first)
        #expect(!page.stopped)
        #expect(show("PRD-B", UUID()) !== page)
        let returned = UUID()
        #expect(show("PRD-A", returned) === page)
        // Saved, then closed: nothing left to keep.
        page.isDirty = false
        pool.release(owner: returned)
        #expect(page.stopped)
    }

    @Test func aDraftOnScreenInAnotherWindowIsNotTaken() {
        let page = show("PRD-A", UUID())
        page.isDirty = true
        #expect(show("PRD-A", UUID()) !== page)
    }

    @Test func spareIsUsedOnceAndOnlyWhenReady() {
        let spare = FakePage()
        spare.isWarm = false
        pool.keepSpare(spare)
        #expect(show("PRD-A", UUID()) !== spare)
        spare.isWarm = true
        let opened = pool.show(path("PRD-B"), owner: UUID()) { FakePage() }
        #expect(opened.host === spare)
        #expect(opened.source == .spare)
        #expect(pool.spare == nil)
        #expect(pool.hasRoomForSpare)
    }

    @Test func capKeepsDraftsThenTheMostRecentCleanPages() {
        let ids = ["PRD-A", "PRD-B", "PRD-C", "PRD-D"]
        let pages = ids.map { id in
            let owner = UUID()
            let page = show(id, owner)
            page.isDirty = id == "PRD-A"
            pool.hide(owner: owner)
            return page
        }
        #expect(pages.map(\.stopped) == [false, true, false, false])
        let spare = FakePage()
        #expect(!pool.hasRoomForSpare)
        pool.keepSpare(spare)
        #expect(pages.map(\.stopped) == [false, true, true, false])
        #expect(pool.hiddenCount == 3)
    }

    @Test func aDeepStackKeepsItsListOverMiddleRecords() {
        let listOwner = UUID()
        let list = pool.show(.list(.product), owner: listOwner) { FakePage() }.host
        pool.hide(owner: listOwner)
        pool.keepSpare(FakePage())
        let records = ["PRD-A", "PRD-B", "PRD-C"].map { id in
            let owner = UUID()
            let page = show(id, owner)
            pool.hide(owner: owner)
            if pool.hasRoomForSpare { pool.keepSpare(FakePage()) }
            return page
        }
        #expect(!list.stopped)
        // The spare was used for a push once room ran out; the oldest record went before the list.
        #expect(records.map(\.stopped) == [true, false, false])
        #expect(pool.hiddenCount == 3)
    }

    @Test func draftsPushOutTheSpareButStayBounded() {
        let spare = FakePage()
        pool.keepSpare(spare)
        spare.isWarm = false
        let drafts = (0..<4).map { index in
            let owner = UUID()
            let page = show("PRD-\(index)", owner)
            page.isDirty = true
            pool.release(owner: owner)
            return page
        }
        #expect(spare.stopped)
        #expect(drafts.map(\.stopped) == [true, false, false, false])
    }

    @Test func memoryPressureDropsHiddenCleanPagesOnly() {
        let visible = show("PRD-A", UUID())
        let hidden = UUID()
        let clean = show("PRD-B", hidden)
        pool.hide(owner: hidden)
        let closed = UUID()
        let draft = show("PRD-C", closed)
        draft.isDirty = true
        pool.release(owner: closed)
        let spare = FakePage()
        pool.keepSpare(spare)
        pool.dropClean()
        #expect(!visible.stopped && !draft.stopped)
        #expect(clean.stopped && spare.stopped)
    }

    /// A popped screen releases its page by going away, so its page must not keep it.
    @Test func aHiddenPageLetsGoOfItsScreen() {
        final class Screen {}
        let model = AppModel.preview(signedIn: true)
        model.nativeWorkspaces.bootstrap = { _, _, _, _ in throw URLError(.notConnectedToInternet) }
        let owner = UUID()
        weak var held: Screen?
        do {
            let screen = Screen()
            held = screen
            _ = HostedRecords.shared.show(
                path("PRD-A"), owner: owner, model: model,
                handlers: .init(close: { withExtendedLifetime(screen) {} }))
        }
        #expect(held != nil)
        HostedRecords.shared.hide(owner: owner)
        #expect(held == nil)
        HostedRecords.shared.release(owner: owner)
    }

    @Test func signedOutPagesAreReplaced() {
        let owner = UUID()
        let page = show("PRD-A", owner)
        page.stop()
        #expect(show("PRD-A", owner) !== page)
    }
}

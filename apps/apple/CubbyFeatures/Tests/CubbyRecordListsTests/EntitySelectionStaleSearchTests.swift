import CubbyAppCore
import CubbyKit
import CubbyTestSupport
import Foundation
import Testing

@testable import CubbyRecordLists

@Suite("Entity selection with stale search rows", .timeLimit(.minutes(1)))
@MainActor
struct EntitySelectionStaleSearchTests {
    private func makeRow(_ id: String, title: String) throws -> EntityRow {
        let raw: JSONValue = ["id": .string(id), "name": .string(title)]
        return try #require(EntityCatalog[.product].row(from: raw))
    }

    @Test("Retained previous search rows cannot be selected, select-all'd, or bulk-edited")
    func stalePreviousRowsAreExcludedFromSelectionAndBulkActions() async throws {
        let appModel = AppModel.preview(signedIn: true)
        let descriptor = EntityCatalog[.product]
        let oldRows = [
            try makeRow("PRD-1111", title: "Old Hammer"),
            try makeRow("PRD-2222", title: "Old Wrench"),
        ]
        let newRows = [
            try makeRow("PRD-3333", title: "New Saw")
        ]

        let secondQueryGate = Gate()
        defer { secondQueryGate.open() }

        let list = GenericEntityListModel(
            descriptor: descriptor,
            client: appModel.client,
            searchLoader: { query, _ in
                if query == "new" {
                    try await secondQueryGate.pass()
                    return ListPage(
                        items: newRows,
                        meta: ListPageMeta(
                            pageIndex: 0, pageSize: 25, totalCount: newRows.count,
                            hasNextPage: false))
                }
                return ListPage(
                    items: oldRows,
                    meta: ListPageMeta(
                        pageIndex: 0, pageSize: 25, totalCount: oldRows.count, hasNextPage: false))
            },
            searchDebounceNanoseconds: 0
        )

        // Load the first query and select both rows.
        list.setSearchQuery("old")
        await list.searchModel?.refresh()
        #expect(list.searchModel?.phase == .loaded)
        #expect(list.searchModel?.isShowingPreviousRows == false)
        #expect(EntitySelectionController.actionableRows(in: list).map(\.id) == ["PRD-1111", "PRD-2222"])

        let selection = EntitySelectionController()
        selection.begin()
        selection.toggleSelectAll(in: list)
        #expect(selection.selectedIDs == ["PRD-1111", "PRD-2222"])
        #expect(selection.selectedRows(in: list).map(\.id) == ["PRD-1111", "PRD-2222"])

        // Start a newer query whose response is parked; retained rows from "old" stay visible
        // dimmed, so `isShowingPreviousRows` is true.
        list.setSearchQuery("new")
        await secondQueryGate.arrivals(1)
        #expect(list.searchModel?.isShowingPreviousRows == true)
        #expect(EntitySelectionController.isReplacingSearchRows(in: list))

        // Actionable rows and resolved selection must be empty even while old IDs are still in
        // `selectedIDs`.
        #expect(EntitySelectionController.actionableRows(in: list).isEmpty)
        #expect(selection.selectedRows(in: list).isEmpty)

        // Direct selection mutations and Select All must refuse stale IDs while replacing.
        selection.selectedIDs = []
        selection.toggleSelectAll(in: list)
        #expect(selection.selectedIDs.isEmpty)
        let applied = selection.applySelection(["PRD-1111", "PRD-2222"], in: list)
        #expect(applied.isEmpty)
        #expect(selection.selectedIDs.isEmpty)

        // Bulk edit / merge / delete cannot be dispatched while replacing search rows, even if
        // stale IDs were still sitting in `selection.selectedIDs` or passed directly with
        // `allowsActions: false`.
        selection.selectedIDs = ["PRD-1111", "PRD-2222"]
        let barActions = ActionPlacement.selectionBar(entity: descriptor, rows: oldRows)
        let bulkEdit = try #require(barActions.first { $0.kind == .bulkEdit })
        let delete = try #require(
            barActions.first {
                if case .plan(let plan) = $0.kind { return plan.kind == .delete }
                return false
            })

        selection.run(bulkEdit, descriptor: descriptor, in: list, appModel: appModel)
        #expect(selection.bulkEdit == nil)
        #expect(selection.blockedReason == nil)

        selection.run(delete, descriptor: descriptor, in: list, appModel: appModel)
        #expect(selection.confirmingDelete == nil)

        selection.run(
            bulkEdit, descriptor: descriptor, rows: oldRows, appModel: appModel,
            allowsActions: false)
        #expect(selection.bulkEdit == nil)

        // An enabled action with empty rows (e.g. after stale IDs are filtered out) must also be
        // refused rather than dispatching a write with no IDs.
        selection.run(bulkEdit, descriptor: descriptor, rows: [], appModel: appModel)
        #expect(selection.bulkEdit == nil)

        // Once the new query finishes, only the new rows become selectable and bulk-editable.
        secondQueryGate.open()
        await list.searchModel?.refresh()
        #expect(list.searchModel?.isShowingPreviousRows == false)
        #expect(EntitySelectionController.actionableRows(in: list).map(\.id) == ["PRD-3333"])

        // Old stale IDs still in `selectedIDs` are never returned by `selectedRows(in:)`.
        #expect(selection.selectedRows(in: list).isEmpty)

        selection.selectedIDs = []
        selection.toggleSelectAll(in: list)
        #expect(selection.selectedIDs == ["PRD-3333"])
        selection.run(bulkEdit, descriptor: descriptor, in: list, appModel: appModel)
        #expect(selection.bulkEdit?.ids == ["PRD-3333"])
    }
}

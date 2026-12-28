import CubbyKit
import Foundation
import Testing

@testable import CubbyRecords

@Suite("Record page renderer and load states")
@MainActor
struct RecordPageTests {
    @Test("Category and Run use the shared record page while other entities keep the legacy screen")
    func migratedEntitiesUseRecordPage() {
        #expect(EntityDetailView.usesRecordPage(.productCategory))
        #expect(EntityDetailView.usesRecordPage(.run))
        #expect(!EntityDetailView.usesRecordPage(.product))
        #expect(!EntityDetailView.usesRecordPage(.purchase))
        #expect(!EntityDetailView.usesRecordPage(.location))
    }

    @Test("Load store gates Run evidence to purchase repair and hides folded Agent trace while live")
    func loadStoreMapsStatesAndRunCustomViews() throws {
        let runDescriptor = EntityCatalog[.run]
        let importRow = try #require(
            runDescriptor.row(from: [
                "id": "RUN-TEST1",
                "purpose": "mail_import",
                "status": "completed",
            ]))
        let repairRow = try #require(
            runDescriptor.row(from: [
                "id": "RUN-TEST2",
                "purpose": "purchase_repair",
                "status": "completed",
            ]))

        let importStore = RecordPageLoadStore(descriptor: runDescriptor, recordID: "RUN-TEST1")
        #expect(
            importStore.loadOf(
                "view:repair-evidence",
                row: importRow,
                relationSections: [],
                connectedRecords: nil,
                quality: nil,
                reportBatch: nil,
                opening: .finished) == .empty)
        #expect(
            importStore.loadOf(
                "view:agent-transcript",
                row: importRow,
                relationSections: [],
                connectedRecords: nil,
                quality: nil,
                reportBatch: nil,
                opening: .live) == .empty)
        #expect(
            importStore.loadOf(
                "view:agent-transcript",
                row: importRow,
                relationSections: [],
                connectedRecords: nil,
                quality: nil,
                reportBatch: nil,
                opening: .finished) == .ready())

        let repairStore = RecordPageLoadStore(descriptor: runDescriptor, recordID: "RUN-TEST2")
        #expect(
            repairStore.loadOf(
                "view:repair-evidence",
                row: repairRow,
                relationSections: [],
                connectedRecords: nil,
                quality: nil,
                reportBatch: nil,
                opening: .finished) == .ready())
    }

    @Test("Sparse and full synthetic categories plan expected visible sections, previews, and More actions")
    func categorySparseVsFullPlanning() throws {
        let descriptor = EntityCatalog[.productCategory]
        let sparseRow = try #require(
            descriptor.row(from: [
                "id": "CAT-SP01",
                "name": "Synthetic Sparse",
                "spendingCategoryMode": "inherit",
                "productCount": 0,
            ]))
        let sparseStore = RecordPageLoadStore(descriptor: descriptor, recordID: sparseRow.id)
        sparseStore.setCustomLoad("relation:products", .empty)
        let sparsePlan = DetailPagePlanner.plan(
            page: descriptor.presentation.page,
            actions: descriptor.presentation.heroActions.map(\.rawValue),
            loadOf: { output in
                sparseStore.loadOf(
                    output,
                    row: sparseRow,
                    relationSections: [],
                    connectedRecords: nil,
                    quality: nil,
                    reportBatch: nil)
            },
            can: { _ in true })

        let sparseIDs = Set(sparsePlan.main.map(\.id) + sparsePlan.side.map(\.id))
        #expect(sparseIDs.contains("spending-classification"))
        // `catalog` declares `whenEmpty: "create:product"` (`emptyKeep`), so it stays visible as
        // an empty section with its Add action when creation is allowed, while empty facts/photos
        // sections stay hidden.
        let sparseCatalog = try #require(sparsePlan.main.first { $0.id == "catalog" })
        #expect(sparseCatalog.state == .empty)
        #expect(sparseCatalog.emptyActions.contains("create:product"))
        #expect(!sparseIDs.contains("about"))
        #expect(!sparseIDs.contains("photos"))

        // When creation is disallowed, `catalog` hides too.
        let readOnlyPlan = DetailPagePlanner.plan(
            page: descriptor.presentation.page,
            actions: descriptor.presentation.heroActions.map(\.rawValue),
            loadOf: { output in
                sparseStore.loadOf(
                    output,
                    row: sparseRow,
                    relationSections: [],
                    connectedRecords: nil,
                    quality: nil,
                    reportBatch: nil)
            },
            can: { _ in false })
        #expect(!readOnlyPlan.main.contains { $0.id == "catalog" })

        let fullRow = try #require(
            descriptor.row(from: [
                "id": "CAT-FL01",
                "name": "Synthetic Full",
                "description": "Synthetic description",
                "spendingCategoryMode": "mapped",
                "spendingCategoryId": "SPC-0001",
                "spendingCategoryName": "Household",
                "effectiveSpendingCategory": "Household",
                "productCount": 24,
            ]))
        let fullStore = RecordPageLoadStore(descriptor: descriptor, recordID: fullRow.id)
        fullStore.setCustomLoad("relation:products", .ready(count: 24))
        let fullPlan = DetailPagePlanner.plan(
            page: descriptor.presentation.page,
            actions: descriptor.presentation.heroActions.map(\.rawValue),
            loadOf: { output in
                fullStore.loadOf(
                    output,
                    row: fullRow,
                    relationSections: [],
                    connectedRecords: nil,
                    quality: nil,
                    reportBatch: nil)
            },
            can: { _ in true })

        let catalog = try #require(fullPlan.main.first { $0.id == "catalog" })
        #expect(catalog.rows == 12)
        #expect(catalog.viewAll != nil)
        #expect(fullPlan.side.contains { $0.id == "spending-classification" })
    }
}

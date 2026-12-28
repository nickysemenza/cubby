import CubbyAPI
import CubbyKit
import CubbyRecordUI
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

    @Test("Run header line omits subtitle already shown in detail.lines")
    func runHeaderLineDoesNotRepeatOutcome() throws {
        let descriptor = EntityCatalog[.run]
        let row = EntityRow(
            id: "RUN-HDR1",
            title: "Review photos",
            subtitle: "Nothing changed yet",
            imageURL: nil,
            raw: [
                "id": "RUN-HDR1",
                "displayName": "Review photos",
                "purpose": "photo_inventory",
                "status": "running",
                "outcomeLine": "Nothing changed yet",
            ]
        )
        #expect(DetailHeaderLine.text(descriptor: descriptor, row: row) == nil)
    }

    @Test("Connected drops direct links outside the resolved page remainder")
    func connectedFiltersToDirectUnownedLinks() throws {
        let previewData = Data(
            """
            {
              "views": [
                {
                  "viewKey": "products",
                  "title": "Products",
                  "targetEntity": "product",
                  "totalCount": 1,
                  "evidence": false,
                  "items": [{
                    "target": {"entityKind": "product", "entityId": "PRD-2222", "label": "Shelf"},
                    "paths": [[
                      {"entityKind": "productCategory", "entityId": "CAT-2234", "label": "Supplies"},
                      {
                        "entityKind": "product",
                        "entityId": "PRD-2222",
                        "label": "Shelf",
                        "via": {"relationshipKey": "products", "label": "Products", "sourceKey": "productCategory", "provenance": []}
                      }
                    ]],
                    "shortestHops": 1
                  }]
                },
                {
                  "viewKey": "purchases",
                  "title": "Purchases",
                  "targetEntity": "purchase",
                  "totalCount": 2,
                  "evidence": false,
                  "items": [
                    {
                      "target": {"entityKind": "purchase", "entityId": "PUR-2222", "label": "Unowned direct order"},
                      "paths": [[
                        {"entityKind": "productCategory", "entityId": "CAT-2234", "label": "Supplies"},
                        {
                          "entityKind": "purchase",
                          "entityId": "PUR-2222",
                          "label": "Unowned direct order",
                          "via": {"relationshipKey": "purchases", "label": "Purchases", "sourceKey": "productCategory", "provenance": []}
                        }
                      ]],
                      "shortestHops": 1
                    },
                    {
                      "target": {"entityKind": "purchase", "entityId": "PUR-3333", "label": "Owned direct link"},
                      "paths": [[
                        {"entityKind": "productCategory", "entityId": "CAT-2234", "label": "Supplies"},
                        {
                          "entityKind": "purchase",
                          "entityId": "PUR-3333",
                          "label": "Owned direct link",
                          "via": {"relationshipKey": "subcategories", "label": "Subcategories", "sourceKey": "productCategory", "provenance": []}
                        }
                      ]],
                      "shortestHops": 1
                    }
                  ]
                }
              ]
            }
            """.utf8)
        let preview = try JSONDecoder().decode(ConnectedRecordsPreviewOutput.self, from: previewData)
        let filtered = RecordPageLoadStore.filterConnectedPreviewViews(
            views: preview.views,
            allowedRelations: ["purchases"]
        )
        #expect(filtered.count == 1)
        #expect(filtered.first?.view.viewKey == "purchases")
        #expect(filtered.first?.items.map(\.target.entityId) == ["PUR-2222"])
        #expect(filtered.first?.totalCount == 1)
    }

    @Test("Run presentation hides zero-call AI cost, resolves Started by, and explains stuck runs")
    func runDetailRenderersAndStallNotice() throws {
        let zeroRaw: JSONValue = [
            "id": "RUN-ZERO1",
            "purpose": "photo_inventory",
            "status": "running",
            "stalled": true,
            "actorName": "Alex Morgan",
            "ledgerPartyId": "PTY-2222",
            "ledgerPartyName": "Alex Morgan",
            "chargedCost": 0,
            "chargedUnpricedCount": 0,
            "availableCommands": [
                [
                    "id": "pause",
                    "label": "Pause",
                    "description": "Pauses this run.",
                    "tone": "outline",
                    "confirm": false,
                    "revision": "rev-1",
                ],
                [
                    "id": "wake_now",
                    "label": "Wake now",
                    "description": "Wakes waiting work now.",
                    "tone": "outline",
                    "confirm": true,
                    "revision": "rev-1",
                ],
            ],
        ]
        #expect(RunFieldPresentation.hasAiCost(in: zeroRaw) == false)
        #expect(RunFieldPresentation.aiCostLabel(in: zeroRaw) == "$0")
        #expect(RunFieldPresentation.startedByPartyRef(in: zeroRaw)?.id == "PTY-2222")
        #expect(RunFieldPresentation.purchaseRef(in: zeroRaw) == nil)

        let notice = try #require(RunFieldPresentation.stallNotice(in: zeroRaw))
        #expect(notice.title == "Run is stuck")
        #expect(notice.reason.contains("15 minutes"))
        #expect(notice.nextStep?.contains("Pause or Wake now") == true)

        let pricedRaw: JSONValue = [
            "id": "RUN-COST1",
            "chargedCost": 0.0042,
            "chargedUnpricedCount": 0,
            "chargedCostLabel": "$0.0042",
            "purchaseId": "PUR-4444",
            "purchaseName": "Hardware order",
        ]
        #expect(RunFieldPresentation.hasAiCost(in: pricedRaw) == true)
        #expect(RunFieldPresentation.aiCostLabel(in: pricedRaw) == "$0.0042")
        #expect(RunFieldPresentation.purchaseRef(in: pricedRaw)?.id == "PUR-4444")
    }

    @Test("Run poll tick does not refetch the whole record when status is unchanged")
    func runPollDoesNotRefetchWholeRecord() async throws {
        let descriptor = EntityCatalog[.run]
        let state = RunScreenState(runID: "RUN-POLL1")
        state.detail = descriptor.row(from: [
            "id": "RUN-POLL1",
            "purpose": "mail_import",
            "status": "running",
        ])
        var rowRefreshes = 0
        var photoRefreshes = 0

        await state.handlePollTick(
            refreshPhoto: { photoRefreshes += 1 },
            refreshRowOnly: { rowRefreshes += 1 }
        )
        #expect(rowRefreshes == 0)
        #expect(photoRefreshes == 0)
    }

    @Test("Switching runs drops the old run's session, batch store, opening order, and open confirmation")
    func switchingRunsDropsOldSession() throws {
        let descriptor = EntityCatalog[.run]
        let state = RunScreenState(runID: "RUN-OLD2")
        let oldSession = state.session
        let oldBatches = state.reportBatches
        state.detail = descriptor.row(from: [
            "id": "RUN-OLD2",
            "purpose": "photo_inventory",
            "status": "running",
        ])
        state.opening = .live
        state.commandError = "Previous error"
        state.confirmingCommand = RunCommand(
            id: "cancel",
            label: "Stop run",
            description: "Stop the active run",
            tone: .destructive,
            confirm: true,
            revision: "rev-old"
        )

        state.switchRun(to: "RUN-NEW3")

        #expect(state.activeRunID == "RUN-NEW3")
        #expect(state.session !== oldSession)
        #expect(state.reportBatches !== oldBatches)
        #expect(state.batch == nil)
        #expect(state.detail == nil)
        #expect(state.opening == nil)
        #expect(state.commandError == nil)
        #expect(state.confirmingCommand == nil)
        #expect(state.relationSections.isEmpty)
        #expect(state.connectedRecords == nil)
        #expect(state.quality == nil)
    }
}

import CubbyAPI
import CubbyAppCore
import CubbyCooking
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import Foundation
import SwiftUI
import Testing

@testable import CubbyRecords

extension NativeDetailPresentation {
    /// Projects a static test presentation matching server `projectDetailPlacement` for tests that
    /// exercise `RecordPageLoadStore` / `RecordPageTabs` / `RecordPageGaps` through `DetailPagePlanner`.
    static func testProjection(
        for page: RecordPageSpec,
        actions: [String] = [],
        can: (String) -> Bool = { _ in false }
    ) -> NativeDetailPresentation {
        var mainByWeight: [SectionWeight: [Section]] = [:]
        var side: [Section] = []
        var tab: [Section] = []
        for section in page.sections {
            let place: Section.Place =
                section.tab ? .tab : (section.weight == .reference ? .side : .main)
            let isWorkflow: Bool =
                if case .custom(_, let workflow, _) = section.body { workflow } else { false }
            let isAnswerReport: Bool =
                if case .report = section.body, section.weight == .answer { true } else { false }
            var seenEmpty = Set<String>()
            let emptyActions =
                ([section.emptyKeep].compactMap { $0 } + section.emptyOffer)
                .filter { seenEmpty.insert($0).inserted && can($0) }
            let entry = Section(
                id: section.id,
                place: place,
                folded: place != .tab && section.folded,
                keepWhenEmpty: isAnswerReport || isWorkflow || (section.emptyKeep.map(can) ?? false),
                emptyActions: emptyActions
            )
            switch place {
            case .main: mainByWeight[section.weight, default: []].append(entry)
            case .side: side.append(entry)
            case .tab: tab.append(entry)
            case .record: break
            }
        }
        let orderedMain: [Section] = [SectionWeight.answer, .content, .evidence].flatMap {
            mainByWeight[$0] ?? []
        }
        return NativeDetailPresentation(actions: actions.filter(can), sections: orderedMain + side + tab)
    }
}

@Suite("Record page renderer and load states")
@MainActor
struct RecordPageTests {
    @Test("Every entity declares page sections for the shared record page")
    func migratedEntitiesUseRecordPage() {
        for descriptor in EntityCatalog.all {
            #expect(
                !descriptor.presentation.page.sections.isEmpty,
                "Expected \(descriptor.key.rawValue) to declare page sections")
        }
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

    @Test("Durable operations are loadOnOpen, separate from RunReportBatch and with summary fields")
    func runOperationsOwnTheTimelineReport() throws {
        let descriptor = EntityCatalog[.run]
        let page = descriptor.presentation.page
        let owners = page.sections.filter { $0.draws.contains("report:run.import-timeline") }
        #expect(owners.map(\.id) == ["operations"])
        #expect(owners.first?.loadOnOpen?.summary == ["wallTime"])
        let trace = try #require(page.sections.first { $0.id == "trace" })
        #expect(trace.draws == ["view:agent-transcript"])
        #expect(!RunReportBatch.contains(.runImportTimeline))
        #expect(!RunReportBatch.contains(.runChanges))

        // Closed loadOnOpen fold formats its declared summary fields when recorded, nil otherwise.
        let withWall = try #require(
            descriptor.row(from: [
                "id": "RUN-TEST1", "purpose": "mail_import", "status": "completed",
                "wallTime": "14s",
            ]))
        let withoutWall = try #require(
            descriptor.row(from: [
                "id": "RUN-TEST2", "purpose": "mail_import", "status": "completed",
            ]))
        let summary = RecordPageFoldedSummary.factsSummaryIfRecorded(
            descriptor: descriptor, row: withWall, fields: ["wallTime"])
        #expect(summary?.contains("14s") == true)
        #expect(
            RecordPageFoldedSummary.factsSummaryIfRecorded(
                descriptor: descriptor, row: withoutWall, fields: ["wallTime"]) == nil)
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
            can: { _ in true },
            presentation: .testProjection(
                for: descriptor.presentation.page,
                actions: descriptor.presentation.heroActions.map(\.rawValue),
                can: { _ in true }))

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
            can: { _ in false },
            presentation: .testProjection(
                for: descriptor.presentation.page,
                actions: descriptor.presentation.heroActions.map(\.rawValue),
                can: { _ in false }))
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
            can: { _ in true },
            presentation: .testProjection(
                for: descriptor.presentation.page,
                actions: descriptor.presentation.heroActions.map(\.rawValue),
                can: { _ in true }))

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

    @Test("Native Connected remainder supplies server allowedDirectRelations without owned relations")
    func nativeConnectedRemainderExcludesOwnedRelations() throws {
        let categoryRelations = try #require(
            EntityCatalog[.productCategory].nativeConnectedDirectRelations)
        #expect(!categoryRelations.contains("products"))
        #expect(!categoryRelations.contains("subcategories"))
        #expect(!categoryRelations.contains("spendingCategory"))

        let runRelations = try #require(EntityCatalog[.run].nativeConnectedDirectRelations)
        #expect(!runRelations.contains("purchases"))
        #expect(!runRelations.contains("children"))
        #expect(!runRelations.contains("image-jobs"))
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
        #expect(notice.commands.map(\.id) == ["wake_now"])
        #expect(notice.nextStep == "Open Telemetry to inspect the last recorded step.")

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

    @Test("Run Work excludes results, execution IDs, loose stop buttons, empty lines, and unknown ETA noise")
    func runWorkFiltersOutNoiseAndDuplicates() throws {
        let livePayload = Data(
            """
            {
              "blocks": [
                {
                  "kind": "progress",
                  "label": "Reviewing images",
                  "processed": 0,
                  "total": 3,
                  "summary": "0 / 3 images · 0 failed",
                  "detail": "Running · 0% · 3 images left · Active work remaining unknown · collecting progress intervals"
                },
                { "kind": "note", "text": "Working…", "strong": true },
                { "kind": "note", "text": "Updating live" },
                {
                  "kind": "records",
                  "title": "Worker activity",
                  "rows": [{
                    "key": "workflow",
                    "entity": null,
                    "id": null,
                    "title": "Worker handoff completed without errors",
                    "trailing": null,
                    "commands": [{
                      "id": "cancel",
                      "label": "End current work",
                      "prominent": false,
                      "confirm": "Stop this run?",
                      "request": {
                        "kind": "operation",
                        "operation": "run.command",
                        "body": { "command": "cancel", "revision": "v1" }
                      }
                    }]
                  }],
                  "empty": "None"
                },
                {
                  "kind": "records",
                  "rows": [],
                  "empty": "Waiting for the first progress update…"
                }
              ],
              "live": true,
              "status": "running"
            }
            """.utf8)
        let liveReport = ReportPresentation(try JSONDecoder().decode(EntityReportOut.self, from: livePayload))
        let filteredLive = RunWorkPresentation.filterWorkReport(
            slot: .runLiveProgress, report: liveReport, isLive: true, isEnded: false)
        #expect(filteredLive.blocks.count == 1)
        #expect(
            RunWorkPresentation.filterWorkReport(
                slot: .runResults, report: liveReport, isLive: true, isEnded: false
            ).blocks.isEmpty)
        if case .progress(let progress) = filteredLive.blocks.first {
            #expect(progress.label == "Reviewing images")
            #expect(progress.detail == "0% · 3 images left")
        } else {
            Issue.record("Expected single cleaned progress block")
        }

        let finishedZeroPayload = Data(
            """
            {
              "blocks": [
                {
                  "kind": "progress",
                  "label": "Purchase repair",
                  "processed": 0,
                  "total": 0,
                  "summary": "0 / 0 operations · 0 failed",
                  "detail": "Completed · Phase complete"
                },
                { "kind": "note", "text": "Run completed", "strong": true },
                {
                  "kind": "records",
                  "rows": [],
                  "empty": "No retained import reviews."
                }
              ],
              "live": false,
              "status": "completed"
            }
            """.utf8)
        let finishedReport = ReportPresentation(
            try JSONDecoder().decode(EntityReportOut.self, from: finishedZeroPayload))
        let filteredFinished = RunWorkPresentation.filterWorkReport(
            slot: .runLiveProgress, report: finishedReport, isLive: false, isEnded: true)
        #expect(filteredFinished.blocks.isEmpty)
    }

    @Test("Run Work consumes server RunSnapshotPresentation notices, handoffs, slots, and command placement")
    func runWorkConsumesServerPresentation() throws {
        let serverJSON = """
            {
              "isEnded": true,
              "isFailedOrStopped": true,
              "isLive": false,
              "stageLabel": "Failed",
              "failureNotice": {
                "title": "Agent stopped with an error",
                "detail": "Synthetic failure"
              },
              "notices": [
                {
                  "id": "run.failure",
                  "tone": "destructive",
                  "title": "Agent stopped with an error",
                  "message": "Synthetic failure",
                  "footnote": null,
                  "commandIds": [],
                  "webHandoff": null
                },
                {
                  "id": "run.repair",
                  "tone": "warning",
                  "title": "Repair needs your input",
                  "message": "Confirm prompt",
                  "footnote": null,
                  "commandIds": ["resume"],
                  "webHandoff": {"label": "Open browser repair on web", "section": "work"}
                }
              ],
              "handoffs": [
                {"id": "run.evaluations", "label": "Open evaluation progress on web", "section": "work"}
              ],
              "orderedWorkSlots": ["run.open-work", "run.import-stats", "run.results"],
              "emptyWorkOutcome": "3 orders imported · 1 updated",
              "emptyPhotoBatchMessage": "No photos have been uploaded for this batch.",
              "shouldShowPhotoProgress": false,
              "awaitsPhotoReview": true,
              "commandPlacement": {
                "barIds": ["resume"],
                "menuIds": ["cancel"]
              },
              "blocks": [
                {"kind": "note", "text": "Synthetic failure", "tone": "destructive", "strong": true}
              ]
            }
            """
        let presentation = try JSONDecoder().decode(
            RunSnapshotPresentation.self, from: Data(serverJSON.utf8))
        let commands = [
            RunCommand(
                id: "resume", label: "Resume", description: "Resume", tone: .primary,
                confirm: false, revision: "r1"),
            RunCommand(
                id: "cancel", label: "Stop run", description: "Stop", tone: .destructive,
                confirm: true, revision: "r1"),
        ]
        #expect(RunWorkPresentation.isEnded(in: [:], presentation: presentation))
        #expect(RunWorkPresentation.isFailedOrStopped(in: [:], presentation: presentation))
        #expect(
            RunWorkPresentation.shouldShowPhotoProgress(
                in: ["purpose": "photo_inventory"], review: nil, presentation: presentation) == false)
        #expect(
            RunWorkPresentation.emptyPhotoBatchMessage(
                in: [:], photos: .loaded(hasPhotos: false), presentation: presentation)
                == "No photos have been uploaded for this batch.")
        for photos in [RunPhotoReview.pending, .failed, .loaded(hasPhotos: true)] {
            #expect(
                RunWorkPresentation.emptyPhotoBatchMessage(
                    in: [:], photos: photos, presentation: presentation) == nil)
        }
        #expect(
            RunWorkPresentation.orderedWorkSlots(declaredDraws: [], presentation: presentation)
                == [.runOpenWork, .runImportStats])
        #expect(
            RunWorkPresentation.orderedWorkSlots(
                declaredDraws: ["report:run.open-work", "report:run.results"], presentation: nil)
                == [.runOpenWork])
        #expect(
            RunWorkPresentation.emptyWorkOutcome(in: [:], presentation: presentation)
                == "3 orders imported · 1 updated")
        #expect(
            RunWorkPresentation.workHandoffs(runID: "RUN-1", presentation: presentation).map(\.id)
                == ["run.evaluations"])

        let notices = RunWorkPresentation.pageNotices(
            runID: "RUN-1", in: [:], presentation: presentation, commands: commands)
        #expect(notices.count == 2)
        #expect(notices[0].title == "Agent stopped with an error")
        #expect(notices[1].actions.map(\.id) == ["resume"])
        #expect(notices[1].handoff?.label == "Open browser repair on web")

        let partition = RunCommandPlacement.partition(commands, presentation: presentation)
        #expect(partition.bar.map(\.id) == ["resume"])
        #expect(partition.menu.map(\.id) == ["cancel"])
    }

    @Test(
        "Run commands appear in one place from server commandPlacement and append unplaced to More"
    )
    func runCommandPlacementPartitionsWithoutDuplicates() throws {
        let commands: [RunCommand] = [
            RunCommand(
                id: "pause", label: "Pause", description: "Pause", tone: .outline, confirm: false,
                revision: "r1"),
            RunCommand(
                id: "wake_now", label: "Wake now", description: "Wake", tone: .outline,
                confirm: true, revision: "r1"),
            RunCommand(
                id: "retry_dispatch", label: "Retry dispatch", description: "Retry",
                tone: .primary, confirm: true, revision: "r1"),
            RunCommand(
                id: "restart", label: "Restart", description: "Restart", tone: .outline,
                confirm: true, revision: "r1"),
            RunCommand(
                id: "cancel", label: "Stop run", description: "Stop", tone: .destructive,
                confirm: true, revision: "r1"),
        ]
        let presentation = try JSONDecoder().decode(
            RunSnapshotPresentation.self,
            from: Data(
                """
                {
                  "isEnded": false, "isFailedOrStopped": false, "isLive": true,
                  "stageLabel": "Running", "failureNotice": null, "notices": [], "handoffs": [],
                  "orderedWorkSlots": [], "emptyWorkOutcome": null, "emptyPhotoBatchMessage": null,
                  "shouldShowPhotoProgress": false, "awaitsPhotoReview": false,
                  "commandPlacement": {
                    "barIds": ["pause", "wake_now", "retry_dispatch"],
                    "menuIds": ["pause", "restart"]
                  },
                  "blocks": []
                }
                """.utf8))
        let partition = RunCommandPlacement.partition(commands, presentation: presentation)
        #expect(partition.bar.map(\.id) == ["pause", "wake_now", "retry_dispatch"])
        #expect(partition.menu.map(\.id) == ["restart", "cancel"])

        let withoutPresentation = RunCommandPlacement.partition(commands, presentation: nil)
        #expect(withoutPresentation.bar.isEmpty)
        #expect(withoutPresentation.menu.map(\.id) == commands.map(\.id))
    }

    @Test("Active in_progress run does not show a Waiting warning notice")
    func activeWorkingRunSuppressesStallNotice() throws {
        let activeWorking: JSONValue = [
            "id": "RUN-LIVE1",
            "status": "running",
            "purpose": "photo_inventory",
            "stalled": false,
            "fields": [
                "waitingOn": [
                    "result": [
                        "kind": "live",
                        "decision": [
                            "outcome": [
                                "kind": "value",
                                "value": ["reason": "in_progress", "label": "Processing images"],
                            ]
                        ],
                    ]
                ]
            ],
        ]
        #expect(RunFieldPresentation.stallNotice(in: activeWorking) == nil)

        let labelOnly: JSONValue = [
            "status": "running",
            "waitingOn": ["label": "Processing images"],
        ]
        #expect(RunFieldPresentation.stallNotice(in: labelOnly) == nil)

        let fundingWait: JSONValue = [
            "id": "RUN-WAIT1",
            "status": "running",
            "purpose": "photo_inventory",
            "stalled": false,
            "waitingOn": ["reason": "funding", "label": "Working"],
        ]
        let waitNotice = try #require(RunFieldPresentation.stallNotice(in: fundingWait))
        #expect(waitNotice.title == "Waiting")
        #expect(waitNotice.reason == "Working")
    }

    @Test("Relation sections that arrive after the record restart the page load")
    func lateRelationSectionsRestartLoad() throws {
        let client = CubbyClient(
            baseURL: try #require(URL(string: "https://example.invalid")),
            credentials: CredentialProvider(
                host: "example.invalid", store: InMemorySessionTokenStore()))
        let sections = RelationSectionModel.pageSections(
            of: EntityCatalog[.run], recordID: "RUN-LATE1", client: client)
        #expect(!sections.isEmpty)
        let before = RecordPageContent.loadKey(rowID: "RUN-LATE1", relationSections: [])
        let after = RecordPageContent.loadKey(rowID: "RUN-LATE1", relationSections: sections)
        #expect(before != after)
    }

    @Test("Add needs the server's explicit yes; edit is the server's word over what native can edit")
    func createPermissionNeedsAnExplicitYes() throws {
        func allows(_ action: String, _ states: JSONValue?, canEdit: Bool = true) throws -> Bool {
            var raw: [String: JSONValue] = ["id": "CAT-2222", "name": "Synthetic"]
            raw["actions"] = states
            let row = try #require(EntityCatalog[.productCategory].row(from: .object(raw)))
            return RecordPageAdd.allows(action, row: row, canEdit: canEdit)
        }
        let noEdit: JSONValue = [["id": "edit", "enabled": false]]
        let yes: JSONValue = [["id": "create:product", "enabled": true]]
        // Edit permission never stands in for a missing create verdict.
        #expect(try allows("create:product", nil) == false)
        #expect(try allows("create:product", [["id": "edit", "enabled": true]]) == false)
        #expect(try allows("create:product", yes, canEdit: false))
        #expect(try allows("create:product", [["id": "create:product", "enabled": false]]) == false)
        #expect(try allows("create:productCategory", yes) == false)
        #expect(
            try allows("create:no-such-entity", [["id": "create:no-such-entity", "enabled": true]])
                == false)
        #expect(try allows("edit", nil))
        #expect(try allows("edit", nil, canEdit: false) == false)
        #expect(try allows("edit", noEdit) == false)
        #expect(try allows("include-descendants", nil, canEdit: false))
        #expect(try allows("no-such-action", nil) == false)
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

    @Test(
        "Page notices come from page-level data, track command revisions, carry actions, and suppress duplicate header reasons"
    )
    func pageNoticesPlacementActionsAndHeaderDeduplication() throws {
        let descriptor = EntityCatalog[.run]
        func noticePresentation(noticesJSON: String) throws -> RunSnapshotPresentation {
            try JSONDecoder().decode(
                RunSnapshotPresentation.self,
                from: Data(
                    """
                    {
                      "isEnded": false, "isFailedOrStopped": false, "isLive": false,
                      "stageLabel": "Failed", "failureNotice": null,
                      "notices": [\(noticesJSON)],
                      "handoffs": [], "orderedWorkSlots": [], "emptyWorkOutcome": null,
                      "emptyPhotoBatchMessage": null, "shouldShowPhotoProgress": false,
                      "awaitsPhotoReview": false, "commandPlacement": {"barIds": [], "menuIds": []},
                      "blocks": []
                    }
                    """.utf8))
        }

        let failedRaw: JSONValue = [
            "id": "RUN-FAIL1",
            "purpose": "photo_inventory",
            "status": "failed",
            "displayStatus": "failed",
            "failureCode": "agent_failed",
            "dispatchError": "Synthetic failure: processing stopped.",
            "stateReason": "Synthetic failure: processing stopped.",
        ]
        let failedPresentation = try noticePresentation(
            noticesJSON: """
                {
                  "id": "run.failure", "tone": "destructive", "title": "Run failed",
                  "message": "Synthetic failure: processing stopped.", "footnote": null,
                  "commandIds": [], "webHandoff": null
                }
                """)
        let failedNotices = RunWorkPresentation.pageNotices(
            runID: "RUN-FAIL1", in: failedRaw, presentation: failedPresentation)
        #expect(failedNotices.count == 1)
        #expect(failedNotices[0].title == "Run failed")
        #expect(failedNotices[0].message == "Synthetic failure: processing stopped.")
        let failedState = descriptor.recordState(in: failedRaw)
        #expect(
            RecordPageNotice.suppressesHeaderReason(notices: failedNotices, state: failedState)
                == true)

        // Different reason in header stays visible.
        let differentReasonRaw: JSONValue = [
            "id": "RUN-FAIL2",
            "purpose": "photo_inventory",
            "status": "failed",
            "displayStatus": "failed",
            "failureCode": "agent_failed",
            "dispatchError": "Detailed error body",
            "stateReason": "Short summary",
        ]
        let differentPresentation = try noticePresentation(
            noticesJSON: """
                {
                  "id": "run.failure", "tone": "destructive", "title": "Run failed",
                  "message": "Detailed error body", "footnote": null,
                  "commandIds": [], "webHandoff": null
                }
                """)
        let differentNotices = RunWorkPresentation.pageNotices(
            runID: "RUN-FAIL2", in: differentReasonRaw, presentation: differentPresentation)
        #expect(
            RecordPageNotice.suppressesHeaderReason(
                notices: differentNotices,
                state: descriptor.recordState(in: differentReasonRaw)) == false)

        // Stuck run keeps its "Stuck" state label and places recovery commands inside the notice.
        let stuckRaw: JSONValue = [
            "id": "RUN-STUCK1",
            "purpose": "mail_import",
            "status": "running",
            "displayStatus": "running",
            "stalled": true,
            "stateReason": "No progress for 20 minutes.",
            "availableCommands": [
                [
                    "id": "wake_now",
                    "label": "Wake now",
                    "description": "Wakes waiting work.",
                    "tone": "primary",
                    "confirm": false,
                    "revision": "rev-1",
                ],
                [
                    "id": "pause",
                    "label": "Pause",
                    "description": "Pauses this run.",
                    "tone": "outline",
                    "confirm": false,
                    "revision": "rev-1",
                ],
            ],
        ]
        let stuckState = try #require(descriptor.recordState(in: stuckRaw))
        #expect(stuckState.label == "Stuck")
        let stuckPresentation = try noticePresentation(
            noticesJSON: """
                {
                  "id": "run.stall", "tone": "warning", "title": "Run is stuck",
                  "message": "No progress for 20 minutes.", "footnote": null,
                  "commandIds": ["wake_now"], "webHandoff": null
                }
                """)
        var triggeredID: String?
        let stuckNotices = RunWorkPresentation.pageNotices(
            runID: "RUN-STUCK1",
            in: stuckRaw,
            presentation: stuckPresentation,
            commands: RunCommand.decodeList(from: stuckRaw),
            onCommand: { triggeredID = $0.id })
        #expect(stuckNotices.count == 1)
        #expect(stuckNotices[0].title == "Run is stuck")
        #expect(stuckNotices[0].actions.map(\.id) == ["wake_now"])
        stuckNotices[0].actions[0].perform()
        #expect(triggeredID == "wake_now")
        #expect(
            RecordPageNotice.suppressesHeaderReason(notices: stuckNotices, state: stuckState)
                == true)

        // Browser repair notice arrives from server RunSnapshotPresentation.
        let repairRaw: JSONValue = [
            "id": "RUN-REP1",
            "purpose": "purchase_repair",
            "status": "needs_review",
            "displayStatus": "needs_review",
            "stateReason": "Confirm the merchant sign-in prompt.",
        ]
        let repairPresentation = try noticePresentation(
            noticesJSON: """
                {
                  "id": "run.repair", "tone": "warning", "title": "Repair needs your input",
                  "message": "Confirm the merchant sign-in prompt.", "footnote": null,
                  "commandIds": [],
                  "webHandoff": {"label": "Open browser repair on web", "section": "work"}
                }
                """)
        let repairNotices = RunWorkPresentation.pageNotices(
            runID: "RUN-REP1", in: repairRaw, presentation: repairPresentation)
        #expect(repairNotices.count == 1)
        #expect(repairNotices[0].title == "Repair needs your input")
        #expect(repairNotices[0].handoff?.label == "Open browser repair on web")
        #expect(
            RecordPageNotice.suppressesHeaderReason(
                notices: repairNotices,
                state: descriptor.recordState(in: repairRaw)) == true)
    }

    @Test("Zero figures drop context lines made only of zeros")
    func zeroFiguresDropZeroOnlyContext() {
        #expect(
            RecordPageFigureFormatting.visibleContext(value: "0", context: "Created 0 · Edited 0")
                == nil)
        #expect(
            RecordPageFigureFormatting.visibleContext(value: "0", context: "Created 0 · Edited 2")
                == "Created 0 · Edited 2")
        #expect(
            RecordPageFigureFormatting.visibleContext(value: "4", context: "Created 0 · Edited 0")
                == "Created 0 · Edited 0")
        #expect(
            RecordPageFigureFormatting.visibleContext(value: "0", context: "including subcategories")
                == "including subcategories")
    }

    @Test("Quality vocabulary uses Problem while Run keeps Stuck")
    func qualityUsesProblemWhileRunKeepsStuck() {
        #expect(FieldEnvelopePresentation.dataQualityLabel("defect") == "Problem")
        #expect(FieldEnvelopePresentation.stageLabel("stuck") == "Stuck")
    }

    @Test("Gaps hides checks whose owning section is open and keeps folded or off-tab checks")
    func gapsSkipsChecksDrawnInView() throws {
        let descriptor = EntityCatalog[.run]
        let row = try #require(
            descriptor.row(from: [
                "id": "RUN-GAP1",
                "purpose": "photo_inventory",
                "status": "failed",
                "actorName": "Alex Morgan",
            ]))
        let store = RecordPageLoadStore(descriptor: descriptor, recordID: row.id)
        let plan = DetailPagePlanner.plan(
            page: descriptor.presentation.page,
            actions: [],
            loadOf: { output in
                store.loadOf(
                    output,
                    row: row,
                    relationSections: [],
                    connectedRecords: nil,
                    quality: nil,
                    reportBatch: nil,
                    opening: .finished)
            },
            can: { _ in false },
            opening: .finished,
            presentation: .testProjection(for: descriptor.presentation.page))

        // Pick checks owned by an open section (`about` or `work`) and by folded `trace`.
        let traceCheckID = try #require(
            descriptor.presentation.page.quality.first { $0.value.section == "trace" }?.key)
        let aboutCheckID = try #require(
            descriptor.presentation.page.quality.first { $0.value.section == "about" }?.key)
        let checks = [
            DetailQualityModel.Check(
                id: aboutCheckID, label: "Actor", detail: "Missing actor"),
            DetailQualityModel.Check(
                id: traceCheckID, label: "Trace", detail: "Missing trace"),
        ]

        // While `trace` is folded on Overview, only `trace` remains in Gaps; `about` is already open.
        let whileFolded = RecordPageGaps.unshownChecks(
            failing: checks,
            page: descriptor.presentation.page,
            plan: plan,
            activeTab: RecordPageTabs.overview,
            expandedFolds: [])
        #expect(whileFolded.map(\.id) == [traceCheckID])

        // Once `trace` is unfolded, neither check is repeated in Gaps.
        let whileUnfolded = RecordPageGaps.unshownChecks(
            failing: checks,
            page: descriptor.presentation.page,
            plan: plan,
            activeTab: RecordPageTabs.overview,
            expandedFolds: ["trace"])
        #expect(whileUnfolded.isEmpty)
    }

    @Test("Failed photo run plans and shows the Agent trace section while live photo runs hide it")
    func failedPhotoRunShowsAgentTrace() throws {
        let descriptor = EntityCatalog[.run]
        let failedPhotoRow = try #require(
            descriptor.row(from: [
                "id": "RUN-PHFAIL1",
                "purpose": "photo_inventory",
                "status": "failed",
                "failureCode": "agent_failed",
                "dispatchError": "Synthetic failure",
            ]))
        let livePhotoRow = try #require(
            descriptor.row(from: [
                "id": "RUN-PHLIVE1",
                "purpose": "photo_inventory",
                "status": "running",
            ]))

        let failedStore = RecordPageLoadStore(descriptor: descriptor, recordID: failedPhotoRow.id)
        #expect(
            failedStore.loadOf(
                "view:agent-transcript",
                row: failedPhotoRow,
                relationSections: [],
                connectedRecords: nil,
                quality: nil,
                reportBatch: nil,
                opening: .finished) == .ready())
        let failedPlan = DetailPagePlanner.plan(
            page: descriptor.presentation.page,
            actions: [],
            loadOf: { output in
                failedStore.loadOf(
                    output,
                    row: failedPhotoRow,
                    relationSections: [],
                    connectedRecords: nil,
                    quality: nil,
                    reportBatch: nil,
                    opening: .finished)
            },
            can: { _ in false },
            opening: .finished,
            presentation: .testProjection(for: descriptor.presentation.page))
        let traceSection = try #require(failedPlan.main.first { $0.id == "trace" })
        #expect(traceSection.title == "Agent trace")

        let liveStore = RecordPageLoadStore(descriptor: descriptor, recordID: livePhotoRow.id)
        #expect(
            liveStore.loadOf(
                "view:agent-transcript",
                row: livePhotoRow,
                relationSections: [],
                connectedRecords: nil,
                quality: nil,
                reportBatch: nil,
                opening: .live) == .empty)
        #expect(
            liveStore.loadOf(
                "view:agent-transcript",
                row: livePhotoRow,
                relationSections: [],
                connectedRecords: nil,
                quality: nil,
                reportBatch: nil,
                opening: .finished) == .empty)
    }

    @Test("Product food custom views hide for non-food products while generic custom views mount ready")
    func customViewOutputsResolveWithoutPendingForever() throws {
        let productDescriptor = EntityCatalog[.product]
        let hardwareRow = try #require(
            productDescriptor.row(from: [
                "id": "PRD-HW01",
                "name": "Synthetic Wrench",
                "categoryFeature": "tools",
            ]))
        let foodRow = try #require(
            productDescriptor.row(from: [
                "id": "PRD-FD01",
                "name": "Synthetic Flour",
                "categoryFeature": "food",
            ]))
        let hwStore = RecordPageLoadStore(descriptor: productDescriptor, recordID: hardwareRow.id)
        #expect(
            hwStore.loadOf(
                "view:nutrition",
                row: hardwareRow,
                relationSections: [],
                connectedRecords: nil,
                quality: nil,
                reportBatch: nil) == .empty)
        #expect(
            hwStore.loadOf(
                "view:unit-mappings",
                row: hardwareRow,
                relationSections: [],
                connectedRecords: nil,
                quality: nil,
                reportBatch: nil) == .empty)
        #expect(
            hwStore.loadOf(
                "view:ownership",
                row: hardwareRow,
                relationSections: [],
                connectedRecords: nil,
                quality: nil,
                reportBatch: nil) == .ready())

        let foodStore = RecordPageLoadStore(descriptor: productDescriptor, recordID: foodRow.id)
        #expect(
            foodStore.loadOf(
                "view:nutrition",
                row: foodRow,
                relationSections: [],
                connectedRecords: nil,
                quality: nil,
                reportBatch: nil) == .ready())
        #expect(
            foodStore.loadOf(
                "view:unit-mappings",
                row: foodRow,
                relationSections: [],
                connectedRecords: nil,
                quality: nil,
                reportBatch: nil) == .ready())
    }

    @Test("Custom, report, and relation sections with create seeds resolve to prefilled drafts")
    func customAddSeedsResolveDrafts() throws {
        let client = CubbyClient(
            baseURL: try #require(URL(string: "https://example.invalid")),
            credentials: CredentialProvider(
                host: "example.invalid", store: InMemorySessionTokenStore()))
        let placeDescriptor = EntityCatalog[.place]
        let placeRelations = RelationSectionModel.pageSections(
            of: placeDescriptor, recordID: "PLC-1001", client: client)
        let placeOutings = try #require(
            placeDescriptor.presentation.page.sections.first { $0.id == "place-outings" })
        let placeDraft = RecordPageAdd.resolve(
            actions: ["create:outing"],
            section: placeOutings,
            recordID: "PLC-1001",
            relationSections: placeRelations)
        if case .create(let create) = placeDraft {
            #expect(create.sectionID == "place-outings")
            #expect(create.target == .outing)
            #expect(create.prefill["placeId"] == .string("PLC-1001"))
        } else {
            Issue.record("Expected prefilled outing draft from place.place-outings")
        }

        let productPage = EntityCatalog[.product].presentation.page
        let prices = try #require(productPage.sections.first { $0.id == "prices" })
        let priceDraft = RecordPageAdd.resolve(
            actions: ["create:price"],
            section: prices,
            recordID: "PRD-1001",
            relationSections: [])
        #expect(
            priceDraft
                == .create(
                    RecordPageCreate(
                        sectionID: "prices",
                        target: .price,
                        prefill: ["productId": .string("PRD-1001")],
                        createFields: nil)))

        let ingredientPage = EntityCatalog[.ingredient].presentation.page
        let usages = try #require(ingredientPage.sections.first { $0.id == "recipe-usages" })
        let recipeDraft = RecordPageAdd.resolve(
            actions: ["create:recipe"],
            section: usages,
            recordID: "ING-1001",
            relationSections: [])
        #expect(
            recipeDraft
                == .create(
                    RecordPageCreate(
                        sectionID: "recipe-usages",
                        target: .recipe,
                        prefill: [:],
                        createFields: nil)))
    }

    private actor StubReportService: ReportServing {
        let report: EntityReportOut
        let staticBatch: Bool
        private(set) var receivedSettings: [ReportSetting?] = []

        init(report: EntityReportOut? = nil, staticBatch: Bool = false) throws {
            if let report {
                self.report = report
            } else {
                self.report = try JSONDecoder().decode(
                    EntityReportOut.self, from: Data(#"{"blocks":[],"live":false}"#.utf8))
            }
            self.staticBatch = staticBatch
        }

        func report(
            slot: ReportSlot, id: String, cursor: String?
        ) async throws -> EntityReportOut {
            try await report(slot: slot, id: id, cursor: cursor, setting: nil)
        }

        func report(
            slot: ReportSlot, id: String, cursor: String?, setting: ReportSetting?
        ) async throws -> EntityReportOut {
            receivedSettings.append(setting)
            return report
        }

        func reports(
            slots: [ReportSlot], id: String
        ) async throws -> [(ReportSlot, EntityReportOut)] {
            try await reports(slots: slots, id: id, setting: nil)
        }

        func reports(
            slots: [ReportSlot], id: String, setting: ReportSetting?
        ) async throws -> [(ReportSlot, EntityReportOut)] {
            receivedSettings.append(setting)
            if staticBatch {
                return [(.purchaseReconciliation, report)]
            }
            return slots.map { ($0, report) }
        }

        func commitPrepared(_ input: RunCommitPreparedInput) async throws {}
    }

    @Test("ReportBatchModel forwards ReportSetting scale and decisions on setSetting")
    func reportBatchForwardsSetting() async throws {
        let service = try StubReportService()
        let batch = ReportBatchModel(
            id: "RCP-1001",
            slots: [.recipeAvailability, .recipeCostingCoverage],
            service: service)
        await batch.refresh()
        await batch.setSetting(
            ReportSetting(
                scale: 2.0,
                decisions: ["SUB-1": RecipeDecisionsInputValue(subRecipeMode: .onHand)]))
        let received = await service.receivedSettings
        #expect(received.count == 2)
        #expect(received[0] == nil)
        #expect(received[1]?.scale == 2.0)
        #expect(received[1]?.decisions?["SUB-1"]?.subRecipeMode == .onHand)
    }

    @Test("Group 1 entities plan declared native slots, web handoffs, and gated Add actions")
    func groupOnePlanningAndHandoffs() throws {
        // Project schedule and analytics classify as web handoffs even though they draw reports.
        #expect(NativePresentationCoverage.detailSlot("project.schedule").handoff != nil)
        #expect(NativePresentationCoverage.detailSlot("project.analytics").handoff != nil)
        #expect(NativePresentationCoverage.detailSlot("device.installs").handoff == nil)
        #expect(NativePresentationCoverage.detailSlot("device.notifications").handoff != nil)
        #expect(NativePresentationCoverage.detailSlot("deviceInstall.notifications").handoff != nil)
        #expect(NativePresentationCoverage.detailSlot("email.diagnostics").handoff != nil)
        #expect(NativePresentationCoverage.detailSlot("artist.artist-activity").handoff != nil)
        #expect(NativePresentationCoverage.detailSlot("outing.outing-sets-attendance").handoff != nil)

        // Task with blockers plans the dependencies section; Task without blockers hides it.
        let taskDescriptor = EntityCatalog[.task]
        let blockedTask = try #require(
            taskDescriptor.row(from: [
                "id": "TSK-1001",
                "name": "Synthetic blocked task",
                "status": "not_started",
                "blockedByIds": ["TSK-1002"],
            ]))
        let blockedStore = RecordPageLoadStore(descriptor: taskDescriptor, recordID: blockedTask.id)
        let blockedCan: (String) -> Bool = { RecordPageAdd.allows($0, row: blockedTask, canEdit: true) }
        let blockedPlan = DetailPagePlanner.plan(
            page: taskDescriptor.presentation.page,
            actions: taskDescriptor.presentation.heroActions.map(\.rawValue),
            loadOf: {
                blockedStore.loadOf(
                    $0, row: blockedTask, relationSections: [], connectedRecords: nil,
                    quality: nil, reportBatch: nil)
            },
            can: blockedCan,
            presentation: .testProjection(
                for: taskDescriptor.presentation.page,
                actions: taskDescriptor.presentation.heroActions.map(\.rawValue),
                can: blockedCan))
        #expect(blockedPlan.side.contains { $0.id == "dependencies" })

        // Place keeps place-outings with create:outing ONLY when server grants the verdict.
        let placeDescriptor = EntityCatalog[.place]
        let placeWithAdd = try #require(
            placeDescriptor.row(from: [
                "id": "PLC-1001",
                "name": "Synthetic Venue",
                "actions": [["id": "create:outing", "enabled": true]],
            ]))
        let placeStore = RecordPageLoadStore(descriptor: placeDescriptor, recordID: placeWithAdd.id)
        let placeCan: (String) -> Bool = { RecordPageAdd.allows($0, row: placeWithAdd, canEdit: true) }
        let placePlan = DetailPagePlanner.plan(
            page: placeDescriptor.presentation.page,
            actions: placeDescriptor.presentation.heroActions.map(\.rawValue),
            loadOf: {
                placeStore.loadOf(
                    $0, row: placeWithAdd, relationSections: [], connectedRecords: nil,
                    quality: nil, reportBatch: nil)
            },
            can: placeCan,
            presentation: .testProjection(
                for: placeDescriptor.presentation.page,
                actions: placeDescriptor.presentation.heroActions.map(\.rawValue),
                can: placeCan))
        let placeOutings = try #require(placePlan.main.first { $0.id == "place-outings" })
        #expect(placeOutings.emptyActions.contains("create:outing"))
    }

    @Test("Group 2 home and garden pages plan empty-keep relations, array seeds, and inventory actions")
    func groupTwoHomeAndGardenPlanning() throws {
        let client = CubbyClient(
            baseURL: try #require(URL(string: "https://example.invalid")),
            credentials: CredentialProvider(
                host: "example.invalid", store: InMemorySessionTokenStore()))

        // Empty Location keeps inventory and children when server grants create verdicts, hides
        // them when absent.
        let locDescriptor = EntityCatalog[.location]
        let emptyLoc = try #require(
            locDescriptor.row(from: [
                "id": "LOC-1001",
                "name": "Synthetic Shelf",
                "actions": [
                    ["id": "create:inventory", "enabled": true],
                    ["id": "create:location", "enabled": true],
                ],
            ]))
        let locStore = RecordPageLoadStore(descriptor: locDescriptor, recordID: emptyLoc.id)
        locStore.setCustomLoad("relation:inventory", .empty)
        locStore.setCustomLoad("relation:children", .empty)
        let locCan: (String) -> Bool = { RecordPageAdd.allows($0, row: emptyLoc, canEdit: true) }
        let locPlan = DetailPagePlanner.plan(
            page: locDescriptor.presentation.page,
            actions: locDescriptor.presentation.heroActions.map(\.rawValue),
            loadOf: {
                locStore.loadOf(
                    $0, row: emptyLoc, relationSections: [], connectedRecords: nil,
                    quality: nil, reportBatch: nil)
            },
            can: locCan,
            presentation: .testProjection(
                for: locDescriptor.presentation.page,
                actions: locDescriptor.presentation.heroActions.map(\.rawValue),
                can: locCan))
        let locMainIDs = locPlan.main.map(\.id)
        #expect(locMainIDs.contains("inventory"))
        #expect(locMainIDs.contains("children"))

        // Planting garden-history seeds plantingIds as an array.
        let plantingDescriptor = EntityCatalog[.planting]
        let plantingRelations = RelationSectionModel.pageSections(
            of: plantingDescriptor, recordID: "PLT-2001", client: client)
        let gardenHistory = try #require(
            plantingDescriptor.presentation.page.sections.first { $0.id == "garden-history" })
        let draft = RecordPageAdd.resolve(
            actions: ["create:gardenEntry"],
            section: gardenHistory,
            recordID: "PLT-2001",
            relationSections: plantingRelations)
        if case .create(let create) = draft {
            #expect(create.target == .gardenEntry)
            #expect(create.prefill["plantingIds"] == .array([.string("PLT-2001")]))
        } else {
            Issue.record("Expected prefilled gardenEntry draft from planting.garden-history")
        }

        // Inventory retains Move and Adjust hero actions alongside declared photos section.
        let invDescriptor = EntityCatalog[.inventory]
        #expect(invDescriptor.presentation.heroActions.contains(.moveTo))
        #expect(invDescriptor.presentation.heroActions.contains(.adjustAmount))
        #expect(invDescriptor.presentation.page.sections.contains { $0.id == "photos" })
    }

    @Test("Group 3 kitchen and catalog: recipe setting, meal shopping, product owners, USDA fields")
    func groupThreeKitchenAndCatalogRules() throws {
        // RecipeWorkflowSetting builds scale and sub-recipe on_hand decisions.
        let recipeRaw: JSONValue = [
            "id": "RCP-1001",
            "name": "Synthetic Tart",
            "sections": [
                [
                    "name": "Main",
                    "ingredients": [
                        [
                            "id": "line-dough",
                            "type": "recipe",
                            "recipe": ["id": "RCP-1002", "name": "Pastry dough"],
                            "amounts": [["value": 300, "unit": "g"]],
                        ],
                        [
                            "id": "line-apples",
                            "type": "ingredient",
                            "ingredient": ["id": "ING-1001", "name": "Apples"],
                            "amounts": [["value": 500, "unit": "g"]],
                        ],
                    ],
                ]
            ],
        ]
        let recipePlan = try #require(RecipeCookPlan(recipe: recipeRaw))
        let recipeSummary = RecipeSummaryModel(plan: recipePlan, raw: recipeRaw)
        #expect(RecipeWorkflowSetting.make(factor: 1.0, alreadyMade: [], model: recipeSummary) == nil)
        let scaled = try #require(
            RecipeWorkflowSetting.make(factor: 2.0, alreadyMade: [], model: recipeSummary))
        #expect(scaled.scale == 2.0)
        #expect(scaled.decisions == nil)
        let withDecision = try #require(
            RecipeWorkflowSetting.make(factor: 2.0, alreadyMade: [0], model: recipeSummary))
        #expect(withDecision.scale == 2.0)
        #expect(withDecision.decisions?["line-dough"]?.subRecipeMode == .onHand)

        // MealCompositionPolicy limits Stock strictly to cooked meals with recipes.
        let cookedWithRecipe: JSONValue = [
            "id": "ML-1001",
            "date": "2026-12-30",
            "mealKind": "cooked",
            "recipes": [["id": "mr-1", "recipeId": "RCP-1001", "scale": 1]],
        ]
        let leftoversWithRecipe: JSONValue = [
            "id": "ML-1002",
            "date": "2026-12-30",
            "mealKind": "leftovers",
            "recipes": [["id": "mr-2", "recipeId": "RCP-1001", "scale": 1]],
        ]
        let takeoutWithRecipe: JSONValue = [
            "id": "ML-1003",
            "date": "2026-12-30",
            "mealKind": "takeout",
            "recipes": [["id": "mr-3", "recipeId": "RCP-1001", "scale": 1]],
        ]
        let cookedEmpty: JSONValue = [
            "id": "ML-1004",
            "date": "2026-12-30",
            "mealKind": "cooked",
            "recipes": [],
        ]
        #expect(MealCompositionPolicy.showsStock(in: cookedWithRecipe) == true)
        #expect(MealCompositionPolicy.showsStock(in: leftoversWithRecipe) == false)
        #expect(MealCompositionPolicy.showsStock(in: takeoutWithRecipe) == false)
        #expect(MealCompositionPolicy.showsStock(in: cookedEmpty) == false)
        #expect(
            MealCompositionPolicy.defaultMode(
                in: cookedWithRecipe, hasOwnPhotos: false, today: "2026-12-28") == .stock)
        #expect(
            MealCompositionPolicy.defaultMode(
                in: cookedWithRecipe, hasOwnPhotos: true, today: "2026-12-28") == .dishes)

        // Product keeps Identity visible so Set owner is always reachable.
        let productDescriptor = EntityCatalog[.product]
        let bareProduct = try #require(
            productDescriptor.row(from: ["id": "PRD-1001", "name": "Synthetic Item"]))
        let productStore = RecordPageLoadStore(descriptor: productDescriptor, recordID: bareProduct.id)
        #expect(
            productStore.loadOf(
                "field:owners", row: bareProduct, relationSections: [], connectedRecords: nil,
                quality: nil, reportBatch: nil) == .ready())

        // USDA Food JSON sections plan ready when non-empty and hide when null/empty.
        let usdaDescriptor = EntityCatalog[.usdaFood]
        let usdaRow = try #require(
            usdaDescriptor.row(from: [
                "id": "171413",
                "fdc_id": 171413,
                "description": "Synthetic Flour",
                "nutritionInfo": ["nutrientSummary": [["name": "Energy", "amount": 364, "unit": "kcal"]]],
                "portionInfoRaw": [],
                "brandedFoodInfo": .null,
            ]))
        let usdaStore = RecordPageLoadStore(descriptor: usdaDescriptor, recordID: usdaRow.id)
        #expect(
            usdaStore.loadOf(
                "field:nutritionInfo", row: usdaRow, relationSections: [], connectedRecords: nil,
                quality: nil, reportBatch: nil) == .ready())
        #expect(
            usdaStore.loadOf(
                "field:portionInfoRaw", row: usdaRow, relationSections: [], connectedRecords: nil,
                quality: nil, reportBatch: nil) == .empty)
        #expect(
            usdaStore.loadOf(
                "field:brandedFoodInfo", row: usdaRow, relationSections: [], connectedRecords: nil,
                quality: nil, reportBatch: nil) == .empty)
    }

    @Test("Money pages lift warning notes, summarize folded facts, and expose Mail coverage")
    func moneyPagesNoticesFoldedSummaryAndMailCoverage() throws {
        // Strong warning note in purchase financial settlement / reconciliation lifts to a page
        // notice and is stripped from the section body; softer or info notes remain in place.
        let reportData = Data(
            """
            {
              "blocks": [
                { "kind": "note", "text": "Payment total differs from order total by $12.00.", "tone": "warning", "strong": true },
                { "kind": "note", "text": "Card charge posted on 2026-12-10.", "tone": "muted", "strong": false },
                { "kind": "note", "text": "Review recommended.", "tone": "warning", "strong": false }
              ],
              "live": false
            }
            """.utf8)
        let presentation = ReportPresentation(
            try JSONDecoder().decode(EntityReportOut.self, from: reportData))
        let raised = RecordPageNotice.raisedReportWarnings(
            slot: .purchaseFinancialSettlement, in: presentation)
        #expect(raised.notices.count == 1)
        #expect(raised.notices[0].tone == .warning)
        #expect(raised.notices[0].title == "Payment total differs from order total by $12.00.")
        #expect(raised.filtered.blocks.count == 2)

        // Folded facts sections summarize their first three recorded facts matching folded-summary.tsx.
        let vendorDescriptor = EntityCatalog[.vendor]
        let vendorRow = try #require(
            vendorDescriptor.row(from: [
                "id": "VND-1001",
                "name": "Synthetic Hardware",
                "expenseCount": 14,
                "principalLineCount": 12,
                "unknownCategoryLineCount": 2,
                "missingItemizationCount": 1,
            ]))
        let summary = RecordPageFoldedSummary.factsSummary(
            descriptor: vendorDescriptor,
            row: vendorRow,
            fields: [
                "expenseCount", "principalLineCount", "unknownCategoryLineCount",
                "missingItemizationCount",
            ])
        #expect(summary.components(separatedBy: " · ").count == 3)
        #expect(summary.contains("14"))
        #expect(summary.contains("12"))
        #expect(summary.contains("2"))

        let emptyVendor = try #require(
            vendorDescriptor.row(from: ["id": "VND-1002", "name": "Synthetic Empty"]))
        #expect(
            RecordPageFoldedSummary.factsSummary(
                descriptor: vendorDescriptor,
                row: emptyVendor,
                fields: ["orderEvidence", "browserDomains"]) == "Nothing recorded")

        // Vendor and VendorAccount expose the Mail coverage web handoff target.
        #expect(
            VendorMailCoverageHandoff.target(for: .vendor, rowID: "VND-1001")
                == .route(path: "/system/background", query: ["view": "mail", "vendor": "VND-1001"]))
        #expect(
            VendorMailCoverageHandoff.target(for: .vendorAccount, rowID: "VAC-1001")
                == .route(path: "/system/background", query: ["view": "mail", "account": "VAC-1001"]))
        #expect(VendorMailCoverageHandoff.target(for: .purchase, rowID: "PUR-1001") == nil)

        // Money custom sections match native-coverage classifications; collapsed report sections
        // (purchase.reconciliation, purchase.project-allocation, product.prices,
        // product.recipe-appearances) render as generic reports.
        #expect(NativePresentationCoverage.detailSlot("purchase.receiving").handoff == nil)
        #expect(NativePresentationCoverage.detailSlot("purchase.financial-settlement").handoff == nil)
        #expect(NativePresentationCoverage.detailSlot("shipment.tracking").handoff == nil)
        #expect(RecordPageNotice.raisesWarnings(for: .purchaseReconciliation))
        #expect(NativePresentationCoverage.detailSlot("expense.settlement").handoff != nil)
        #expect(NativePresentationCoverage.detailSlot("financialTransaction.booking").handoff != nil)
        #expect(NativePresentationCoverage.detailSlot("vendor.spending-classification").handoff != nil)
        #expect(NativePresentationCoverage.detailSlot("shopOrder.payload").handoff != nil)

        // Collapsed `product.prices` report section still resolves `create:price` with productId seed.
        let pricesSection = try #require(
            EntityCatalog[.product].presentation.page.sections.first { $0.id == "prices" })
        #expect(
            RecordPageAdd.resolve(
                actions: ["create:price"], section: pricesSection, recordID: "PRD-1001",
                relationSections: [])
                == .create(
                    RecordPageCreate(
                        sectionID: "prices", target: .price, prefill: ["productId": "PRD-1001"],
                        createFields: nil)))
    }

    @Test("Reference fields with readPath and detailLabelPath resolve to clickable record pills")
    func referenceFieldWithReadPathResolves() throws {
        let ingredient = EntityCatalog[.ingredient]
        let field = try #require(ingredient.field("nutritionSourceProductId"))
        let raw: JSONValue = [
            "id": "ING-1001",
            "name": "Sample grain",
            "nutritionProduct": [
                "productId": "PRD-1001",
                "name": "Sample bagged grain, 500 g",
            ],
        ]
        let ref = EntityFieldValue.reference(in: raw, field: field)
        #expect(ref?.entity == .product)
        #expect(ref?.id == "PRD-1001")
        #expect(ref?.name == "Sample bagged grain, 500 g")
    }

    @Test("Page-level notices publish Purchase warnings and Run notices regardless of active tab")
    func pageLevelNoticesFromPurchaseBatchAndRunRow() async throws {
        let purchaseRow = EntityRow(
            id: "PUR-9001", title: "Order", subtitle: nil, imageURL: nil, raw: ["id": "PUR-9001"])
        let warningReportJSON = """
            {
              "slot": "purchase.reconciliation",
              "blocks": [
                { "kind": "note", "text": "Expenses are $12 short of stated total.", "tone": "warning", "strong": true }
              ]
            }
            """
        let warningOut = try JSONDecoder().decode(
            EntityReportOut.self, from: Data(warningReportJSON.utf8))
        let batch = ReportBatchModel(
            id: "PUR-9001",
            slots: [.purchaseReconciliation, .purchaseFinancialSettlement],
            service: try StubReportService(report: warningOut, staticBatch: true)
        )
        await batch.refresh()
        let purchaseNotices = RecordPageNotice.pageLevelNotices(
            descriptor: EntityCatalog[.purchase],
            row: purchaseRow,
            reportBatch: batch)
        #expect(purchaseNotices.count == 1)
        #expect(purchaseNotices.first?.title == "Expenses are $12 short of stated total.")

        let stuckRow = EntityRow(
            id: "RUN-STUCK9",
            title: "Run",
            subtitle: nil,
            imageURL: nil,
            raw: [
                "id": "RUN-STUCK9",
                "purpose": "photo_inventory",
                "status": "running",
                "stalled": true,
                "stallReason": "Worker missed heartbeat",
                "availableCommands": [
                    [
                        "id": "resume", "label": "Resume", "description": "Resume run",
                        "tone": "primary", "confirm": false, "revision": "rev-1",
                    ]
                ],
            ])
        let rev1 = RunCommand(
            id: "resume", label: "Resume", description: "Resume run",
            tone: .primary, confirm: false, revision: "rev-1")
        let rev2 = RunCommand(
            id: "resume", label: "Resume", description: "Resume run",
            tone: .primary, confirm: false, revision: "rev-2")
        let stuckPresentation = try JSONDecoder().decode(
            RunSnapshotPresentation.self,
            from: Data(
                """
                {
                  "isEnded": false, "isFailedOrStopped": false, "isLive": true,
                  "stageLabel": "Stalled", "failureNotice": null,
                  "notices": [{
                    "id": "run.stall", "tone": "warning", "title": "Run is stuck",
                    "message": "Worker missed heartbeat", "footnote": null,
                    "commandIds": ["resume"], "webHandoff": null
                  }],
                  "handoffs": [], "orderedWorkSlots": [], "emptyWorkOutcome": null,
                  "emptyPhotoBatchMessage": null, "shouldShowPhotoProgress": false,
                  "awaitsPhotoReview": false, "commandPlacement": {"barIds": [], "menuIds": []},
                  "blocks": []
                }
                """.utf8))
        let notices1 = RecordPageNotice.pageLevelNotices(
            descriptor: EntityCatalog[.run], row: stuckRow, reportBatch: nil,
            runPresentation: stuckPresentation, runCommands: [rev1])
        let notices2 = RecordPageNotice.pageLevelNotices(
            descriptor: EntityCatalog[.run], row: stuckRow, reportBatch: nil,
            runPresentation: stuckPresentation, runCommands: [rev2])
        #expect(notices1.count == 1)
        #expect(notices1.first?.actions.first?.revision == "rev-1")
        #expect(notices2.first?.actions.first?.revision == "rev-2")
        // Changing only command revision must change action equality.
        #expect(notices1 != notices2)
    }

    @Test("Run opening stays unset after a failed load and settles once status arrives")
    func runOpeningWaitsForKnownStatus() async {
        let state = RunScreenState(runID: "RUN-LIVE1")
        // Simulate failed initial detail read: no row, no status.
        state.recordOpeningIfKnown()
        #expect(state.opening == nil)

        // Retry succeeds with a running status -> opening locks to .live.
        let runningRow = EntityRow(
            id: "RUN-LIVE1", title: "Live run", subtitle: nil, imageURL: nil,
            raw: ["id": "RUN-LIVE1", "status": "running", "purpose": "photo_inventory"])
        state.receive(runningRow, sentAt: .now)
        #expect(state.opening == .live)

        // Subsequent completion does not flip opening order mid-visit.
        let finishedRow = EntityRow(
            id: "RUN-LIVE1", title: "Live run", subtitle: nil, imageURL: nil,
            raw: ["id": "RUN-LIVE1", "status": "completed", "purpose": "photo_inventory"])
        state.receive(finishedRow, sentAt: .now)
        #expect(state.opening == .live)
    }

    @Test(
        "Run Work keeps Execution error rows, unsupported blocks, purpose handoffs, and evidence/trace hash"
    )
    func runWorkErrorsHandoffsAndEvidenceFragment() throws {
        let reportJSON = """
            {
              "slot": "run.live-progress",
              "blocks": [
                {
                  "kind": "records",
                  "title": "Worker activity",
                  "empty": "None",
                  "rows": [
                    {
                      "key": "workflow",
                      "entity": null,
                      "id": null,
                      "title": "Worker handoff",
                      "trailing": null,
                      "lines": [{ "text": "Provider returned HTTP 502", "tone": "destructive" }],
                      "commands": [{
                        "id": "retry",
                        "label": "Start another attempt",
                        "prominent": true,
                        "confirm": null,
                        "request": {
                          "kind": "operation",
                          "operation": "run.command",
                          "body": { "command": "retry", "revision": "v1" }
                        }
                      }]
                    }
                  ]
                },
                {
                  "kind": "records",
                  "title": "Records changed",
                  "presentation": "timeline",
                  "empty": "",
                  "rows": [
                    {
                      "entity": null,
                      "id": null,
                      "title": "Result from dry run: saved",
                      "trailing": null,
                      "lines": [{ "text": "Saved a synthetic result" }],
                      "commands": [{
                        "id": "cancel",
                        "label": "Dismiss result review",
                        "prominent": false,
                        "confirm": null,
                        "request": {
                          "kind": "operation",
                          "operation": "fixture.review",
                          "body": {}
                        }
                      }]
                    },
                    {
                      "key": "workflow",
                      "entity": null,
                      "id": null,
                      "title": "Published result",
                      "trailing": null
                    }
                  ]
                },
                {
                  "kind": "records",
                  "title": "Workflow",
                  "empty": "",
                  "rows": [{
                    "key": "workflow",
                    "entity": null,
                    "id": null,
                    "title": "Attempt 2",
                    "trailing": null,
                    "lines": [{ "text": "Workflow instance cancelled: Provider returned HTTP 503" }]
                  }]
                },
                { "kind": "future_block" }
              ]
            }
            """
        let decoded = try JSONDecoder().decode(EntityReportOut.self, from: Data(reportJSON.utf8))
        let presentation = ReportPresentation(decoded)
        let kept = RunWorkPresentation.filterWorkBlocks(
            slot: .runLiveProgress, blocks: presentation.blocks, isLive: false, isEnded: true)
        try #require(kept.count == 4)
        guard case .records(let execution) = kept[0], case .records(let timeline) = kept[1],
            case .records(let legacy) = kept[2]
        else {
            Issue.record("Expected workflow errors and the unrelated result to be kept")
            return
        }
        #expect(execution.rows.map(\.title) == ["Worker handoff"])
        #expect(execution.rows.first?.commands.map(\.id) == ["retry"])
        #expect(timeline.rows.map(\.title) == ["Result from dry run: saved", "Published result"])
        #expect(timeline.rows.first?.commands.map(\.label) == ["Dismiss result review"])
        #expect(legacy.rows.first?.lines.first?.text.contains("HTTP 503") == true)
        if case .unsupported(let raw) = kept[3] {
            #expect(raw["kind"]?.stringValue == "future_block")
        } else {
            Issue.record("Expected unsupported block to be kept")
        }

        // Server-composed handoffs project directly into WorkHandoff items.
        let handoffPresentation = try JSONDecoder().decode(
            RunSnapshotPresentation.self,
            from: Data(
                """
                {
                  "isEnded": false, "isFailedOrStopped": false, "isLive": true,
                  "stageLabel": "Running", "failureNotice": null, "notices": [],
                  "handoffs": [
                    {"id": "run.evaluations", "label": "Open evaluation progress on web", "section": "work"},
                    {"id": "run.decisions", "label": "Open decisions on web", "section": "work"}
                  ],
                  "orderedWorkSlots": [], "emptyWorkOutcome": null, "emptyPhotoBatchMessage": null,
                  "shouldShowPhotoProgress": false, "awaitsPhotoReview": false,
                  "commandPlacement": {"barIds": [], "menuIds": []}, "blocks": []
                }
                """.utf8))
        #expect(
            RunWorkPresentation.workHandoffs(runID: "RUN-1", presentation: handoffPresentation)
                .map(\.id) == ["run.evaluations", "run.decisions"])
        #expect(RunWorkPresentation.workHandoffs(runID: "RUN-1", presentation: nil).isEmpty)

        // Hosted Run evidence fragment: #evidence for purchase_repair, #trace for other purposes.
        #expect(RunEvidenceView.section(for: "purchase_repair") == "evidence")
        #expect(RunEvidenceView.section(for: "photo_inventory") == "trace")
        #expect(RunEvidenceView.section(for: nil as String?) == "evidence")

        // VoiceOver figure jump hints resolve human section titles, never raw IDs.
        let product = EntityCatalog[.product]
        let firstJump = try #require(
            product.presentation.page.sections
                .compactMap({ section -> (String, String)? in
                    guard case .figures(let items) = section.body,
                        let jump = items.compactMap(\.jump).first,
                        let target = product.presentation.page.sections.first(where: { $0.id == jump })
                    else { return nil }
                    return (jump, target.title)
                })
                .first)
        #expect(RecordPageFiguresView.jumpTitle(for: firstJump.0, in: product) == firstJump.1)
        #expect(
            RecordPageFiguresView.jumpTitle(for: DetailPagePlanner.headerID, in: product)
                == product.singular)
    }

    @Test("Product Unit price header with average count wraps cleanly at iPhone 17e width")
    func unitPriceHeaderAverageCountWrapsAtPhoneWidth() throws {
        let product = EntityCatalog[.product]
        guard
            let figures = product.presentation.page.sections.compactMap({ section -> [RecordPageFigure]? in
                guard case .figures(let items) = section.body else { return nil }
                return items
            }).first
        else {
            Issue.record("Expected Product figures section")
            return
        }
        func renderHeight(_ detailLabel: String) throws -> Int {
            let row = EntityRow(
                id: "PRD-2345", title: "Synthetic ground anise", subtitle: nil, imageURL: nil,
                raw: [
                    "id": "PRD-2345",
                    "name": "Synthetic ground anise",
                    "unitPrice": ["price": 2.5, "unit": "oz"],
                    "unitPriceDetailLabel": .string(detailLabel),
                ])
            let loads = RecordPageLoadStore(descriptor: product, recordID: row.id)
            let view = RecordPageFiguresView(
                descriptor: product, row: row, retry: [], figures: figures,
                loads: loads, loadOf: { _ in nil }, relationSections: [], connectedRecords: nil,
                onJump: { _ in }
            )
            .frame(width: 358)
            .environment(AppModel.preview(signedIn: true))
            return try #require(ImageRenderer(content: view).cgImage).height
        }
        let shortHeight = try renderHeight("$2.50/oz")
        let averagedHeight = try renderHeight("$2.50/oz · $0.088/g · average of 3")
        #expect(averagedHeight > shortHeight)
    }

    @Test("Self-reporting view section does not strip relation: prefix from view:product-group")
    func selfReportedProductGroupViewDoesNotStripRelationPrefix() throws {
        let product = EntityCatalog[.product]
        let productGroup = try #require(
            product.presentation.page.sections.first { $0.id == "product-group" })
        #expect(RecordPageLoadStore.selfReportedRelation(for: productGroup) == nil)
        let productLoads = RecordPageLoadStore(descriptor: product, recordID: "PRD-0001")
        #expect(!productLoads.countedRelations.contains("duct-group"))

        let category = EntityCatalog[.productCategory]
        let catalog = try #require(
            category.presentation.page.sections.first { $0.id == "catalog" })
        #expect(RecordPageLoadStore.selfReportedRelation(for: catalog) == "products")
    }
}

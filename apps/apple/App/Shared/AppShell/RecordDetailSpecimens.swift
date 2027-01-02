import CubbyAPI
import CubbyAppCore
import CubbyDesignSystem
import CubbyDesignSystemKitchenSink
import CubbyFinance
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import CubbyRecords
import SwiftUI

enum RecordDetailSpecimens {
    static let entries: [DesignSystemCatalogEntry] =
        [
            .rendered(
                "recordRows", layer: .entityChrome, title: "Record rows and commands",
                files: ["CubbyRecordUI/EntityRowView.swift", "CubbyRecordUI/RowCommandGlyph.swift"],
                summary:
                    "Manifest-driven task rows with available, completed, and unavailable leading commands."
            ) { TaskRowsSpecimen(config: $0) },
            .rendered(
                "recordProvenance", layer: .entityChrome, title: "Field provenance and freshness",
                files: [
                    "CubbyRecordUI/FieldValueStatus.swift",
                    "CubbyRecordUI/InheritedMarker.swift",
                    "CubbyRecordUI/RawRecordDisclosure.swift",
                    "CubbyRecordWorkflows/FieldExplanationLabel.swift",
                    "CubbyRecordWorkflows/SourceStackView.swift",
                ],
                summary:
                    "An inherited value remains visible while it updates, beside its source chain and raw evidence."
            ) { FieldProvenanceSpecimen(config: $0) },
            .rendered(
                "recordPaths", layer: .entityChrome, title: "Record breadcrumbs and paths",
                files: [
                    "CubbyRecordUI/RecordPathView.swift",
                    "CubbyRecords/Entity/Detail/DetailSectionViews.swift",
                ],
                summary:
                    "Ancestor breadcrumbs and the intermediate records behind two routes to the same product."
            ) { RecordPathsSpecimen(config: $0) },
            .rendered(
                "recordTimeline", layer: .entityChrome, title: "Record timeline",
                files: ["CubbyRecordUI/EntityTimelineView.swift"],
                summary: "Lifecycle intervals and a milestone above a group of dated events."
            ) { RecordTimelineSpecimen(config: $0) },
            .rendered(
                "photoMetadata", layer: .entityChrome, title: "Photo badges and metadata",
                files: ["CubbyRecordWorkflows/PhotoBatch.swift"],
                summary: "Cover and borrowed badges over offline sample photos with two lines of metadata."
            ) { PhotoMetadataSpecimen(config: $0) },
            .rendered(
                "reportBlocks", layer: .entityChrome, title: "Report blocks",
                files: ["CubbyRecordWorkflows/Report/ReportSlotView.swift"],
                summary:
                    "A synthetic workshop report with figures, chart, table, record rows, notes, and progress."
            ) { ReportBlocksSpecimen(config: $0) },
            .rendered(
                "pricesReportTable", layer: .entityChrome, title: "Prices list report",
                files: ["CubbyKit/Report/ReportPresentation.swift"],
                summary:
                    "Saved prices with row menus, relative dates, muted rows not averaged, and purchase-only rows."
            ) { PricesReportTableSpecimen(config: $0) },
            .rendered(
                "receiptTotals", layer: .entityChrome, title: "Purchase receipt totals",
                files: ["CubbyRecords/Entity/Detail/PurchaseReceipt.swift"],
                summary: "Stated and recorded figures for fully priced, partly priced, and empty receipts."
            ) { _ in ReceiptTotalsSpecimen() },
            .rendered(
                "spendingDeltas", layer: .entityChrome, title: "Spending category changes",
                files: ["CubbyRecordWorkflows/Editors/SpendingCategoryDeltas.swift"],
                summary: "Each category's total before and after a review, with the signed change."
            ) { _ in SpendingDeltasSpecimen() },
            .rendered(
                "projectShares", layer: .entityChrome, title: "Expense project shares",
                files: ["CubbyFinance/ExpenseProjectField.swift"],
                summary: "A cost split between projects, with an unassigned and an unpriced share."
            ) { _ in ProjectSharesSpecimen() },
            .rendered(
                "runWallTime", layer: .entityChrome, title: "Run wall time",
                files: ["CubbyRecords/Run/RunFieldRenderers.swift"],
                summary: "Elapsed time ticks while a run is active and stays fixed once the run ends."
            ) { _ in RunWallTimeSpecimen() },
        ] + recordWindowEntries

    private static var recordWindowEntries: [DesignSystemCatalogEntry] {
        #if os(macOS)
            [
                .rendered(
                    "recordWindow", layer: .entityChrome, title: "Record window command",
                    files: ["CubbyAppCore/AppShell/OpenInNewWindowButton.swift"],
                    summary:
                        "The Mac command for opening a record in its own window. Opening is disabled for the sample."
                ) { _ in
                    OpenInNewWindowButton(record: RecordSelection(key: .task, id: "TSK-3K8P"))
                        .disabled(true)
                }
            ]
        #else
            []
        #endif
    }
}

private struct TaskRowsSpecimen: View {
    let config: KitchenSinkConfig
    @State private var benchSanded = false
    @State private var traysMoved = true

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            task(
                id: "TSK-3K8P",
                title: config.pick(
                    "Sand the potting bench",
                    "Sand and seal the outdoor potting bench before installing the new seed trays"),
                done: benchSanded
            ) { benchSanded.toggle() }
            Divider()
            task(id: "TSK-8K3M", title: "Move the seed trays", done: traysMoved) { traysMoved.toggle() }
            Divider()
            task(id: "TSK-4K7M", title: "Oil the bench", done: false, enabled: false) {}
        }
    }

    private func task(
        id: String, title: String, done: Bool, enabled: Bool = true, action: @escaping () -> Void
    ) -> some View {
        let label = done ? "Mark incomplete" : "Mark complete"
        return HStack(spacing: CubbyTokens.Space.xs) {
            LeadingRowCommand(
                symbol: .notStarted, isApplied: done, enabled: enabled,
                help: enabled ? label : "Waiting for sanding",
                accessibilityLabel: label, accessibilityValue: done ? "Done" : "",
                accessibilityIdentifier: "kitchenSink.task.\(id)", action: action
            )
            EntityRowView(
                key: .task,
                row: EntityRow(
                    id: id, title: title, subtitle: nil, imageURL: nil,
                    raw: [
                        "status": .string(done ? "done" : "in_progress"),
                        "due": ["start": "2027-04-17", "end": nil],
                    ]),
                note: enabled ? nil : .init("Waiting for sanding")
            )
        }
    }
}

private struct FieldProvenanceSpecimen: View {
    let config: KitchenSinkConfig

    private static let chain: ReportRecordsBlock = try! JSONDecoder().decode(
        ReportRecordsBlock.self,
        from: Data(
            """
            {"kind":"records","empty":"No evidence","rows":[
              {"entity":null,"id":null,"title":"Record assignment","trailing":null},
              {"entity":null,"id":null,"title":"Vendor","trailing":"Sample Tea Co."},
              {"entity":null,"id":null,"title":"Household fallback","trailing":null}
            ]}
            """.utf8))
    private static let steps = try! JSONDecoder().decode(
        [FieldDecisionStep].self,
        from: Data(
            """
            [
              {"source":"record","reason":"notSet","effect":"fallback","observed":[],"rowIndex":0},
              {"source":"vendor","reason":"inherit","effect":"used","observed":[],"rowIndex":1}
            ]
            """.utf8)
    )

    var body: some View {
        let field = EntityCatalog[.purchase].field("itemizationExpectation")
        let result: JSONValue = [
            "kind": "cached", "freshness": "stale", "computedAt": "2027-04-17T12:00:00.000Z",
            "decision": [
                "outcome": ["kind": "value", "value": "required"],
                "provenance": [
                    "kind": "inherited",
                    "source": [
                        "entityKind": "vendor", "entityId": "VND-4K7M",
                        "name": .string(
                            config.pick("Sample Tea Co.", "Sample Tea Co. and Botanical Supply Cooperative")),
                    ],
                ],
            ],
        ]
        let raw: JSONValue = [
            "fields": [
                "itemizationExpectation": [
                    "current": [
                        "assignment": ["kind": "inherit"],
                        "controls": ["kind": "readonly", "reason": "computed"],
                    ],
                    "result": result,
                ]
            ]
        ]
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            if let field {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    FieldExplanationLabel(
                        field: field, subject: EntityRef(entity: .purchase, id: "PUR-4K7M"), raw: raw
                    )
                    .disabled(true)  // The inspector normally asks the server for current evidence.
                    HStack(spacing: CubbyTokens.Space.xs) {
                        Text("Expected")
                        InheritedMarker()
                    }
                    FieldValueStatus(raw: raw, field: field)
                    FieldProvenanceCaption(raw: raw, field: field)
                        .disabled(true)
                }
            }
            let levels = SourceStack.levels(chain: Self.chain, steps: Self.steps)
            SourceStackView(label: "Receipt expectation sources", levels: levels) { level in
                if let value = Self.chain.rows[level.index].trailing {
                    Text(value).font(.caption).foregroundStyle(.secondary)
                }
            }
            RawRecordDisclosure(raw: raw)
        }
    }
}

private struct RecordPathsSpecimen: View {
    let config: KitchenSinkConfig
    @State private var showsPaths = false

    private static let paths = try! JSONDecoder().decode(
        [[ConnectedPathNode]].self,
        from: Data(
            """
            [
              [
                {"entityKind":"purchase","entityId":"PUR-4K7M","label":"Sample tea order"},
                {"entityKind":"expense","entityId":"EXP-4K7M","label":"Loose-leaf tea line"},
                {"entityKind":"product","entityId":"PRD-7M4P","label":"Loose-leaf tea"}
              ],
              [
                {"entityKind":"purchase","entityId":"PUR-4K7M","label":"Sample tea order"},
                {"entityKind":"inventory","entityId":"INV-4K7M","label":"Loose-leaf tea tin"},
                {"entityKind":"product","entityId":"PRD-7M4P","label":"Loose-leaf tea"}
              ]
            ]
            """.utf8
        )
    )

    var body: some View {
        let row = EntityRow(
            id: "LOC-A3F2", title: "Pantry shelf B", subtitle: nil, imageURL: nil,
            raw: [
                "breadcrumb": [
                    ["entity": "location", "id": "LOC-4K7M", "name": "Sample home"],
                    [
                        "entity": "location", "id": "LOC-8K3M",
                        "name": .string(config.pick("Pantry", "Kitchen pantry and dry goods cupboard")),
                    ],
                ]
            ])
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            RecordBreadcrumb(row: row)
                .disabled(true)
            Button("Explore sample paths") { showsPaths = true }
                .buttonStyle(.bordered)
                .sheet(isPresented: $showsPaths) {
                    NavigationStack {
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                            RecordPathView(paths: Self.paths)
                        }
                        .padding(CubbyTokens.Space.md)
                        .frame(minWidth: 260, minHeight: 170)
                        .navigationTitle("Paths to loose-leaf tea")
                        .navigationDestination(for: Route.self) { route in
                            if case .entityDetail(_, let id) = route,
                                let node = Self.paths.joined().first(where: { $0.entityId == id })
                            {
                                Text(node.label)
                                    .navigationTitle(node.label)
                            }
                        }
                        .toolbar {
                            Button("Done") { showsPaths = false }
                        }
                    }
                }
        }
    }
}

private struct RecordTimelineSpecimen: View {
    let config: KitchenSinkConfig

    private static let timeline = try! JSONDecoder().decode(
        EntityTimelineOut.self,
        from: Data(
            """
            {
              "extent":{"from":"2027-04-01","to":"2027-04-30"},
              "groups":[{"key":"2027-04-17","date":"2027-04-17","label":"Workshop",
                "events":[
                  {"id":"start","kind":"created","label":"Potting bench work began"},
                  {"id":"materials","kind":"expense","label":"Bench oil","amount":12.5}
                ]}],
              "rows":[{"id":"TSK-3K8P","name":"Sand the potting bench","intervals":[
                {"start":"2027-04-04","end":"2027-04-17","confident":true},
                {"start":"2027-04-17","end":"2027-04-25","confident":false}
              ],"markers":[{"date":"2027-04-17","kind":"milestone"}]}],
              "stats":[],"notes":[],"meta":{"totalCount":2,"pageIndex":0,"pageSize":10}
            }
            """.utf8
        )
    )
    private static let empty = try! JSONDecoder().decode(
        EntityTimelineOut.self,
        from: Data(
            #"{"groups":[],"stats":[],"notes":[],"meta":{"totalCount":0,"pageIndex":0,"pageSize":10}}"#.utf8)
    )

    var body: some View {
        List {
            EntityTimelineView(timeline: config.pick(Self.timeline, Self.empty))
        }
        .listStyle(.inset)
        .frame(height: 245)
    }
}

private struct PhotoMetadataSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
            photo("Cover", title: "Loose-leaf tea", detail: "Sample tea tin · Apr 17", prominent: true)
            photo(
                "Borrowed",
                title: config.pick("Tea refill", "Spring harvest loose-leaf tea in a refill pouch"),
                detail: "From sample tea tin")
        }
    }

    private func photo(_ badge: String, title: String, detail: String, prominent: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Image(decorative: KitchenSinkFixtures.samplePhotoOlive, scale: 1)
                .resizable()
                .frame(height: 95)
                .overlay(alignment: .topTrailing) {
                    PhotoCornerPill(text: badge, prominent: prominent)
                        .padding(CubbyTokens.Space.xs)
                }
            PhotoMetadataFooter(primary: title, secondary: detail)
        }
        .frame(maxWidth: 180, alignment: .leading)
    }
}

private struct ReportBlocksSpecimen: View {
    let config: KitchenSinkConfig

    private static let report = try! JSONDecoder().decode(
        EntityReportOut.self,
        from: Data(
            """
            {"blocks":[
              {"kind":"stats","figures":[
                {"label":"Estimate","value":90,"format":"money"},
                {"label":"Pending","value":null,"format":"money"}]},
              {"kind":"chart","title":"Materials","mark":"bar","format":"money","series":[
                {"label":"Bench oil","value":12.5},{"label":"Sandpaper","value":8.5}]},
              {"kind":"table","title":"Schedule","columns":["Task","Date"],"empty":"No tasks",
                "rows":[{"id":"sand","cells":["Sand the potting bench","Apr 17"]}]},
              {"kind":"records","empty":"No materials","rows":[
                {"entity":null,"id":null,"title":"Bench oil","trailing":"250 mL"}]},
              {"kind":"progress","label":"Checking materials","processed":2,"total":null,
                "summary":"2 checked","detail":"Waiting for the remaining prices."},
              {"kind":"note","text":"Dates are from the sample workshop schedule."}
            ]}
            """.utf8
        )
    )
    private static let empty = try! JSONDecoder().decode(
        EntityReportOut.self, from: Data(#"{"blocks":[]}"#.utf8))

    var body: some View {
        ReportBlocksView(report: ReportPresentation(config.pick(Self.report, Self.empty)))
    }
}

private struct PricesReportTableSpecimen: View {
    let config: KitchenSinkConfig

    private static let standard = try! JSONDecoder().decode(
        EntityReportOut.self,
        from: Data(
            """
            {"blocks":[
              {"kind":"table","title":"Prices",
               "columns":["Seller","Date","Type","Price","For","Unit price"],
               "holdsRows":true,
               "footer":{"label":"Average of 2","value":"$2.50/oz"},
               "rows":[
                 {"id":"PRC-1111","cells":["No seller","Jun 1, 2026","Estimate","$9.00","1 each · 2 oz","$4.50/oz · not averaged"],
                  "ref":{"entity":"price","id":"PRC-1111"},
                  "presentation":{
                    "0":{"kind":"records","records":[]},
                    "2":{"kind":"records","records":[{"label":"Estimate","ref":{"entity":"price","id":"PRC-1111"}}]},
                    "3":{"kind":"figure"},"5":{"kind":"figure"}},
                  "compact":{"value":"$4.50/oz","detail":["Jun 1, 2026","Estimate","$9 for 1 each (2 oz)","not averaged"]},
                  "date":{"column":1,"day":"2026-06-01"},
                  "muted":true,
                  "savedPrices":[{"id":"PRC-1111","label":"Estimate · $9 for 1 each","estimated":true}]},
                 {"id":"EXP-2222","cells":["Spice Market","Apr 10, 2026","Paid, also seen","$6.00","⅛ lb","$3/oz"],
                  "ref":{"entity":"expense","id":"EXP-2222"},
                  "presentation":{
                    "0":{"kind":"records","records":[{"label":"Spice Market","ref":{"entity":"vendor","id":"VEN-2222"}}]},
                    "2":{"kind":"records","records":[
                      {"label":"Paid","ref":{"entity":"expense","id":"EXP-2222"}},
                      {"label":"Seen","ref":{"entity":"price","id":"PRC-2222"}}]},
                    "3":{"kind":"figure"},"5":{"kind":"figure"}},
                  "compact":{"value":"$3/oz","detail":["Apr 10, 2026","Paid, also seen","$6 for ⅛ lb"]},
                  "date":{"column":1,"day":"2026-04-10"},
                  "savedPrices":[{"id":"PRC-2222","label":"Seen · $48 for 1 lb","estimated":false}]},
                 {"id":"PRC-3333","cells":["Corner Shop","Feb 2, 2026","Seen","$3.00","1 bunch","$3/bunch · not averaged"],
                  "ref":{"entity":"price","id":"PRC-3333"},
                  "presentation":{
                    "0":{"kind":"records","records":[{"label":"Corner Shop","ref":{"entity":"vendor","id":"VEN-3333"}}]},
                    "2":{"kind":"records","records":[{"label":"Seen","ref":{"entity":"price","id":"PRC-3333"}}]},
                    "3":{"kind":"figure"},"5":{"kind":"figure"}},
                  "compact":{"value":"$3/bunch","detail":["Feb 2, 2026","Seen","$3 for 1 bunch","not averaged"]},
                  "date":{"column":1,"day":"2026-02-02"},
                  "muted":true,
                  "savedPrices":[{"id":"PRC-3333","label":"Seen · $3 for 1 bunch","estimated":false}]},
                 {"id":"EXP-4444","cells":["Corner Shop","May 1, 2025","Paid","$4.00","1 each · 2 oz","$2/oz"],
                  "ref":{"entity":"expense","id":"EXP-4444"},
                  "presentation":{
                    "0":{"kind":"records","records":[{"label":"Corner Shop","ref":{"entity":"vendor","id":"VEN-3333"}}]},
                    "2":{"kind":"records","records":[{"label":"Paid","ref":{"entity":"expense","id":"EXP-4444"}}]},
                    "3":{"kind":"figure"},"5":{"kind":"figure"}},
                  "compact":{"value":"$2/oz","detail":["May 1, 2025","Paid","$4 for 1 each (2 oz)"]},
                  "date":{"column":1,"day":"2025-05-01"}}
               ]}
            ]}
            """.utf8
        )
    )

    private static let grouped = try! JSONDecoder().decode(
        EntityReportOut.self,
        from: Data(
            """
            {"blocks":[
              {"kind":"table","title":"Prices",
               "columns":["Seller","Date","Type","Price","For","Unit price"],
               "holdsRows":true,
               "footer":{"label":"Average of 2","value":"$2.50/oz"},
               "rows":[
                 {"id":"EXP-5555","cells":["Spice Market Cooperative","Apr 10, 2026","Paid, also seen, also estimated","$6.00","⅛ lb","$3/oz"],
                  "ref":{"entity":"expense","id":"EXP-5555"},
                  "presentation":{
                    "0":{"kind":"records","records":[{"label":"Spice Market Cooperative","ref":{"entity":"vendor","id":"VEN-2222"}}]},
                    "2":{"kind":"records","records":[
                      {"label":"Paid","ref":{"entity":"expense","id":"EXP-5555"}},
                      {"label":"Seen","ref":{"entity":"price","id":"PRC-5551"}},
                      {"label":"Estimate","ref":{"entity":"price","id":"PRC-5552"}}]},
                    "3":{"kind":"figure"},"5":{"kind":"figure"}},
                  "compact":{"value":"$3/oz","detail":["Apr 10, 2026","Paid, also seen, also estimated","$6 for ⅛ lb"]},
                  "date":{"column":1,"day":"2026-04-10"},
                  "savedPrices":[
                    {"id":"PRC-5551","label":"Seen · $48 for 1 lb","estimated":false},
                    {"id":"PRC-5552","label":"Estimate · $48 for 1 lb","estimated":true}]}
               ]}
            ]}
            """.utf8
        )
    )

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text("Unit price")
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                Spacer(minLength: CubbyTokens.Space.sm)
                Text("$2.50/oz · $0.088/g · average of 2")
                    .font(.headline.monospacedDigit())
                    .foregroundStyle(CubbyTokens.foreground)
                    .multilineTextAlignment(.trailing)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Divider()
            ReportBlocksView(report: ReportPresentation(config.pick(Self.standard, Self.grouped)))
        }
    }
}

private struct ReceiptTotalsSpecimen: View {
    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            totals(
                """
                {"statedTotal":24.5,"formattedStatedTotal":"$24.50","expenseTotal":24.5,"formattedExpenseTotal":"$24.50","expenseTotalLabel":"Expense lines","unpricedLineNote":null,"varianceAmount":0,"varianceLabel":null,"varianceTone":"positive","reconciliationStatus":"match","reconciliationSummary":"Matches stated total."}
                """)
            Divider()
            totals(
                """
                {"statedTotal":24.5,"formattedStatedTotal":"$24.50","expenseTotal":16,"formattedExpenseTotal":"$16.00","expenseTotalLabel":"Priced lines subtotal","unpricedLineNote":"1 expense line unpriced","varianceAmount":8.5,"varianceLabel":"$8.50 under stated total","varianceTone":"warning","reconciliationStatus":"mismatch","reconciliationSummary":"Unpriced line remains."}
                """)
            Divider()
            totals(
                """
                {"statedTotal":null,"formattedStatedTotal":null,"expenseTotal":0,"formattedExpenseTotal":null,"expenseTotalLabel":null,"unpricedLineNote":"No incurred expenses","varianceAmount":null,"varianceLabel":null,"varianceTone":"muted","reconciliationStatus":"unknown","reconciliationSummary":"Planned only."}
                """)
        }
    }

    @ViewBuilder
    private func totals(_ json: String) -> some View {
        if let decoded = try? JSONDecoder().decode(PurchaseReceiptOutTotals.self, from: Data(json.utf8)) {
            PurchaseReceiptTotals(totals: decoded)
        }
    }
}

private struct SpendingDeltasSpecimen: View {
    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            SpendingCategoryDeltas(rows: [
                .init(id: "a", name: "Garden supplies", before: 40, after: 52.5, change: 12.5),
                .init(id: "b", name: "Household", before: 20, after: 11, change: -9),
                .init(id: "c", name: nil, before: 3.5, after: 0, change: -3.5),
            ])
        }
    }
}

private struct ProjectSharesSpecimen: View {
    var body: some View {
        ExpenseProjectField(
            row: EntityRow(
                id: "EXP-4K7M", title: "Sample lumber order", subtitle: nil, imageURL: nil,
                raw: [
                    "projectAllocations": [
                        [
                            "projectId": "PRJ-4K7M", "projectName": "Sample potting bench", "amount": 42.5,
                            "incomplete": false,
                        ],
                        [
                            "projectId": "PRJ-9X2Q", "projectName": "Sample cedar planter", "amount": nil,
                            "incomplete": true,
                        ],
                        ["projectId": nil, "projectName": nil, "amount": 8, "incomplete": false],
                    ]
                ]))
    }
}

private struct RunWallTimeSpecimen: View {
    @State private var startedAt = Date.now.addingTimeInterval(-42)

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            LabeledContent("Running") {
                elapsed(raw: ["status": "running", "startedAt": .string(startedAt.ISO8601Format())])
            }
            LabeledContent("Completed") {
                elapsed(raw: ["status": "completed", "wallTime": "1m 12s"])
            }
        }
    }

    private func elapsed(raw: JSONValue) -> some View {
        RunLiveWallTimeText(
            row: EntityRow(
                id: "RUN-9X2Q", title: "Sample workshop sync", subtitle: nil, imageURL: nil, raw: raw))
    }
}

import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

/// The server-composed report is drawn by one generic view on native. Failure modes: a block kind
/// the decoder drops, a missing figure rendered as zero, a stacked bar scaled past its estimate
/// marker, and navigable table rows losing their record links.
@Suite("ReportPresentation")
struct ReportPresentationTests {
    // Shared collection reports retain navigable cost rows, unknown figures and context links.
    @Test func collectionReportsKeepLinksAndUnknownEstimate() throws {
        let value: JSONValue = [
            "blocks": [
                ["kind": "stats", "figures": [["label": "Estimate", "value": nil, "format": "money"]]],
                [
                    "kind": "table", "columns": ["Project", "Estimate"],
                    "rows": [
                        [
                            "id": "PRJ-2345", "cells": ["Fixture renovation", "—"],
                            "ref": ["entity": "project", "id": "PRJ-2345"],
                        ]
                    ],
                ],
                [
                    "kind": "records", "empty": "No tasks",
                    "rows": [
                        [
                            "entity": "task", "id": "TSK-2345", "title": "Fixture work", "trailing": nil,
                            "lines": [
                                [
                                    "text": "Fixture renovation",
                                    "ref": ["entity": "project", "id": "PRJ-2345"],
                                ]
                            ],
                        ]
                    ],
                ],
            ]
        ]
        let report = ReportPresentation(try value.decoded() as EntityReportOut)
        guard case .stats(_, let figures) = report.blocks[0],
            case .table(let table) = report.blocks[1],
            case .records(let records) = report.blocks[2]
        else { Issue.record("Expected shared collection blocks"); return }
        #expect(figures.first?.text == "—")
        #expect(table.rows.first?.ref == .init(entity: "project", id: "PRJ-2345"))
        #expect(records.rows.first?.lines.first?.ref == .init(entity: "project", id: "PRJ-2345"))
    }

    @Test func aListTableKeepsItsFooterNamedRecordsAndCount() throws {
        let rows: [JSONValue] = (0..<12).map { index in
            [
                "id": .string("row-\(index)"),
                "cells": ["Synthetic seller", "Paid, also seen", "$2/oz"],
                "ref": ["entity": "expense", "id": "EXP-2345"],
                "presentation": [
                    "0": [
                        "kind": "records",
                        "records": [
                            ["label": "Synthetic seller", "ref": ["entity": "vendor", "id": "VEN-2345"]]
                        ],
                    ],
                    "1": [
                        "kind": "records",
                        "records": [
                            ["label": "Paid", "ref": ["entity": "expense", "id": "EXP-2345"]],
                            ["label": "Seen", "ref": ["entity": "price", "id": "PRC-2345"]],
                        ],
                    ],
                    "2": ["kind": "figure"],
                ],
                "compact": ["value": "$2/oz", "detail": ["Paid, also seen", "$4 for 2 oz"]],
            ]
        }
        let value: JSONValue = [
            "blocks": [
                [
                    "kind": "table", "columns": ["Seller", "Type", "Unit price"], "rows": .array(rows),
                    "footer": ["label": "Average of 12", "value": "$2/oz"], "holdsRows": true,
                ],
                ["kind": "table", "columns": ["Part"], "rows": .array(rows)],
            ]
        ]
        let report = ReportPresentation(try value.decoded() as EntityReportOut)
        guard case .table(let table) = report.blocks[0] else {
            Issue.record("Expected a table"); return
        }
        #expect(table.footer == .init(label: "Average of 12", value: "$2/oz"))
        let row = try #require(table.rows.first)
        // The row opens its own record, so only the others need their own way in.
        #expect(
            row.otherRecords == [
                .init(label: "Synthetic seller", ref: .init(entity: "vendor", id: "VEN-2345")),
                .init(label: "Seen", ref: .init(entity: "price", id: "PRC-2345")),
            ])
        #expect(row.cellKinds[2] == .figure)
        #expect(row.compact == .init(value: "$2/oz", detail: ["Paid, also seen", "$4 for 2 oz"]))
        #expect(report.listCount == 12)
        // Only a table that is its section's list holds rows back.
        #expect(report.blocks.map { $0.isCutTo(6) } == [true, false])
        #expect(!report.blocks[0].isCutTo(10))
    }

    @Test func precisionTimesAndEvidenceRemainDistinct() throws {
        let json = #"""
            {"blocks":[{"kind":"records","disclosureLabel":"Retained observations (6)","empty":"None","rows":[
              {"entity":null,"id":null,"title":"Instant","trailing":null,"time":{"kind":"instant","value":"2026-01-05T17:30:00Z"}},
              {"entity":null,"id":null,"title":"Date","trailing":null,"time":{"kind":"date","value":"2026-01-05"}},
              {"entity":null,"id":null,"title":"Local","trailing":null,"time":{"kind":"local","value":"09:30","timezone":"America/Chicago"}},
              {"entity":null,"id":null,"title":"Unknown zone","trailing":null,"time":{"kind":"local","value":"09:30","timezone":null}},
              {"entity":null,"id":null,"title":"Receipt","trailing":null,"time":{"kind":"unknown","receiptAt":"2026-01-05T18:00:00Z"},
               "lines":[{"text":"Fixture Email","ref":{"entity":"email","id":"EML-2345"}},{"text":"Carrier tracking","url":"https://example.com/tracking/fixture"}]},
              {"entity":null,"id":null,"title":"Unknown","trailing":null,"time":{"kind":"unknown"}}
            ]}]}
            """#
        let decoded = try JSONDecoder.cubby().decode(EntityReportOut.self, from: Data(json.utf8))
        guard case .records(let records) = ReportPresentation(decoded).blocks[0] else {
            Issue.record("Expected evidence records"); return
        }
        #expect(records.disclosureLabel == "Retained observations (6)")
        #expect(records.rows[0].time == .instant(DatePresentation.parse("2026-01-05T17:30:00Z")!))
        #expect(records.rows[1].time == .date("2026-01-05"))
        #expect(records.rows[2].time == .local("09:30", timezone: "America/Chicago"))
        #expect(records.rows[3].time == .local("09:30", timezone: nil))
        #expect(records.rows[4].at == nil)
        #expect(records.rows[4].time == .unknown(receiptAt: DatePresentation.parse("2026-01-05T18:00:00Z")))
        #expect(records.rows[4].lines[0].ref == .init(entity: "email", id: "EML-2345"))
        #expect(records.rows[4].lines[1].url?.absoluteString == "https://example.com/tracking/fixture")
        #expect(records.rows[5].time == .unknown(receiptAt: nil))
    }

    private static let json = #"""
        {"blocks":[
          {"kind":"stats","figures":[
            {"label":"Estimate","value":1000,"format":"money"},
            {"label":"Remaining","value":null,"format":"money"},
            {"label":"Expenses","value":3,"format":"count","tone":"muted"}]},
          {"kind":"chart","mark":"stack","format":"money","marker":1000,
           "series":[{"label":"Actual","value":300,"tone":"positive"},
                     {"label":"Committed","value":50,"tone":"warning"}],
           "caption":"$300 spent of $1,000"},
          {"kind":"chart","title":"By project","mark":"bar","format":"money",
           "series":[{"label":"Fixture project","value":75,"ref":{"entity":"project","id":"PRJ-4K7M"}}]},
          {"kind":"table","title":"Funders","columns":["Party","Kind","Funded"],
           "rows":[{"id":"LPY-4K7M","cells":["Synthetic party","household","$10.00"],"ref":{"entity":"recipe","id":"RCP-4K7M"}}],
           "empty":"None"},
          {"kind":"note","text":"Spend stays whole-group."}
        ]}
        """#

    @Test func decodesStructuredWorkWithUnknownTotal() throws {
        let json =
            #"{"blocks":[{"kind":"progress","label":"Discovering","processed":7,"total":null,"summary":"7 / unknown emails · 0 failed","detail":"Running · 12 emails/min · Total unknown"}]}"#
        let report = try JSONDecoder.cubby().decode(EntityReportOut.self, from: Data(json.utf8))
        guard case .progress(let progress) = ReportPresentation(report).blocks.first else {
            Issue.record("expected progress")
            return
        }
        #expect(progress.total == nil)
        #expect(progress.processed == 7)
        #expect(progress.summary == "7 / unknown emails · 0 failed")
    }

    private func presentation() throws -> ReportPresentation {
        ReportPresentation(try JSONDecoder.cubby().decode(EntityReportOut.self, from: Data(Self.json.utf8)))
    }

    @Test func rendersEveryBlockKindInOrder() throws {
        let kinds = try presentation().blocks.map { block -> String in
            switch block {
            case .progress: "progress"
            case .stats: "stats"
            case .chart: "chart"
            case .table: "table"
            case .note: "note"
            case .records: "records"
            case .unsupported: "unsupported"
            }
        }
        #expect(kinds == ["stats", "chart", "chart", "table", "note"])
    }

    @Test func aNamedFigureHandsItsNumberToTheClientThatActsOnIt() throws {
        let report = try JSONDecoder.cubby().decode(
            EntityReportOut.self,
            from: Data(
                #"{"blocks":[{"kind":"stats","figures":[{"id":"weightGrams","label":"Total weight","value":812,"format":"text","text":"812 g"},{"label":"Totals","value":0,"format":"text","text":"Complete"}]}]}"#
                    .utf8))
        let presentation = ReportPresentation(report)
        #expect(presentation.figureValue("weightGrams") == 812)
        // An unnamed or unknown figure is never read by number: native derives nothing from a label.
        #expect(presentation.figureValue("Totals") == nil)
        let none = ReportPresentation(
            try JSONDecoder.cubby().decode(
                EntityReportOut.self,
                from: Data(
                    #"{"blocks":[{"kind":"stats","figures":[{"id":"weightGrams","label":"Total weight","value":null,"format":"text","text":"—"}]}]}"#
                        .utf8)))
        #expect(none.figureValue("weightGrams") == nil)
    }

    @Test func recordRowsKeepTheServersWordsAmountsAndRefusals() throws {
        let report = try JSONDecoder.cubby().decode(
            EntityReportOut.self,
            from: Data(
                #"""
                {"blocks":[{"kind":"records","empty":"","actions":[],"rows":[
                  {"entity":null,"id":null,"title":"Example Hardware · 2026-03-03",
                   "trailing":"$42.50","key":"FTX-4K7M","disabledReason":null},
                  {"entity":"run","id":"RUN-4K7M","title":"Example Garden · 2026-03-04",
                   "trailing":"$12.00","key":"FTX-5N8P","disabledReason":"Already matched."}
                ]}]}
                """#.utf8))
        guard case .records(let records) = ReportPresentation(report).blocks[0] else {
            Issue.record("expected records")
            return
        }
        #expect(records.rows.compactMap(\.key) == ["FTX-4K7M", "FTX-5N8P"])
        #expect(records.rows[0].trailing == "$42.50")
        #expect(records.rows[1].entity == .run)
        #expect(records.rows[1].recordID == "RUN-4K7M")
        #expect(records.rows[1].disabledReason == "Already matched.")
    }

    @Test func aBlocksOwnCommandsAreCarriedBesideItsRows() throws {
        let report = try JSONDecoder.cubby().decode(
            EntityReportOut.self,
            from: Data(
                #"{"blocks":[{"kind":"records","rows":[],"empty":"None yet","commands":[{"id":"generate-flow:first","label":"Generate walkthrough","prominent":true,"confirm":"Uses the model.","request":{"kind":"operation","operation":"recipe.generateFlow","body":{"recipeId":"RCP-4K7M","force":false}}}]}]}"#
                    .utf8))
        guard case .records(let records) = ReportPresentation(report).blocks[0] else {
            Issue.record("expected records")
            return
        }
        #expect(records.commands.map(\.label) == ["Generate walkthrough"])
        #expect(records.commands.first?.confirm == "Uses the model.")
    }

    @Test func missingFigureIsADashNotZero() throws {
        guard case .stats(_, let figures) = try presentation().blocks[0] else {
            Issue.record("expected stats")
            return
        }
        #expect(figures.map(\.text) == ["$1,000", "—", "3"])
        #expect(figures[2].tone == .muted)
    }

    @Test func figureIconsUseKnownTokensAndFallBackByFormat() throws {
        let wire: JSONValue = [
            "figure": "$100.00", "digest": "Estimate $100.00 · Spend —",
            "blocks": [
                [
                    "kind": "stats",
                    "figures": [
                        ["label": "Estimate", "value": 100, "format": "money", "icon": "target"],
                        ["label": "Spend", "value": nil, "format": "money"],
                        ["label": "Records", "value": 3, "format": "count", "icon": "unknown-icon"],
                        ["label": "Status", "value": nil, "format": "text", "text": "Ready"],
                    ],
                ]
            ],
        ]
        let report = ReportPresentation(try wire.decoded() as EntityReportOut)
        guard case .stats(_, let figures) = report.blocks.first else {
            Issue.record("Expected stats")
            return
        }
        #expect(figures.map(\.icon) == [.target, .money, .number, .info])
        #expect(report.glance?.icon == .target)
    }

    @Test func stackScalesToTheLargerOfEstimateAndSpend() throws {
        guard case .chart(let chart) = try presentation().blocks[1] else {
            Issue.record("expected chart")
            return
        }
        #expect(chart.mark == .stack)
        #expect(chart.scaleMax == 1000)
        var over = chart
        over.bars[0].value = 1200
        #expect(over.scaleMax == 1250)
        #expect(chart.bars.map(\.tone) == [.positive, .warning])
    }

    @Test func barLinksToItsRecord() throws {
        guard case .chart(let chart) = try presentation().blocks[2] else {
            Issue.record("expected chart")
            return
        }
        #expect(chart.bars[0].ref == ReportPresentation.Ref(entity: "project", id: "PRJ-4K7M"))
        #expect(chart.bars[0].text == "$75")
    }

    @Test func tableRowsKeepTheServersUniqueIDs() throws {
        guard case .table(let table) = try presentation().blocks[3] else {
            Issue.record("expected table")
            return
        }
        #expect(table.rows.map(\.id) == ["LPY-4K7M"])
    }

    @Test func tableRowsDecodeDateMutedAndSavedPricesAndReplaceMatchingCompactDate() throws {
        let value: JSONValue = [
            "blocks": [
                [
                    "kind": "table",
                    "columns": ["Seller", "Date", "Type", "Price", "For", "Unit price"],
                    "holdsRows": true,
                    "footer": ["label": "Average of 2", "value": "$2.50/oz"],
                    "rows": [
                        [
                            "id": "PRC-1111",
                            "cells": [
                                "No seller", "Jun 1, 2026", "Estimate", "$9.00", "1 each · 2 oz",
                                "$4.50/oz · not averaged",
                            ],
                            "ref": ["entity": "price", "id": "PRC-1111"],
                            "presentation": [
                                "0": ["kind": "records", "records": []],
                                "2": [
                                    "kind": "records",
                                    "records": [
                                        ["label": "Estimate", "ref": ["entity": "price", "id": "PRC-1111"]]
                                    ],
                                ],
                                "3": ["kind": "figure"],
                                "5": ["kind": "figure"],
                            ],
                            "compact": [
                                "value": "$4.50/oz",
                                "detail": [
                                    "Jun 1, 2026", "Estimate", "$9 for 1 each (2 oz)", "not averaged",
                                ],
                            ],
                            "date": ["column": 1, "day": "2026-06-01"],
                            "muted": true,
                            "savedPrices": [
                                ["id": "PRC-1111", "label": "Estimate · $9.00", "estimated": true]
                            ],
                        ],
                        [
                            "id": "EXP-2222",
                            "cells": [
                                "Spice Market", "Apr 10, 2026", "Paid, also seen", "$6.00", "⅛ lb", "$3/oz",
                            ],
                            "ref": ["entity": "expense", "id": "EXP-2222"],
                            "presentation": [
                                "0": [
                                    "kind": "records",
                                    "records": [
                                        [
                                            "label": "Spice Market",
                                            "ref": ["entity": "vendor", "id": "VEN-2222"],
                                        ]
                                    ],
                                ],
                                "2": [
                                    "kind": "records",
                                    "records": [
                                        ["label": "Paid", "ref": ["entity": "expense", "id": "EXP-2222"]],
                                        ["label": "Seen", "ref": ["entity": "price", "id": "PRC-2222"]],
                                        ["label": "Estimate", "ref": ["entity": "price", "id": "PRC-2223"]],
                                    ],
                                ],
                            ],
                            "date": ["column": 1, "day": "2026-04-10"],
                            "muted": false,
                            "savedPrices": [
                                ["id": "PRC-2222", "label": "Seen · $6.00", "estimated": false],
                                ["id": "PRC-2223", "label": "Estimate · $6.00", "estimated": true],
                            ],
                        ],
                        [
                            "id": "EXP-4444",
                            "cells": ["Corner Shop", "May 1, 2025", "Paid", "$4.00", "1 each", "$4/each"],
                            "ref": ["entity": "expense", "id": "EXP-4444"],
                            "compact": ["value": "$4/each", "detail": ["May 1, 2025", "Paid"]],
                            "date": ["column": 1, "day": "2025-05-01"],
                        ],
                    ],
                ]
            ]
        ]
        let report = ReportPresentation(try value.decoded() as EntityReportOut)
        guard case .table(let table) = report.blocks.first else {
            Issue.record("Expected table")
            return
        }
        let estimateRow = table.rows[0]
        #expect(estimateRow.date == .init(column: 1, day: "2026-06-01"))
        #expect(estimateRow.muted)
        #expect(
            estimateRow.savedPrices == [
                .init(id: "PRC-1111", label: "Estimate · $9.00", estimated: true)
            ])
        #expect(estimateRow.hasRelativeCompactDate)
        #expect(
            estimateRow.compactDetailSegments == [
                .relativeDate(day: "2026-06-01"),
                .text("Estimate"),
                .text("$9 for 1 each (2 oz)"),
                .text("not averaged"),
            ])

        let foldedRow = table.rows[1]
        #expect(!foldedRow.muted)
        #expect(foldedRow.savedPrices.map(\.id) == ["PRC-2222", "PRC-2223"])
        #expect(foldedRow.otherRecords.map(\.ref.id) == ["VEN-2222", "PRC-2222", "PRC-2223"])
        // Without a compact payload, the middle cell at date.column becomes a relative date.
        #expect(
            foldedRow.compactDetailSegments == [
                .relativeDate(day: "2026-04-10"),
                .text("Paid, also seen"),
                .text("$6.00"),
                .text("⅛ lb"),
            ])

        let purchaseOnlyRow = table.rows[2]
        #expect(purchaseOnlyRow.savedPrices.isEmpty)
        #expect(!purchaseOnlyRow.muted)
        #expect(purchaseOnlyRow.date == .init(column: 1, day: "2025-05-01"))
    }

    @Test func tableRowWithoutNewFieldsDecodesWithLegacyDefaults() throws {
        let json = #"""
            {"blocks":[{"kind":"table","columns":["Seller","Date","Unit price"],"holdsRows":true,
              "rows":[{"id":"EXP-4K7M","cells":["Corner Shop","May 1, 2025","$2/oz"],
                "ref":{"entity":"expense","id":"EXP-4K7M"},
                "compact":{"value":"$2/oz","detail":["May 1, 2025","Paid"]}}]}]}
            """#
        let decoded = try JSONDecoder.cubby().decode(EntityReportOut.self, from: Data(json.utf8))
        guard case .table(let table) = ReportPresentation(decoded).blocks.first,
            let row = table.rows.first
        else {
            Issue.record("Expected table row")
            return
        }
        #expect(row.date == nil)
        #expect(!row.muted)
        #expect(row.savedPrices.isEmpty)
        #expect(!row.hasRelativeCompactDate)
        #expect(row.compactDetailSegments == [.text("May 1, 2025"), .text("Paid")])
    }

    /// Byte-equivalent shape to `productPricesReport` on `nicky/prices-list-row-menu-on-web`:
    /// `muted` is omitted on averaged rows, `savedPrices` is omitted on purchase/kit-only rows,
    /// and service products emit 5 columns with no footer.
    @Test func decodesRealServerProductPricesReportAndServiceProductPayloads() throws {
        let productJSON = #"""
            {"blocks":[{"kind":"table","columns":["Seller","Date","Type","Price","For","Unit price"],
              "rows":[
                {"id":"PRC-1001","ref":{"entity":"price","id":"PRC-1001"},
                 "cells":["No seller","Jun 1, 2026","Estimate","$9.00","1 each · 2 oz","$4.50/oz · not averaged"],
                 "presentation":{
                   "0":{"kind":"records","records":[]},
                   "2":{"kind":"records","records":[{"label":"Estimate","ref":{"entity":"price","id":"PRC-1001"}}]},
                   "3":{"kind":"figure"},"5":{"kind":"figure"}},
                 "compact":{"value":"$4.50/oz","detail":["Jun 1, 2026","Estimate","$9 for 1 each (2 oz)","not averaged"]},
                 "date":{"column":1,"day":"2026-06-01"},"muted":true,
                 "savedPrices":[{"id":"PRC-1001","label":"Estimate · $9 for 1 each","estimated":true}]},
                {"id":"EXP-2001","ref":{"entity":"expense","id":"EXP-2001"},
                 "cells":["Synthetic Bulk Bins","Apr 10, 2026","Paid, also seen","$6.00","⅛ lb","$3/oz"],
                 "presentation":{
                   "0":{"kind":"records","records":[{"label":"Synthetic Bulk Bins","ref":{"entity":"vendor","id":"VEN-2001"}}]},
                   "2":{"kind":"records","records":[
                     {"label":"Paid","ref":{"entity":"expense","id":"EXP-2001"}},
                     {"label":"Seen","ref":{"entity":"price","id":"PRC-2001"}}]},
                   "3":{"kind":"figure"},"5":{"kind":"figure"}},
                 "compact":{"value":"$3/oz","detail":["Apr 10, 2026","Paid, also seen","$6 for ⅛ lb"]},
                 "date":{"column":1,"day":"2026-04-10"},
                 "savedPrices":[{"id":"PRC-2001","label":"Seen · $48 for 1 lb","estimated":false}]},
                {"id":"PRC-3001","ref":{"entity":"price","id":"PRC-3001"},
                 "cells":["No seller","Feb 2, 2026","Seen","$3.00","1 bunch","$3/bunch · not averaged"],
                 "presentation":{
                   "0":{"kind":"records","records":[]},
                   "2":{"kind":"records","records":[{"label":"Seen","ref":{"entity":"price","id":"PRC-3001"}}]},
                   "3":{"kind":"figure"},"5":{"kind":"figure"}},
                 "compact":{"value":"$3/bunch","detail":["Feb 2, 2026","Seen","$3 for 1 bunch","not averaged"]},
                 "date":{"column":1,"day":"2026-02-02"},"muted":true,
                 "savedPrices":[{"id":"PRC-3001","label":"Seen · $3 for 1 bunch","estimated":false}]},
                {"id":"EXP-4001","ref":{"entity":"expense","id":"EXP-4001"},
                 "cells":["No seller","May 1, 2025","Paid","$12.00","3 each · 2 oz each","$2/oz"],
                 "presentation":{
                   "0":{"kind":"records","records":[]},
                   "2":{"kind":"records","records":[{"label":"Paid","ref":{"entity":"expense","id":"EXP-4001"}}]},
                   "3":{"kind":"figure"},"5":{"kind":"figure"}},
                 "compact":{"value":"$2/oz","detail":["May 1, 2025","Paid","$12 for 3 each (2 oz each)"]},
                 "date":{"column":1,"day":"2025-05-01"}},
                {"id":"EXP-5001","ref":{"entity":"expense","id":"EXP-5001"},
                 "cells":["No seller","Mar 1, 2025","From a kit","$4.00","1 each · 2 oz","$2/oz"],
                 "presentation":{
                   "0":{"kind":"records","records":[]},
                   "2":{"kind":"records","records":[{"label":"From a kit","ref":{"entity":"expense","id":"EXP-5001"}}]},
                   "3":{"kind":"figure"},"5":{"kind":"figure"}},
                 "compact":{"value":"$2/oz","detail":["Mar 1, 2025","From a kit","$4 for 1 each (2 oz)"]},
                 "date":{"column":1,"day":"2025-03-01"}}
              ],
              "footer":{"label":"Average of 3","value":"$2.33/oz"},
              "empty":"None yet.","holdsRows":true}]}
            """#
        let decoded = try JSONDecoder.cubby().decode(EntityReportOut.self, from: Data(productJSON.utf8))
        guard case .table(let table) = ReportPresentation(decoded).blocks.first else {
            Issue.record("Expected table")
            return
        }
        #expect(table.rows.count == 5)
        #expect(table.rows.map(\.muted) == [true, false, true, false, false])
        #expect(
            table.rows.map { $0.savedPrices.map(\.id) } == [["PRC-1001"], ["PRC-2001"], ["PRC-3001"], [], []])
        #expect(
            table.rows.map { $0.date?.day } == [
                "2026-06-01", "2026-04-10", "2026-02-02", "2025-05-01", "2025-03-01",
            ])
        #expect(table.footer == .init(label: "Average of 3", value: "$2.33/oz"))

        let serviceJSON = #"""
            {"blocks":[{"kind":"table","columns":["Seller","Date","Type","Price","For"],
              "rows":[
                {"id":"PRC-9001","ref":{"entity":"price","id":"PRC-9001"},
                 "cells":["Synthetic Plumber","Apr 10, 2026","Seen","$120.00","1 each"],
                 "presentation":{
                   "0":{"kind":"records","records":[{"label":"Synthetic Plumber","ref":{"entity":"vendor","id":"VEN-9001"}}]},
                   "2":{"kind":"records","records":[{"label":"Seen","ref":{"entity":"price","id":"PRC-9001"}}]},
                   "3":{"kind":"figure"}},
                 "compact":{"value":"$120.00","detail":["Apr 10, 2026","Seen","for 1 each"]},
                 "date":{"column":1,"day":"2026-04-10"},
                 "savedPrices":[{"id":"PRC-9001","label":"Seen · $120 for 1 each","estimated":false}]}
              ],
              "empty":"None yet.","holdsRows":true}]}
            """#
        let serviceDecoded = try JSONDecoder.cubby().decode(
            EntityReportOut.self, from: Data(serviceJSON.utf8))
        guard case .table(let serviceTable) = ReportPresentation(serviceDecoded).blocks.first else {
            Issue.record("Expected service table")
            return
        }
        #expect(serviceTable.columns.count == 5)
        #expect(serviceTable.footer == nil)
        #expect(serviceTable.rows.first?.muted == false)
        #expect(serviceTable.rows.first?.savedPrices.first?.id == "PRC-9001")
        #expect(
            serviceTable.rows.first?.compactDetailSegments == [
                .relativeDate(day: "2026-04-10"), .text("Seen"), .text("for 1 each"),
            ])
    }

    @Test func wideRowAccessibilitySummaryIncludesSellerDatePriceAndNotAveraged() throws {
        let value: JSONValue = [
            "blocks": [
                [
                    "kind": "table",
                    "columns": ["Seller", "Date", "Type", "Price", "For", "Unit price"],
                    "holdsRows": true,
                    "rows": [
                        [
                            "id": "PRC-1111",
                            "cells": [
                                "No seller", "Jun 1, 2026", "Estimate", "$9.00", "1 each · 2 oz",
                                "$4.50/oz · not averaged",
                            ],
                            "presentation": [
                                "0": ["kind": "records", "records": []],
                                "2": [
                                    "kind": "records",
                                    "records": [
                                        ["label": "Estimate", "ref": ["entity": "price", "id": "PRC-1111"]]
                                    ],
                                ],
                                "3": ["kind": "figure"],
                                "5": ["kind": "figure"],
                            ],
                            "date": ["column": 1, "day": "2026-06-01"],
                            "muted": true,
                        ],
                        [
                            "id": "EXP-2222",
                            "cells": ["Spice Market", "Apr 10, 2026", "Paid", "$6.00", "⅛ lb", "$3/oz"],
                            "presentation": [
                                "0": [
                                    "kind": "records",
                                    "records": [
                                        [
                                            "label": "Spice Market",
                                            "ref": ["entity": "vendor", "id": "VEN-2222"],
                                        ]
                                    ],
                                ],
                                "2": [
                                    "kind": "records",
                                    "records": [
                                        ["label": "Paid", "ref": ["entity": "expense", "id": "EXP-2222"]]
                                    ],
                                ],
                                "3": ["kind": "figure"],
                                "5": ["kind": "figure"],
                            ],
                            "date": ["column": 1, "day": "2026-04-10"],
                        ],
                        [
                            "id": "PRC-3333",
                            "cells": ["Corner Shop", "Feb 2, 2026", "Seen", "$3.00", "1 bunch", "$3/bunch"],
                            "muted": true,
                        ],
                    ],
                ]
            ]
        ]
        guard
            case .table(let table) = ReportPresentation(try value.decoded() as EntityReportOut).blocks.first
        else {
            Issue.record("Expected table")
            return
        }

        // Muted estimate row with "· not averaged" includes seller, date, price and "not averaged" once.
        #expect(
            table.rows[0].accessibilitySummary
                == "No seller, Jun 1, 2026, Estimate, $9.00, 1 each, 2 oz, $4.50/oz, not averaged")
        #expect(!table.rows[0].hasRecordLinks(at: 0))
        #expect(!table.rows[0].hasRecordLinks(at: 1))
        #expect(table.rows[0].hasRecordLinks(at: 2))
        #expect(!table.rows[0].hasRecordLinks(at: 3))

        // Averaged row reads seller, date, type, price, for, unit price without "not averaged".
        #expect(table.rows[1].accessibilitySummary == "Spice Market, Apr 10, 2026, Paid, $6.00, ⅛ lb, $3/oz")
        #expect(table.rows[1].hasRecordLinks(at: 0))
        #expect(table.rows[1].hasRecordLinks(at: 2))
        #expect(!table.rows[1].hasRecordLinks(at: 5))

        // Muted row whose cells omit "not averaged" still appends "not averaged" to its spoken summary.
        #expect(
            table.rows[2].accessibilitySummary
                == "Corner Shop, Feb 2, 2026, Seen, $3.00, 1 bunch, $3/bunch, not averaged")
    }
}

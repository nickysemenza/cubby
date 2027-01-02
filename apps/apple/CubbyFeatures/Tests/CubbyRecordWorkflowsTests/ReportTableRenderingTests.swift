import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyTestSupport
import Foundation
import SwiftUI
import Synchronization
import Testing

@testable import CubbyRecordWorkflows

private typealias PriceActionStub = StubURLProtocol<ReportTableRenderingTests>

@Suite("Report table rendering", .serialized)
@MainActor
struct ReportTableRenderingTests {
    private static func report(
        footer: Bool = true, isList: Bool = true, includeEnhancedFields: Bool = false
    ) throws -> ReportPresentation {
        let rows: [JSONValue] = (0..<12).map { index in
            var row: [String: JSONValue] = [
                "id": .string("row-\(index)"),
                "cells": [
                    "Synthetic Spice Market", "Apr 10, 2026", "Paid", "$6.00", "1 each · 2 oz",
                    index == 0 && includeEnhancedFields ? "$3/oz · not averaged" : "$3/oz",
                ],
                "ref": ["entity": "expense", "id": "EXP-2345"],
                "presentation": [
                    "0": [
                        "kind": "records",
                        "records": [
                            [
                                "label": "Synthetic Spice Market",
                                "ref": ["entity": "vendor", "id": "VEN-2345"],
                            ]
                        ],
                    ],
                    "5": ["kind": "figure"],
                ],
                "compact": [
                    "value": "$3/oz", "detail": ["Apr 10, 2026", "Paid", "$6 for 1 each (2 oz)"],
                ],
            ]
            if includeEnhancedFields {
                row["date"] = ["column": 1, "day": "2026-04-10"]
                row["muted"] = .bool(index == 0)
                if index < 2 {
                    row["savedPrices"] = [
                        [
                            "id": .string("PRC-234\(index)"), "label": "Seen · $6.00",
                            "estimated": .bool(index == 0),
                        ]
                    ]
                }
            }
            return .object(row)
        }
        var table: [String: JSONValue] = [
            "kind": "table",
            "columns": ["Seller", "Date", "Type", "Price", "For", "Unit price"],
            "rows": .array(rows), "holdsRows": .bool(isList),
        ]
        if footer { table["footer"] = ["label": "Average of 12", "value": "$3/oz"] }
        let value: JSONValue = ["blocks": [.object(table)]]
        return ReportPresentation(try value.decoded() as EntityReportOut)
    }

    private static func height(
        _ report: ReportPresentation, limit: Int? = nil, width: CGFloat = 375,
        sizeClass: UserInterfaceSizeClass = .compact, scheme: ColorScheme = .light
    ) throws -> Int {
        let view = ReportBlocksView(report: report, rowLimit: limit, onShowAll: {})
            .padding(CubbyTokens.Space.md)
            .frame(width: width)
            .background(CubbyTokens.surface)
            .environment(AppModel.preview(signedIn: true))
            .environment(\.horizontalSizeClass, sizeClass)
            .environment(\.colorScheme, scheme)
        return try #require(ImageRenderer(content: view).cgImage).height
    }

    private static func makeAppModel() -> AppModel {
        AppModel.preview(signedIn: true, protocolClass: PriceActionStub.self)
    }

    @Test func aNarrowListDrawsTwoLineRowsItsFooterAndHeldRows() throws {
        let list = try Self.height(try Self.report())
        #expect(list > (try Self.height(try Self.report(footer: false))))
        // The overview draws fewer rows and still closes with the footer.
        #expect(try Self.height(try Self.report(), limit: 6) < list)
    }

    @Test func aWideListDrawsColumnsOnlyWhereTheyFit() throws {
        let narrow = try Self.height(try Self.report())
        let wide = try Self.height(try Self.report(), width: 900, sizeClass: .regular)
        #expect(wide != narrow)
        // Too narrow for one line of each column, so the rows return.
        #expect(try Self.height(try Self.report(), sizeClass: .regular) == narrow)
    }

    @Test func enhancedRowsWithRelativeDateMutedAndMenusRenderInLightAndDark() throws {
        let legacyGrid = try Self.height(try Self.report(), width: 900, sizeClass: .regular)
        let enhancedGridLight = try Self.height(
            try Self.report(includeEnhancedFields: true), width: 900, sizeClass: .regular, scheme: .light)
        let enhancedGridDark = try Self.height(
            try Self.report(includeEnhancedFields: true), width: 900, sizeClass: .regular, scheme: .dark)
        // Relative dates stacked under dates grow the grid row height over a legacy single-line table.
        #expect(enhancedGridLight > legacyGrid)
        #expect(enhancedGridDark == enhancedGridLight)

        let compactLight = try Self.height(
            try Self.report(includeEnhancedFields: true), width: 375, sizeClass: .compact, scheme: .light)
        let compactDark = try Self.height(
            try Self.report(includeEnhancedFields: true), width: 375, sizeClass: .compact, scheme: .dark)
        #expect(compactLight > 0)
        #expect(compactDark == compactLight)
    }

    @Test func compactTablesReserveMenuWidthOnlyWhenAnyRowHasSavedPrices() throws {
        func twoRowTable(firstHasMenu: Bool) throws -> ReportPresentation {
            var firstRow: [String: JSONValue] = [
                "id": "r0",
                "cells": ["Spice Market", "$3/oz"],
                "compact": ["value": "$3/oz", "detail": ["Seen"]],
            ]
            if firstHasMenu {
                firstRow["savedPrices"] = [
                    ["id": "PRC-2345", "label": "Seen · $6.00", "estimated": false]
                ]
            }
            let secondRow: [String: JSONValue] = [
                "id": "r1",
                "cells": ["Corner Market Bulk Spice Co.", "$2.50/oz"],
                "compact": ["value": "$2.50/oz", "detail": ["Paid"]],
            ]
            let payload: JSONValue = [
                "blocks": [
                    [
                        "kind": "table",
                        "columns": ["Seller", "Unit price"],
                        "holdsRows": true,
                        "rows": [.object(firstRow), .object(secondRow)],
                        "footer": ["label": "Average of 12 saved prices", "value": "$2.75/oz"],
                    ]
                ]
            ]
            return ReportPresentation(try payload.decoded() as EntityReportOut)
        }

        // At a tight width where reserving the menu column forces the menu-less row / footer to wrap,
        // tables with savedPrices grow taller while tables without savedPrices keep their full width.
        let withoutMenus = try Self.height(
            try twoRowTable(firstHasMenu: false), width: 250, sizeClass: .compact)
        let withMenus = try Self.height(
            try twoRowTable(firstHasMenu: true), width: 250, sizeClass: .compact)
        #expect(withMenus > withoutMenus)
    }

    @Test func savedPriceMenuLabelsIconsAndGroupingMatchState() throws {
        let real = ReportPresentation.Table.SavedPrice(
            id: "PRC-2345", label: "Seen · $6.00", estimated: false)
        let estimate = ReportPresentation.Table.SavedPrice(
            id: "PRC-2346", label: "Estimate · $9.00", estimated: true)

        #expect(ReportSavedPriceActions.toggleLabel(for: real) == "Mark as estimate")
        #expect(ReportSavedPriceActions.toggleIcon(for: real) == .adjust)
        #expect(ReportSavedPriceActions.toggleLabel(for: estimate) == "Mark as a real price")
        #expect(ReportSavedPriceActions.toggleIcon(for: estimate) == .verified)

        let singlePayload: JSONValue = [
            "blocks": [
                [
                    "kind": "table", "columns": ["Seller"],
                    "rows": [
                        [
                            "id": "r1", "cells": ["Spice Market"],
                            "savedPrices": [["id": "PRC-2345", "label": "Seen · $6.00", "estimated": false]],
                        ],
                        [
                            "id": "r2", "cells": ["Spice Market"],
                            "savedPrices": [
                                ["id": "PRC-2345", "label": "Seen · $6.00", "estimated": false],
                                ["id": "PRC-2346", "label": "Estimate · $9.00", "estimated": true],
                            ],
                        ],
                    ],
                ]
            ]
        ]
        guard
            case .table(let table) = ReportPresentation(try singlePayload.decoded() as EntityReportOut).blocks
                .first
        else {
            Issue.record("Expected table")
            return
        }
        #expect(ReportSavedPriceActions.actionPrefix(for: real, in: table.rows[0]) == "")
        #expect(ReportSavedPriceActions.actionPrefix(for: real, in: table.rows[1]) == "Seen · $6.00: ")
        #expect(
            ReportSavedPriceActions.actionPrefix(for: estimate, in: table.rows[1]) == "Estimate · $9.00: ")
    }

    @Test func toggleEstimateWritesExplicitOppositeBooleanAndNotifiesPriceDependents() async throws {
        let requests = Mutex<[[String: JSONValue]]>([])
        _ = PriceActionStub.session(parking: false)
        PriceActionStub.handler.withLock { handler in
            handler = { request in
                guard request.url?.path == "/api/operations/entity.mutate" else {
                    return (200, Data("{}".utf8))
                }
                requests.withLock { $0.append(StubNetworking.operationFields(of: request)) }
                return (
                    200,
                    Data(
                        #"{"action":"update","entity":"price","item":{"id":"PRC-2345"},"sideEffects":{}}"#
                            .utf8)
                )
            }
        }
        let appModel = Self.makeAppModel()
        let actions = ReportSavedPriceActions()
        let dependents = HeroActionRunner.priceDependentKeys

        let revisionsBefore = Dictionary(
            uniqueKeysWithValues: dependents.map { ($0, appModel.entityRevision(of: [$0])) })

        let real = ReportPresentation.Table.SavedPrice(
            id: "PRC-2345", label: "Seen · $6.00", estimated: false)
        let flippedToEstimate = await actions.performToggleEstimate(real, appModel: appModel)
        #expect(flippedToEstimate)
        for key in dependents {
            #expect(appModel.entityRevision(of: [key]) > (revisionsBefore[key] ?? 0), "\(key)")
        }

        let first = try #require(requests.withLock { $0.first })
        #expect(first["action"] == "update")
        #expect(first["entity"] == "price")
        #expect(first["id"] == "PRC-2345")
        #expect(first["data"] == ["estimated": true])

        let revisionsAfterFirst = Dictionary(
            uniqueKeysWithValues: dependents.map { ($0, appModel.entityRevision(of: [$0])) })
        let estimate = ReportPresentation.Table.SavedPrice(
            id: "PRC-2345", label: "Estimate · $6.00", estimated: true)
        let flippedToReal = await actions.performToggleEstimate(estimate, appModel: appModel)
        #expect(flippedToReal)
        for key in dependents {
            #expect(appModel.entityRevision(of: [key]) > (revisionsAfterFirst[key] ?? 0), "\(key)")
        }

        let second = try #require(requests.withLock { $0.last })
        #expect(second["data"] == ["estimated": false])
    }

    @Test func editAndDeleteActionsNotifyAllPriceDependentEntities() async throws {
        let requests = Mutex<[[String: JSONValue]]>([])
        _ = PriceActionStub.session(parking: false)
        PriceActionStub.handler.withLock { handler in
            handler = { request in
                guard request.url?.path == "/api/operations/entity.mutate" else {
                    return (200, Data("{}".utf8))
                }
                requests.withLock { $0.append(StubNetworking.operationFields(of: request)) }
                return (
                    200,
                    Data(
                        #"{"action":"delete","entity":"price","deletedReferences":[],"affectedEdges":[],"sideEffects":{}}"#
                            .utf8)
                )
            }
        }
        let appModel = Self.makeAppModel()
        let actions = ReportSavedPriceActions()
        let target = ReportPresentation.Table.SavedPrice(
            id: "PRC-2345", label: "Seen · $6.00", estimated: false)
        let dependents = HeroActionRunner.priceDependentKeys

        // Edit opens EntityEditorSheet for the exact Price shortcode and saving notifies every
        // price-dependent entity (including meal, recipe, inventory, location, ingredient, wishlistItem).
        actions.edit(target)
        #expect(actions.editing == .init(id: "PRC-2345"))
        let beforeEditSave = Dictionary(
            uniqueKeysWithValues: dependents.map { ($0, appModel.entityRevision(of: [$0])) })
        EntityEditorSheet.recordSavedMutation(for: EntityCatalog[.price], in: appModel)
        for key in dependents {
            #expect(appModel.entityRevision(of: [key]) > (beforeEditSave[key] ?? 0), "\(key)")
        }

        // Delete stages RecordActionPresenter confirmation before sending any request.
        actions.delete(target, appModel: appModel)
        let confirmation = try #require(actions.presenter.confirmation)
        #expect(confirmation.row.id == "PRC-2345")
        #expect(confirmation.row.title == "Seen · $6.00")
        #expect(requests.withLock { $0.isEmpty })

        // Confirming delete executes the delete and notifies every price-dependent entity.
        let beforeDelete = Dictionary(
            uniqueKeysWithValues: dependents.map { ($0, appModel.entityRevision(of: [$0])) })
        await withCheckedContinuation { continuation in
            actions.presenter.run(
                confirmation.plan, row: confirmation.row, appModel: appModel, confirmed: true
            ) { _, _ in
                continuation.resume()
            }
        }
        for key in dependents {
            #expect(appModel.entityRevision(of: [key]) > (beforeDelete[key] ?? 0), "\(key)")
        }
        let sent = try #require(requests.withLock { $0.first })
        #expect(sent == ["action": "delete", "entity": "price", "ids": ["PRC-2345"]])
    }

    @Test func deleteAndEditDoNothingWhileToggleIsRunningAndAccessibilityActionsOmitThem() async throws {
        let gate = Gate()
        let requests = Mutex<[[String: JSONValue]]>([])
        _ = PriceActionStub.session(parking: true)
        defer { _ = PriceActionStub.session(parking: false) }
        PriceActionStub.handler.withLock { handler in
            handler = { request in
                guard request.url?.path == "/api/operations/entity.mutate" else {
                    return (200, Data("{}".utf8))
                }
                requests.withLock { $0.append(StubNetworking.operationFields(of: request)) }
                gate.holdBlocking()
                return (
                    200,
                    Data(
                        #"{"action":"update","entity":"price","item":{"id":"PRC-2345"},"sideEffects":{}}"#
                            .utf8)
                )
            }
        }
        let appModel = Self.makeAppModel()
        let actions = ReportSavedPriceActions()
        let target = ReportPresentation.Table.SavedPrice(
            id: "PRC-2345", label: "Seen · $6.00", estimated: false)

        let rowPayload: JSONValue = [
            "blocks": [
                [
                    "kind": "table",
                    "columns": ["Seller"],
                    "rows": [
                        [
                            "id": "PRC-2345",
                            "cells": ["Spice Market"],
                            "savedPrices": [
                                ["id": "PRC-2345", "label": "Seen · $6.00", "estimated": false]
                            ],
                        ]
                    ],
                ]
            ]
        ]
        guard
            case .table(let table) = ReportPresentation(try rowPayload.decoded() as EntityReportOut).blocks
                .first,
            let row = table.rows.first
        else {
            Issue.record("Expected table row")
            return
        }

        // Idle accessibility actions expose Edit, Toggle, Copy Code and Delete.
        #expect(
            ReportSavedPriceActions.accessibilityActions(for: row, isBusy: false).map(\.title) == [
                "Edit", "Mark as estimate", "Copy Code", "Delete",
            ])

        // Start a toggle and wait until its request is parked in flight.
        let toggleTask = Task { await actions.performToggleEstimate(target, appModel: appModel) }
        await gate.arrivals(1)
        #expect(actions.isBusy)

        // While busy, delete, edit and another toggle do nothing, and VoiceOver omits mutating actions.
        actions.delete(target, appModel: appModel)
        actions.edit(target)
        actions.toggleEstimate(target, appModel: appModel)
        #expect(actions.presenter.confirmation == nil)
        #expect(actions.editing == nil)
        #expect(requests.withLock { $0.count } == 1)
        #expect(
            ReportSavedPriceActions.accessibilityActions(for: row, isBusy: actions.isBusy).map(\.title)
                == ["Copy Code"])

        // Releasing the toggle completes cleanly and clears busy state.
        gate.release(1)
        let succeeded = await toggleTask.value
        #expect(succeeded)
        #expect(!actions.isBusy)
    }

    @Test func clearingActionNoticeDoesNotTriggerEntityMutation() {
        #expect(!ReportDetailSlot.shouldRecordMutation(forActionNotice: nil))
        #expect(ReportDetailSlot.shouldRecordMutation(forActionNotice: "Updated"))
    }
}

import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI
import Testing

@testable import CubbyRecordWorkflows

@Suite("Report table rendering")
@MainActor
struct ReportTableRenderingTests {
    private static func report(footer: Bool = true, isList: Bool = true) throws -> ReportPresentation {
        let rows: [JSONValue] = (0..<12).map { index in
            [
                "id": .string("row-\(index)"),
                "cells": [
                    "Synthetic Spice Market", "Apr 10, 2026", "Paid", "$6.00", "1 each · 2 oz", "$3/oz",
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
        sizeClass: UserInterfaceSizeClass = .compact
    ) throws -> Int {
        let view = ReportBlocksView(report: report, rowLimit: limit, onShowAll: {})
            .padding(CubbyTokens.Space.md)
            .frame(width: width)
            .background(CubbyTokens.surface)
            .environment(AppModel.preview(signedIn: true))
            .environment(\.horizontalSizeClass, sizeClass)
        return try #require(ImageRenderer(content: view).cgImage).height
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
}

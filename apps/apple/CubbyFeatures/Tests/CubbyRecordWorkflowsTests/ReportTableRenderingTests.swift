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
    private static func report(footer: Bool, folded: Bool) throws -> ReportPresentation {
        let rows: [JSONValue] = (0..<12).map { index in
            var row: [String: JSONValue] = [
                "id": .string("row-\(index)"),
                "cells": [
                    "Synthetic Spice Market", "Apr 10, 2026", "Paid", "$6", "1 each · 2 oz", "$3/oz",
                ],
                "ref": ["entity": "expense", "id": "EXP-2345"],
            ]
            if folded, index == 0 {
                row["related"] = [
                    ["label": "Also seen", "ref": ["entity": "price", "id": "PRC-2345"]]
                ]
            }
            return .object(row)
        }
        var table: [String: JSONValue] = [
            "kind": "table",
            "columns": ["Seller", "Date", "Type", "Price", "For", "Unit price"],
            "rows": .array(rows), "holdsRows": true,
        ]
        if footer { table["footer"] = ["label": "Average of 12", "value": "$3/oz"] }
        let value: JSONValue = ["blocks": [.object(table)]]
        return ReportPresentation(try value.decoded() as EntityReportOut)
    }

    private static func height(
        _ report: ReportPresentation, limit: Int? = nil, scheme: ColorScheme = .light
    ) throws -> Int {
        let view = ReportBlocksView(report: report, rowLimit: limit, onShowAll: {})
            .padding(CubbyTokens.Space.md)
            .frame(width: 375)
            .background(CubbyTokens.surface)
            .environment(AppModel.preview(signedIn: true))
            .environment(\.colorScheme, scheme)
        return try #require(ImageRenderer(content: view).cgImage).height
    }

    @Test func drawsTheFooterFoldedRecordsAndHeldRows() throws {
        let plain = try Self.height(try Self.report(footer: false, folded: false))
        let footer = try Self.height(try Self.report(footer: true, folded: false))
        let folded = try Self.height(try Self.report(footer: true, folded: true))
        #expect(footer > plain)
        #expect(folded > footer)
        // The overview draws fewer rows and still closes with the footer.
        let held = try Self.height(try Self.report(footer: true, folded: true), limit: 6)
        #expect(held < folded)
    }
}

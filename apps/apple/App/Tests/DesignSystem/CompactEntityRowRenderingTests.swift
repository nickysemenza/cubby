import SwiftUI
import Testing

@testable import Cubby
@testable import CubbyDesignSystem

@Suite("Record row geometry")
@MainActor
struct CompactEntityRowRenderingTests {
    // A higher-priority identity column can starve the status/date rail of width,
    // turning its wrapped text into hundreds of points of blank-looking row height.
    @Test(arguments: [CGFloat(320), CGFloat(640)])
    func statusAndDateRailKeepsRowsCompact(width: CGFloat) throws {
        let row = CompactEntityRow(title: "Background", symbol: "arrow.triangle.2.circlepath") {
            Text("Background · AI Gateway")
        } rail: {
            Text("Completed")
            DateDisplay("2026-10-13T12:00:00Z")
        }
        .frame(width: width)
        .environment(\.dynamicTypeSize, .large)

        let renderer = ImageRenderer(content: row)
        let image = try #require(renderer.cgImage)
        #expect(image.height >= Int(RecordRowMetrics.minHeight))
        #expect(image.height < 80)
    }

    /// Narrow relation rows (inside grouped detail cards) keep compact trailing rails side-by-side
    /// without stacking below the title.
    @Test func narrowContainerKeepsCompactRailInline() throws {
        let row = CompactEntityRow(title: "Replace furnace air filter", symbol: "checkmark.circle") {
            Text("HVAC")
        } rail: {
            RecordRailColumns(cells: [
                RecordRailCell(id: "due", label: "Due", value: "Oct 15", sub: nil)
            ])
        }
        .frame(width: 240)
        .environment(\.dynamicTypeSize, .large)

        let image = try #require(ImageRenderer(content: row).cgImage)
        #expect(image.height >= Int(RecordRowMetrics.minHeight))
        #expect(image.height < 70)
    }

    /// Empty rail cells must collapse completely rather than reserving dead width or stacking "—"
    /// below the title in narrow detail containers.
    @Test func emptyRailCellsReserveNoSpaceOrHeight() throws {
        let emptyRail = CompactEntityRow(title: "Replace furnace air filter", symbol: "checkmark.circle") {
            Text("Done")
        } rail: {
            RecordRailColumns(cells: [
                RecordRailCell(id: "due", label: "Due", value: nil, sub: nil)
            ])
        }
        .frame(width: 240)
        .environment(\.dynamicTypeSize, .large)

        let noRail = CompactEntityRow(title: "Replace furnace air filter", symbol: "checkmark.circle") {
            Text("Done")
        }
        .frame(width: 240)
        .environment(\.dynamicTypeSize, .large)

        let emptyHeight = try #require(ImageRenderer(content: emptyRail).cgImage).height
        let plainHeight = try #require(ImageRenderer(content: noRail).cgImage).height
        #expect(emptyHeight == plainHeight)
        #expect(emptyHeight < 70)
    }

    /// A single populated trailing cell beside an empty first cell stays on one band without
    /// reserving width for the missing column.
    @Test func sparseTwoColumnRailOmitsMissingColumn() throws {
        let sparse = CompactEntityRow(
            title: "Silicone Roasting Racks - 2 Pack - Black", symbol: "shippingbox"
        ) {
            Text("Needs data · Cookware & bakeware")
        } rail: {
            RecordRailColumns(cells: [
                RecordRailCell(id: "onHandUnits", label: "On hand", value: nil, sub: nil),
                RecordRailCell(id: "expenseTotal", label: "Spent", value: "$25.50", sub: "Nov 29"),
            ])
        }
        .frame(width: 340)
        .environment(\.dynamicTypeSize, .large)

        let single = CompactEntityRow(
            title: "Silicone Roasting Racks - 2 Pack - Black", symbol: "shippingbox"
        ) {
            Text("Needs data · Cookware & bakeware")
        } rail: {
            RecordRailColumns(cells: [
                RecordRailCell(id: "expenseTotal", label: "Spent", value: "$25.50", sub: "Nov 29")
            ])
        }
        .frame(width: 340)
        .environment(\.dynamicTypeSize, .large)

        let sparseImage = try #require(ImageRenderer(content: sparse).cgImage)
        let singleImage = try #require(ImageRenderer(content: single).cgImage)
        #expect(sparseImage.height == singleImage.height)
    }

    @Test func accessibilitySizeShowsWrappedContext() throws {
        func height(width: CGFloat) throws -> Int {
            let row = CompactEntityRow(title: "Workshop drill", symbol: "wrench") {
                Text(
                    "Garage shelf · Upper cabinet · Household tools · Long handled garden tools · Repair supplies"
                )
            } rail: {
                Text("Available")
            }
            .frame(width: width)
            .environment(\.dynamicTypeSize, .accessibility3)
            return try #require(ImageRenderer(content: row).cgImage).height
        }
        // macOS keeps its platform font metrics when Dynamic Type is set. Wrapping must
        // still grow the row as its available width shrinks, on either platform.
        #expect(try height(width: 320) > height(width: 640))
    }
}

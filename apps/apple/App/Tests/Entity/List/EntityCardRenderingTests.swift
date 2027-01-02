import CubbyKit
import Foundation
import SwiftUI
import Testing

@testable import Cubby
@testable import CubbyDesignSystem
@testable import CubbyRecordLists
@testable import CubbyRecordUI

@Suite("Entity card rendering")
@MainActor
struct EntityCardRenderingTests {
    @Test func shelfSubtitleUsesDeclaredFieldsInsteadOfTheRowCaption() throws {
        let descriptor = EntityCatalog[.purchase]
        let row = try #require(
            descriptor.row(from: [
                "id": "PUR-2345", "displayName": "Synthetic purchase",
                "vendorId": "VEN-2345", "vendorName": "Synthetic supplier",
                "displayLabel": "Replacement parts",
            ]))
        let shelf = EntityShelfView(descriptor: descriptor, rows: [row])
        let facts = shelf.subtitleFacts(for: row)

        #expect(facts.map(\.id) == descriptor.presentation.shelfSubtitle)
        #expect(facts.map(\.value) == ["Synthetic supplier", "Replacement parts"])
    }

    /// Mac table columns size from the declared `display.width` bucket; an undeclared field takes
    /// `md` and the title column `lg`.
    @Test func tableColumnWidthsFollowTheDeclaredBucket() throws {
        let widths = ["xs", "sm", "md", "lg", "xl"].map { bucket in
            let width = EntityTableColumnWidth(bucket: bucket)
            return [width.min, width.ideal, width.max]
        }
        #expect(
            widths == [[48, 64, 88], [80, 104, 140], [120, 160, 240], [180, 240, 400], [240, 320, 600]])
        #expect(EntityTableColumnWidth(bucket: nil) == EntityTableColumnWidth(bucket: "md"))
        #expect(EntityTableColumnWidth.title == EntityTableColumnWidth(bucket: "lg"))

        let notes = try #require(EntityCatalog[.product].field("notes"))
        #expect(notes.width == "xl")
        #expect(EntityTableColumnWidth(notes) == EntityTableColumnWidth(bucket: "xl"))
    }

    /// Long titles truncate to the same two lines. The cell supplies a minimum height
    /// and preserves the natural height of taller content.
    @Test func tableTitleCellIsATwoLineFigure() throws {
        func height(_ view: some View) throws -> Int {
            let renderer = ImageRenderer(content: view.frame(width: 180))
            renderer.scale = 2
            return try #require(renderer.cgImage).height
        }
        let short = EntityTableTitleCell(
            title: "Skillet", subtitle: "Kitchen", imageURL: nil, symbol: .item, emoji: nil,
            shortcode: "INV-4K7M", domain: .pantry)
        let long = EntityTableTitleCell(
            title: "Extra-Long Household Inventory Record Name for Layout Review",
            subtitle: "Pantry shelf · extended descriptive caption", imageURL: nil,
            symbol: .item, emoji: nil, shortcode: "INV-9Q2W", domain: .pantry)
        let naturalHeight = try height(long)
        let minimumHeight = Int(EntityTableLayout.cellContentHeight * 2)
        #expect(try height(short) == naturalHeight)
        #expect(try height(long.entityTableCell()) == max(naturalHeight, minimumHeight))
        #expect(try height(Color.clear.frame(height: 1).entityTableCell()) == minimumHeight)
        #expect(try height(Color.clear.frame(height: 60).entityTableCell()) == 120)
    }
}

import CubbyDesignSystem
import CubbyKit
@testable import CubbyRecordUI
import Foundation
import Testing

@Suite("Purchase row rail")
struct PurchaseRowRailTests {
    @Test func mobileTrailingDoesNotReplaceBookedExpenseRail() throws {
        let mobile = try JSONDecoder().decode(
            NativeListPresentation.Mobile.self,
            from: Data(#"{"title":[],"subtitle":[],"meta":[],"trailing":["statedTotal"]}"#.utf8))
        let row = EntityRow(
            id: "PUR-2345", title: "Fixture", subtitle: nil, imageURL: nil,
            raw: ["id": "PUR-2345", "statedTotal": 40, "expenseTotal": 35])
        let layout = EntityRowView(key: .purchase, row: row, mobile: mobile).layout
        #expect(layout.rail.first?.id == "expenseTotal")
        #expect(layout.rail.first?.value?.contains("35") == true)
        #expect(layout.trailingValue == nil)
    }
}

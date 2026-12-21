import CubbyAPI
import Foundation
import Testing

@testable import CubbyKitWorkflows

struct CalendarCardTests {
    @Test func aSuggestedCategorySaysSo() throws {
        func text(_ extra: String) throws -> String? {
            let json = """
                {
                  "beneficiarySources": [], "projectNames": ["Synthetic shed"], "productCategories": [],
                  "parties": [],
                  "spendingCategories": [
                    { "id": "SPC-4K7M", "name": "Supplies", "emoji": null, "amount": 10\(extra) },
                    { "id": "SPC-7M4K", "name": "Services", "emoji": null, "amount": 5 }
                  ]
                }
                """
            return CalendarCard.spendingContextText(
                try JSONDecoder().decode(CalendarSpendingContext.self, from: Data(json.utf8)))
        }
        #expect(try text(#", "suggested": true"#) == "Supplies (AI suggestion) +1 · Synthetic shed")
        #expect(try text("") == "Supplies +1 · Synthetic shed")
    }
}

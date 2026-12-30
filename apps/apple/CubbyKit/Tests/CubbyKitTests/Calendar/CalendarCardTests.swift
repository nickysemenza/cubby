import CubbyAPI
import Foundation
import Testing

@testable import CubbyKitWorkflows

@Suite("Calendar card")
struct CalendarCardTests {
    private func card(_ wire: String) throws -> CalendarCard {
        let json = """
            {
              "kind": "event", "id": "fixture", "title": "Reading group",
              "startDate": "2026-12-14", "endDateExclusive": "2026-12-15",
              "interaction": "read-only", "allDay": true, "recurring": true,
              "startAt": null, "endAt": null, "timeZone": null, "location": "Town library",
              "htmlLink": null, "calendars": [], "memberIds": [], "shared": false\(wire)
            }
            """
        let item = try JSONDecoder().decode(CalendarRangeOutItemsItem.self, from: Data(json.utf8))
        return try #require(CalendarEntry(item)).card
    }

    @Test func readsTheServersWordsAndMapsItsIds() throws {
        func wiredCard(tone: String, icon: String) throws -> CalendarCard {
            try card(
                """
                , "card": {
                  "statusLabel": "Recurring", "context": "…4821", "contextFull": "TEST-4821",
                  "detail": "Tomorrow", "gap": "1 gap", "tentative": "future",
                  "money": { "text": "Delivered", "tone": "\(tone)", "icon": \(icon) }
                }
                """
            )
        }
        let known = try wiredCard(tone: "accent", icon: #""delivered""#)
        #expect(known.statusLabel == "Recurring")
        #expect(known.context == "…4821")
        #expect(known.contextFull == "TEST-4821")
        #expect(known.detail == "Tomorrow")
        #expect(known.gap == "1 gap")
        #expect(known.money == .init(text: "Delivered", tone: .accent, symbol: .check))
        // A tone or icon this build does not know still shows its words.
        let unknown = try wiredCard(tone: "sparkling", icon: #""confetti""#)
        #expect(unknown.money == .init(text: "Delivered", tone: .standard, symbol: nil))
    }

    @Test func aServerWithoutCardsLeavesTheWordsOut() throws {
        #expect(try card("") == CalendarCard())
    }

    @Test func aSyntheticEntryKeepsItsOwnWords() {
        let entry = CalendarEntry(
            key: "synthetic", kind: .purchase, title: "Synthetic shop", detail: "Synthetic aisle",
            start: 0, end: 1, amount: 12.5)
        #expect(entry.card.context == "Synthetic aisle")
        #expect(entry.card.money?.text == "$12.50")
    }
}

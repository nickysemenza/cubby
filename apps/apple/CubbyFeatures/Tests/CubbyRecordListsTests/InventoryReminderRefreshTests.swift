import CubbyKit
import Foundation
import Testing

@testable import CubbyRecordLists

struct InventoryReminderRefreshTests {
    @Test func refreshRejectsRemovalOfTheTagBeingEdited() throws {
        let tagged = try JSONDecoder().decode(
            InventoryShelfItem.self,
            from: Data(
                """
                {
                  "id": "INV-SAMPLE", "canEdit": true, "isPieceStock": true, "isApparel": false,
                  "productId": "PRD-SAMPLE", "version": "sample", "title": "Sample stock",
                  "category": null, "type": null, "maker": null, "size": null, "colorway": null,
                  "colorFamily": null, "secondaryColorFamily": null, "color": { "name": null, "families": [], "pattern": "unknown", "hexes": [], "from": null }, "cover": null,
                  "location": { "id": "LOC-SAMPLE", "name": "Example shelf" }, "owner": null,
                  "sharedImpact": { "otherOwners": [], "otherOwnerQuantity": 0 },
                  "quantity": 1, "unit": "each", "valuation": null, "productPrice": null,
                  "tagPresets": [], "hiddenTagPresets": [],
                  "productTags": [], "artists": [],
                  "care": { "groups": [{"tags":["Repair"],"quantity":1}], "notes": null, "reminders": [] }
                }
                """.utf8))
        let request = InventoryShelfEditorRequest(item: tagged, section: .reminder(tag: "Repair"))
        var untagged = tagged
        untagged.care.groups = []

        #expect(request.refreshBlocker(updated: tagged, splitQuantity: nil) == nil)
        #expect(request.refreshBlocker(updated: untagged, splitQuantity: nil) == .stockOrAccessChanged)
    }

    @Test func pendingTagsSurviveRefreshButCannotReplaceChangedStockOrTagGroups() {
        let previous = InventoryShelfMarkerSelection(
            groups: [.init(tags: ["Repair"], quantity: 1)], stock: 2)
        let draft = InventoryShelfMarkerSelection(
            groups: [.init(tags: ["Repair", "Review"], quantity: 1)], stock: 2)
        let changedStock = InventoryShelfMarkerSelection(groups: previous.groups, stock: 3)
        let changedTags = InventoryShelfMarkerSelection(
            groups: [.init(tags: ["Donate"], quantity: 1)], stock: 2)

        #expect(
            InventoryShelfEditorRequest.refreshedTags(
                draft: draft, previous: previous, latest: previous) == draft)
        #expect(
            InventoryShelfEditorRequest.refreshedTags(
                draft: draft, previous: previous, latest: previous, sameStock: false) == nil)
        #expect(
            InventoryShelfEditorRequest.refreshedTags(
                draft: draft, previous: previous, latest: changedStock) == nil)
        #expect(
            InventoryShelfEditorRequest.refreshedTags(
                draft: draft, previous: previous, latest: changedTags) == nil)
        #expect(
            InventoryShelfEditorRequest.refreshedTags(
                draft: previous, previous: previous, latest: changedTags) == changedTags)
    }
}

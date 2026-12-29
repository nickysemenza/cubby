#if os(iOS)
    import CubbyKit
    import Foundation
    import Testing

    @testable import CubbyRecordLists

    @MainActor
    struct WardrobeFlowTests {
        @Test func wearActionUsesTheWearersLocalDayAndExactVariantSelection() throws {
            let instant = try Date("2026-12-30T04:00:00Z", strategy: .iso8601)
            let pacific = try #require(TimeZone(identifier: "America/Los_Angeles"))
            let action = WardrobeWearAction(
                productIDs: ["PRD-1234", "PRD-3456", "PRD-1234"], date: instant, timeZone: pacific)
            let relog = WardrobeWearAction(productIDs: action.productIDs, date: instant, timeZone: pacific)

            #expect(action.localDate.rawValue == "2026-12-29")
            #expect(action.productIDs == ["PRD-1234", "PRD-3456"])
            #expect(action.id != relog.id)
        }

        @Test func lookRetryKeepsItsIdentityUntilTheReviewedDraftChanges() {
            let draft = WardrobeLookDraft(name: "Dinner", productIDs: ["PRD-1234"], inspirationPhoto: nil)
            var action = WardrobeLookSaveAction(lookID: nil, draft: draft, removeInspiration: false)
            let attempt = action.id
            action.prepare(lookID: nil, draft: draft, removeInspiration: false)
            #expect(action.id == attempt)

            let sharedDraft = WardrobeLookDraft(
                name: draft.name, productIDs: draft.productIDs, inspirationPhoto: Data([1, 2, 3]))
            action.prepare(lookID: nil, draft: sharedDraft, removeInspiration: false)
            #expect(action.id != attempt)
        }

        @Test func comparisonMatchesBrandSpellingWithoutConflatingOtherBrands() {
            #expect(WardrobeBrandName.matches("J.Crew", "j crew"))
            #expect(WardrobeBrandName.matches("Sézane", "Sezane"))
            #expect(!WardrobeBrandName.matches("Fieldwork", "Fieldwork Studio"))
            #expect(!WardrobeBrandName.matches("?", "-"))
        }
    }
#endif

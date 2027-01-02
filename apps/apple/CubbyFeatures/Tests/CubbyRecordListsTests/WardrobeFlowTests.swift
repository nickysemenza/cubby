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

        @Test func pairingWearRetryKeepsTheOriginalLocalDayAndSelection() throws {
            let originalDay = try Date("2026-12-30T07:59:00Z", strategy: .iso8601)
            let nextDay = originalDay.addingTimeInterval(120)
            let pacific = try #require(TimeZone(identifier: "America/Los_Angeles"))
            let action = WardrobeWearAction(
                productIDs: ["PRD-1234", "PRD-3456"], date: originalDay, timeZone: pacific)

            let retry = WardrobeWearAction(
                productIDs: ["PRD-3456", "PRD-1234"], retrying: action, date: nextDay, timeZone: pacific)
            #expect(retry.id == action.id)
            #expect(retry.localDate == action.localDate)
            #expect(retry.productIDs == action.productIDs)

            let changed = WardrobeWearAction(
                productIDs: ["PRD-3456"], retrying: retry, date: nextDay, timeZone: pacific)
            #expect(changed.id != retry.id)
            #expect(changed.localDate.rawValue == "2026-12-30")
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

        @Test func fitClearRetriesKeepTheirIdentityUntilTheVerdictOrProductChanges() {
            let product = ProductCode("PRD-1234")
            let clear = WardrobeFitIntent(productID: product, verdict: nil)
            let attempt = WardrobeWriteAttempt(clear, retrying: nil)
            let retry = WardrobeWriteAttempt(clear, retrying: attempt)
            let setFit = WardrobeFitIntent(productID: product, verdict: .fits)
            let clearAnother = WardrobeFitIntent(productID: ProductCode("PRD-3456"), verdict: nil)

            #expect(UUID(uuidString: attempt.id) != nil)
            #expect(retry.id == attempt.id)
            #expect(retry.intent == attempt.intent)
            #expect(WardrobeWriteAttempt(setFit, retrying: retry).id != retry.id)
            #expect(WardrobeWriteAttempt(clearAnother, retrying: retry).id != retry.id)
        }

        @Test func lookRemovalRetriesKeepTheirIdentityUntilTheLookOrIntentChanges() {
            let lookID = "synthetic-look"
            let attempt = WardrobeWriteAttempt(lookID, retrying: nil)
            let retry = WardrobeWriteAttempt(lookID, retrying: attempt)

            #expect(UUID(uuidString: attempt.id) != nil)
            #expect(retry.id == attempt.id)
            #expect(retry.intent == attempt.intent)
            #expect(WardrobeWriteAttempt("another-look", retrying: retry).id != retry.id)
            // A successful removal clears the pending attempt. Removing again after undo is a new action.
            #expect(WardrobeWriteAttempt(lookID, retrying: nil).id != retry.id)
        }

        @Test func comparisonMatchesBrandSpellingWithoutConflatingOtherBrands() {
            #expect(WardrobeBrandName.matches("J.Crew", "j crew"))
            #expect(WardrobeBrandName.matches("Sézane", "Sezane"))
            #expect(!WardrobeBrandName.matches("Fieldwork", "Fieldwork Studio"))
            #expect(!WardrobeBrandName.matches("?", "-"))
        }

        @Test func refreshPaginationStopsOnRepeatedCursorAndDeduplicatesIDs() async throws {
            var requestedCursors: [String] = []
            let paged = try await WardrobeGridView.collectRefreshPages(
                first: (items: ["a", "b"], nextCursor: "cursor-2"),
                targetCount: 5,
                id: { $0 }
            ) { cursor in
                requestedCursors.append(cursor)
                return (items: ["b", "c"], nextCursor: "cursor-2")
            }

            #expect(requestedCursors == ["cursor-2"])
            #expect(paged.items == ["a", "b", "c"])
            #expect(paged.nextCursor == nil)
        }

        @Test func lookEditorValidatesUTF16LengthAndTrimsName() {
            #expect(WardrobeLooksView.validLookName("  Spring layers \n") == "Spring layers")
            #expect(WardrobeLooksView.validLookName("   \n ") == nil)

            let exactly120UTF16 = String(repeating: "🧥", count: 60)
            let over120UTF16 = String(repeating: "🧥", count: 61)
            #expect(WardrobeLooksView.validLookName(exactly120UTF16) == exactly120UTF16)
            #expect(WardrobeLooksView.validLookName(over120UTF16) == nil)
        }
    }
#endif

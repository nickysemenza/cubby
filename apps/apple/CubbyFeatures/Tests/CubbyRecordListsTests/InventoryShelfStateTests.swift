import CubbyKit
import Foundation
import Testing

@testable import CubbyRecordLists

@Suite("Inventory browsing and stock tags")
struct InventoryShelfStateTests {
    @Test func correctionKeepsVisibleGarmentOrMovesToItsNextMatch() {
        let before = ["first", "corrected", "next", "last"]

        #expect(
            InventoryShelfBrowserModel.replacementAnchor("corrected", before: before, after: before)
                == "corrected")
        #expect(
            InventoryShelfBrowserModel.replacementAnchor(
                "corrected", before: before, after: ["first", "next", "last"])
                == "next")
        #expect(
            InventoryShelfBrowserModel.replacementAnchor("corrected", before: before, after: ["first"])
                == "first")
        #expect(
            InventoryShelfBrowserModel.replacementAnchor("corrected", before: before, after: []) == nil)
    }

    @Test func clearingFiltersKeepsViewSearchAndScope() {
        var query = InventoryShelfQuery(
            savedViewID: "wardrobe", scope: .household, text: "linen", maker: "@unknown",
            color: "Blue", type: "Shirt", tag: "Needs tailoring", category: "PCAT-SAMPLE",
            includeNearbyColors: true)

        query.clearFilters()

        #expect(query == InventoryShelfQuery(savedViewID: "wardrobe", scope: .household, text: "linen"))
    }

    @Test func shelfQueriesUseSavedViewScopeAndKeepDetailLookupIndependent() {
        let books = InventoryShelfQuery(savedViewID: "books", tag: "@all", category: "PCAT-SAMPLE")
        let page = books.input(offset: 40, limit: 20)
        #expect(page.savedViewId == "books")
        #expect(page.scope == nil)
        #expect(page.tag == "@all")
        #expect(page.category == "PCAT-SAMPLE")
        #expect(page.offset == 40)
        #expect(page.limit == 20)
        #expect(InventoryShelfQuery().input(offset: 0, limit: 40).savedViewId == nil)

        let item = InventoryEntryCode("INV-SAMPLE")
        let detail = InventoryShelfQuery.input(for: item, scope: .mineAndShared)
        #expect(detail.inventoryId == item)
        #expect(detail.scope == .mineAndShared)
        #expect(detail.savedViewId == nil)
        #expect(detail.tag == nil)
        #expect(detail.category == nil)
    }

    @Test func tagFilterQuantityCountsOnlyGroupsWithTheSelectedTag() {
        let groups = [
            InventoryTagGroup(tags: ["Needs repair"], quantity: 2),
            InventoryTagGroup(tags: ["Needs repair", "To donate"], quantity: 1),
            InventoryTagGroup(tags: ["To donate"], quantity: 3),
        ]

        #expect(inventoryShelfTaggedQuantity(in: groups, tag: "Needs repair") == 3)
        #expect(inventoryShelfTaggedQuantity(in: groups, tag: "To donate") == 4)
        #expect(inventoryShelfTaggedQuantity(in: groups, tag: "Missing") == 0)
    }

    @Test func removingBrandAndClearingSearchRestoreTheirOwnBrowsePositions() {
        let browse = InventoryShelfQuery()
        var brand = browse
        brand.maker = "sample-maker"
        var search = brand
        search.text = "linen"
        let garment = InventoryEntryCode("sample-garment-72")
        let brandGarment = InventoryEntryCode("sample-garment-12")
        var positions = InventoryShelfBrowsePositions()
        positions.save(browse, id: garment, depth: 80)
        positions.save(brand, id: brandGarment, depth: 40)

        #expect(positions[search] == nil)
        #expect(positions[InventoryShelfQuery(savedViewID: "books")] == nil)
        #expect(positions[InventoryShelfQuery(tag: "To donate")] == nil)
        search.text = ""
        #expect(positions[search]?.id == brandGarment)
        #expect(positions[search]?.depth == 40)
        positions.remove(search)
        #expect(positions[search] == nil)

        search.maker = nil
        #expect(positions[search]?.id == garment)
        #expect(positions[search]?.depth == 80)
    }

    @Test func editorRefreshKeepsTheOpeningOwnershipScope() throws {
        let personal = try inventoryItem()
        var shared = personal
        shared.owner = nil
        let personalNotes = InventoryShelfEditorRequest(item: personal, section: .notes)
        let sharedNotes = InventoryShelfEditorRequest(item: shared, section: .notes)

        #expect(personalNotes.refreshScope == .me)
        #expect(sharedNotes.refreshScope == .household)
        #expect(personalNotes.refreshBlocker(updated: personal, splitQuantity: nil) == nil)
        #expect(sharedNotes.refreshBlocker(updated: shared, splitQuantity: nil) == nil)
        #expect(personalNotes.refreshBlocker(updated: nil, splitQuantity: nil) == .stockOrAccessChanged)
        #expect(personalNotes.refreshBlocker(updated: shared, splitQuantity: nil) == .stockOrAccessChanged)
        #expect(sharedNotes.refreshBlocker(updated: personal, splitQuantity: nil) == .stockOrAccessChanged)
    }

    @Test func editorRefreshRequiresReopeningWhenTheRequestedSplitIsUnavailable() throws {
        let personal = try inventoryItem()
        let request = InventoryShelfEditorRequest(item: personal, section: .color)

        #expect(request.refreshBlocker(updated: personal, splitQuantity: 3) == nil)

        var reduced = personal
        reduced.quantity = 2
        #expect(request.refreshBlocker(updated: reduced, splitQuantity: 3) == .splitUnavailable)
        #expect(request.refreshBlocker(updated: reduced, splitQuantity: 2) == nil)

        var tagged = personal
        tagged.care.groups = [.init(tags: ["Repair"], quantity: 1)]
        #expect(request.refreshBlocker(updated: tagged, splitQuantity: 1) == .splitUnavailable)
        #expect(request.refreshBlocker(updated: tagged, splitQuantity: nil) == nil)
    }

    @Test func confirmationIsRequiredForInferredPersonalCareOnly() throws {
        let explicit = try inventoryItem()
        var inferred = explicit
        inferred.ownershipEvidenceFingerprint = "sample-evidence"
        var shared = explicit
        shared.owner = nil
        let reminder = InventoryShelfEditSection.reminder(tag: "Repair")

        #expect(
            InventoryShelfEditSection.notes.ownershipConfirmationFingerprint(for: inferred)
                == "sample-evidence")
        #expect(reminder.ownershipConfirmationFingerprint(for: inferred) == "sample-evidence")
        #expect(!InventoryShelfEditSection.notes.canOpenEditor(for: inferred))
        #expect(InventoryShelfEditSection.tags.canOpenEditor(for: inferred))
        #expect(InventoryShelfEditSection.notes.canOpenEditor(for: explicit))
        #expect(InventoryShelfEditSection.notes.canOpenEditor(for: shared))
        #expect(reminder.canOpenEditor(for: shared))
    }

    @Test func ownershipConfirmationReopensOnlyTheOriginalConfirmedCareEditor() throws {
        var explicit = try inventoryItem()
        explicit.care.groups = [.init(tags: ["Repair"], quantity: 1)]
        var inferred = explicit
        inferred.ownershipEvidenceFingerprint = "sample-evidence"
        let request = InventoryShelfEditorRequest(item: inferred, section: .reminder(tag: "Repair"))

        #expect(request.confirmedOwnershipItem(explicit, destination: request.item.id) == explicit)
        #expect(request.matchesCareContext(explicit))
        #expect(request.confirmedOwnershipItem(inferred, destination: request.item.id) == nil)
        #expect(request.refreshBlocker(updated: inferred, splitQuantity: nil) == .stockOrAccessChanged)
        #expect(request.confirmedOwnershipItem(nil, destination: request.item.id) == nil)

        var untagged = explicit
        untagged.care.groups = []
        #expect(!request.matchesCareContext(untagged))
        var moved = explicit
        moved.id = InventoryEntryCode("INV-DIFFERENT")
        #expect(request.confirmedOwnershipItem(moved, destination: request.item.id) == nil)
        var shared = explicit
        shared.owner = nil
        #expect(request.confirmedOwnershipItem(shared, destination: request.item.id) == nil)
    }

    @Test func mergedOwnershipFollowsTheReturnedItemForReviewWithoutReopeningAnEditor() throws {
        var inferred = try inventoryItem()
        inferred.ownershipEvidenceFingerprint = "sample-evidence"
        let request = InventoryShelfEditorRequest(item: inferred, section: .notes)
        let result: JSONValue = ["entries": ["INV-2C4D"]]
        let destination = try #require(InventoryShelfEditorRequest.ownershipDestination(in: result))

        var merged = inferred
        merged.id = InventoryEntryCode("INV-2C4D")
        merged.quantity = 7
        merged.ownershipEvidenceFingerprint = nil
        #expect(destination == merged.id)
        #expect(request.confirmedOwnershipItem(merged, destination: destination) == merged)
        #expect(request.confirmedOwnershipItem(merged, destination: request.item.id) == nil)
        #expect(request.confirmedOwnershipItem(nil, destination: destination) == nil)
        #expect(request.confirmedOwnershipItem(inferred, destination: destination) == nil)

        var otherLocation = merged
        otherLocation.location.id = LocationCode("LOC-6F7G")
        #expect(request.confirmedOwnershipItem(otherLocation, destination: destination) == nil)
    }

    @Test func ownershipConfirmationRejectsAnInvalidOrAmbiguousDestination() {
        let invalid: [JSONValue] = [
            [:],
            ["entries": []],
            ["entries": "INV-2C4D"],
            ["entries": [7]],
            ["entries": ["INV-2C4D", "INV-6F7G"]],
            ["entries": ["PRD-2C4D"]],
            ["entries": ["INV-"]],
            ["entries": ["INV-2 C4D"]],
            ["entries": ["INV-2C4D\n"]],
        ]

        for result in invalid {
            #expect(InventoryShelfEditorRequest.ownershipDestination(in: result) == nil)
        }
    }

    @Test func outfitAvailabilityExcludesTailoringAndDiscardOverlapsOnce() {
        let groups = [
            InventoryTagGroup(tags: ["Needs tailoring"], quantity: 2),
            InventoryTagGroup(tags: ["To discard"], quantity: 1),
            InventoryTagGroup(tags: ["Needs tailoring", "To discard"], quantity: 3),
            InventoryTagGroup(tags: ["Other tag"], quantity: 1),
        ]

        #expect(WardrobeOutfitMatching.availableQuantity(stock: 8, groups: groups) == 2)
        #expect(WardrobeOutfitMatching.availableQuantity(stock: 6, groups: groups) == 0)
    }

    private func inventoryItem() throws -> InventoryShelfItem {
        try JSONDecoder().decode(
            InventoryShelfItem.self,
            from: Data(
                """
                {
                  "id": "INV-SAMPLE", "canEdit": true, "isPieceStock": true, "isApparel": true,
                  "productId": "PRD-SAMPLE", "version": "sample", "title": "Example garment",
                  "category": null, "type": null, "maker": null, "size": null, "colorway": null,
                  "colorFamily": null, "secondaryColorFamily": null, "color": { "name": null, "families": [], "pattern": "unknown", "hexes": [], "from": null }, "cover": null,
                  "location": { "id": "LOC-SAMPLE", "name": "Example shelf" },
                  "owner": { "id": "PTY-SAMPLE", "name": "Example owner" },
                  "sharedImpact": { "otherOwners": [], "otherOwnerQuantity": 0 },
                  "quantity": 3, "unit": "each", "valuation": null, "productPrice": null,
                  "tagPresets": [], "hiddenTagPresets": [],
                  "productTags": [], "artists": [], "care": { "groups": [], "notes": null, "reminders": [] }
                }
                """.utf8))
    }

    @Test func outfitPromptRanksTheRecordedTypeWhenTheTitleOmitsIt() {
        let pieces = [
            piece("top", title: "Crewneck", type: "Sweater"),
            piece("pants", title: "A pair", type: "Pants"),
            piece("jeans", title: "Z pair", type: "Jeans"),
            piece("shoe", title: "Simple shoe", type: "Loafer"),
        ]

        let looks = WardrobeOutfitMatching.make(pieces: pieces, prompt: "jeans", photoColor: nil)
        #expect(looks.first?.productIDs == ["top", "jeans", "shoe"])
    }

    @Test func pluralExclusionsUseRecordedTypesForLooksAndSwaps() throws {
        let pieces = [
            piece("romper", title: "A linen piece", type: "Romper"),
            piece("dress", title: "B linen piece", type: "Dress"),
            piece("heel", title: "A shoe", type: "Heel"),
            piece("sneaker", title: "B shoe", type: "Sneaker"),
            piece("loafer", title: "C shoe", type: "Loafer"),
            piece("sandal", title: "D shoe", type: "Sandal"),
        ]
        let prompt = "no heels, no dresses, no sneakers"

        let looks = WardrobeOutfitMatching.make(pieces: pieces, prompt: prompt, photoColor: nil)
        let first = try #require(looks.first)
        #expect(looks.count == 2)
        #expect(looks.allSatisfy { $0.productIDs.isDisjoint(with: ["heel", "dress", "sneaker"]) })
        #expect(
            WardrobeOutfitMatching.alternatives(for: pieces[0], in: first, pieces: pieces, prompt: prompt)
                .isEmpty)
        #expect(
            WardrobeOutfitMatching.alternatives(for: pieces[4], in: first, pieces: pieces, prompt: prompt)
                .map(\.productId) == ["sandal"])
    }

    @Test(arguments: ["no red", "no red-striped"])
    func hyphenatedTitleExclusionsApplyToLooksAndSwaps(prompt: String) throws {
        let pieces = [
            piece("plain", title: "A linen dress", type: "Dress"),
            piece("red-striped", title: "Red-striped dress", type: "Dress"),
            piece("redwood", title: "Z Redwood dress", type: "Dress"),
            piece("loafer", title: "Loafers", type: "Loafer"),
        ]

        let looks = WardrobeOutfitMatching.make(pieces: pieces, prompt: prompt, photoColor: nil)
        let first = try #require(looks.first)
        #expect(looks.map(\.productIDs) == [["plain", "loafer"], ["redwood", "loafer"]])
        #expect(
            WardrobeOutfitMatching.alternatives(for: pieces[0], in: first, pieces: pieces, prompt: prompt)
                .map(\.productId) == ["redwood"])
    }

    @Test func looksAndSwapsDeduplicateAvailableStockByProductVariant() throws {
        let pieces = [
            piece("dress-1", title: "Linen piece", type: "Dress", productId: "dress", quantity: 0),
            piece("dress-2", title: "Linen piece", type: "Dress", productId: "dress"),
            piece("dress-3", title: "Linen piece", type: "Dress", productId: "dress"),
            piece("shoe-1", title: "A shoe", type: "Loafer", productId: "loafer"),
            piece("shoe-2", title: "A shoe", type: "Loafer", productId: "loafer"),
        ]
        let single = WardrobeOutfitMatching.make(pieces: pieces, prompt: "", photoColor: nil)
        #expect(single.count == 1)
        let first = try #require(single.first)
        #expect(first.pieces.map(\.id) == ["dress-2", "shoe-1"])

        let extra =
            pieces + [
                piece("shoe-3", title: "B shoe", type: "Sandal", productId: "sandal"),
                piece("shoe-4", title: "B shoe", type: "Sandal", productId: "sandal"),
            ]
        let distinct = WardrobeOutfitMatching.make(pieces: extra, prompt: "", photoColor: nil)
        #expect(distinct.map(\.productIDs) == [["dress", "loafer"], ["dress", "sandal"]])
        #expect(
            WardrobeOutfitMatching.alternatives(for: pieces[3], in: first, pieces: extra, prompt: "")
                .map(\.productId) == ["sandal"])
    }

    private func piece(
        _ id: String, title: String, type: String, productId: String? = nil, quantity: Double = 1
    ) -> WardrobeOutfitPiece {
        WardrobeOutfitPiece(
            id: id, productId: productId ?? id, title: title, type: type, color: nil, secondaryColor: nil,
            imageURL: nil, availableQuantity: quantity)
    }

    @Test func tagCountsChangeOnlyInTheSelectedOverlap() {
        var selection = InventoryShelfMarkerSelection(
            groups: [
                .init(tags: ["Repair"], quantity: 2),
                .init(tags: ["Repair", "To discard"], quantity: 1),
                .init(tags: ["Gift"], quantity: 1),
            ],
            stock: 5)

        let overlaps = selection.overlaps(for: "To discard")
        #expect(overlaps.map(\.otherTags) == [[], ["Gift"], ["Repair"]])
        #expect(overlaps.map(\.totalQuantity) == [1, 1, 3])
        #expect(overlaps.map(\.taggedQuantity) == [0, 0, 1])

        selection.setQuantity(2, tag: "To discard", alongside: ["Repair"])
        selection.setQuantity(1, tag: "To discard", alongside: [])

        #expect(selection.quantity(tag: "Repair") == 3)
        #expect(selection.quantity(tag: "Gift") == 1)
        #expect(selection.quantity(tag: "To discard") == 3)
        #expect(
            selection.groups == [
                .init(tags: ["Gift"], quantity: 1),
                .init(tags: ["Repair"], quantity: 1),
                .init(tags: ["Repair", "To discard"], quantity: 2),
                .init(tags: ["To discard"], quantity: 1),
            ])

        let beforeInvalidEdit = selection
        selection.setQuantity(4, tag: "To discard", alongside: ["Repair"])
        #expect(selection == beforeInvalidEdit)
    }

    @Test func clearingATagMergesTheRemainingGroupsAndLeavesUntaggedStockImplicit() {
        var selection = InventoryShelfMarkerSelection(
            groups: [
                .init(tags: ["Repair", "To discard"], quantity: 2),
                .init(tags: ["Repair"], quantity: 1),
                .init(tags: ["To discard"], quantity: 1),
            ],
            stock: 4)

        selection.clear("To discard")

        #expect(selection.groups == [.init(tags: ["Repair"], quantity: 3)])
        #expect(selection.overlaps(for: "Gift").map(\.totalQuantity) == [1, 3])
    }

    @Test func measuredStockTagsApplyToTheWholeEntry() {
        var selection = InventoryShelfMarkerSelection(
            groups: [.init(tags: ["Refill"], quantity: 1.25)], stock: 1.25)

        selection.setWholeEntry(true, tag: "Gift")
        #expect(selection.groups == [.init(tags: ["Gift", "Refill"], quantity: 1.25)])

        selection.setWholeEntry(false, tag: "Gift")
        #expect(selection.groups == [.init(tags: ["Refill"], quantity: 1.25)])
    }

    @Test func customTagNormalizesSpacingAndPreservesCase() {
        #expect(
            InventoryShelfMarkerSelection.normalizedTag(" \u{FEFF}Re\u{301}pair\t  Later\n")
                == "Répair Later")
    }

    @Test func sizeScaleChipsPrefixSwapAndToggleWithoutDroppingWidthsOrFractions() {
        #expect(InventoryShelfSizeScale.apply("US", to: "") == "US ")
        #expect(InventoryShelfSizeScale.apply("US W", to: "7.5 M") == "US W 7.5 M")
        #expect(InventoryShelfSizeScale.apply("EU", to: "US W 7.5 M") == "EU 7.5 M")
        #expect(InventoryShelfSizeScale.apply("EU", to: "EU 7.5 M") == "7.5 M")
        #expect(InventoryShelfSizeScale.apply("IT", to: "7½ Wide") == "IT 7½ Wide")
        #expect(InventoryShelfSizeScale.activeChip(in: "US W 7.5") == "US W")
        #expect(InventoryShelfSizeScale.activeChip(in: "IT 38") == "IT")
        #expect(InventoryShelfSizeScale.activeChip(in: "M") == nil)

        // Clothing size M must not be erased when switching scales.
        #expect(InventoryShelfSizeScale.apply("US", to: "M") == "US M")
        #expect(InventoryShelfSizeScale.activeChip(in: "US M") == "US")
        #expect(InventoryShelfSizeScale.apply("IT", to: "US M") == "IT M")
        #expect(InventoryShelfSizeScale.apply("US", to: "US M") == "M")

        // Empty-field chip tap ("US M ") still swaps and toggles cleanly.
        #expect(InventoryShelfSizeScale.apply("US M", to: "") == "US M ")
        #expect(InventoryShelfSizeScale.activeChip(in: "US M ") == "US M")
        #expect(InventoryShelfSizeScale.apply("US W", to: "US M ") == "US W ")
        #expect(InventoryShelfSizeScale.apply("US M", to: "US M ") == "")
    }

    @Test func clearingFiltersAndFullListAccountForSizeFilter() {
        var query = InventoryShelfQuery(
            savedViewID: "wardrobe", scope: .me, text: "", size: "size:it 38")
        #expect(query.hasFilters)
        #expect(query.fullList(savedView: nil).omitted.contains("size"))

        query.clearFilters()
        #expect(query.size == nil)
        #expect(!query.hasFilters)
    }
}

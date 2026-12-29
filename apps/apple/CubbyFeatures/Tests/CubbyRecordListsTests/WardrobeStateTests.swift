#if os(iOS)
    import CubbyKit
    import Testing

    @testable import CubbyRecordLists

    @Suite("Wardrobe browsing and garment markers")
    struct WardrobeStateTests {
        @Test func correctionKeepsVisibleGarmentOrMovesToItsNextMatch() {
            let before = ["first", "corrected", "next", "last"]

            #expect(
                WardrobeBrowserModel.replacementAnchor("corrected", before: before, after: before)
                    == "corrected")
            #expect(
                WardrobeBrowserModel.replacementAnchor(
                    "corrected", before: before, after: ["first", "next", "last"])
                    == "next")
            #expect(
                WardrobeBrowserModel.replacementAnchor("corrected", before: before, after: ["first"])
                    == "first")
            #expect(WardrobeBrowserModel.replacementAnchor("corrected", before: before, after: []) == nil)
        }

        @Test func clearingFiltersRetainsSearchAndOwnerScope() {
            var query = WardrobeQuery(
                scope: .household, text: "linen", maker: "@unknown", color: "Blue", type: "Shirt",
                action: .tailoring, includeNearbyColors: true)

            query.clearFilters()

            #expect(query == WardrobeQuery(scope: .household, text: "linen"))
        }

        @Test func removingBrandAndClearingSearchRestoreTheirOwnBrowsePositions() {
            let browse = WardrobeQuery()
            var brand = browse
            brand.maker = "sample-maker"
            var search = brand
            search.text = "linen"
            let garment = InventoryEntryCode("sample-garment-72")
            let brandGarment = InventoryEntryCode("sample-garment-12")
            var positions = WardrobeBrowsePositions()
            positions.save(browse, id: garment, depth: 80)
            positions.save(brand, id: brandGarment, depth: 40)

            #expect(positions[search] == nil)
            search.text = ""
            #expect(positions[search]?.id == brandGarment)
            #expect(positions[search]?.depth == 40)
            positions.remove(search)

            search.maker = nil
            #expect(positions[search]?.id == garment)
            #expect(positions[search]?.depth == 80)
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

        @Test func markerOverlapReflectsHowManyPhysicalPiecesCanCarryBothMarkers() {
            var markers = WardrobeMarkerSelection(tailoring: 3, discard: 2, both: 0)
            #expect(markers.overlapRange(stock: 4) == 1...2)
            #expect(!markers.isValid(stock: 4))

            markers.constrainOverlap(stock: 4)
            #expect(markers.both == 1)
            #expect(markers.isValid(stock: 4))

            markers.discard = 0
            markers.constrainOverlap(stock: 4)
            #expect(markers.both == 0)
            #expect(markers.isValid(stock: 4))
            #expect(!markers.isValid(stock: 2))
        }
    }
#endif

import Testing

@testable import CubbyRecordLists

@MainActor
struct WardrobePairingTests {
    @Test func keepsTheStartingVariantEvenWhenItRanksBelowOtherTops() {
        let anchor = piece("shirt", "Shirt", title: "Z field shirt")
        let otherTops = (1...20).map { piece("tee-\($0)", "T-shirt", title: "A tee \($0)") }
        let looks = WardrobeOutfitMatching.make(
            pieces: otherTops + [
                anchor, piece("jeans", "Jeans"), piece("sneaker", "Sneaker"), piece("loafer", "Loafer"),
            ],
            prompt: "casual", photoColor: nil, anchorProductID: anchor.productId)

        #expect(looks.count == 2)
        #expect(looks.allSatisfy { $0.pieces.first == anchor })
        #expect(Set(looks.map(\.productIDs)).count == 2)
    }

    @Test func findsAPartialPairingWhenTheOnlyFootwearIsExcluded() throws {
        let anchor = piece("shirt", "Shirt")
        let trousers = piece("trousers", "Pants")
        let heel = piece("heel", "Heel", title: "Formal shoes")
        let looks = WardrobeOutfitMatching.make(
            pieces: [anchor, trousers, heel], prompt: "Dinner outside without any high heels",
            photoColor: nil, anchorProductID: anchor.productId)

        let look = try #require(looks.first)
        #expect(looks.count == 1)
        #expect(look.pieces == [anchor, trousers])
        #expect(look.gaps == ["No footwear in this pairing."])
    }

    @Test func doesNotDropAnUnavailableOrExcludedStartingPiece() {
        let anchor = piece("shirt", "Shirt", color: "red")
        let trousers = piece("trousers", "Pants")
        let loafers = piece("loafers", "Loafer")
        let sneakers = piece("sneakers", "Sneaker")

        #expect(
            WardrobeOutfitMatching.make(
                pieces: [anchor, trousers, loafers, sneakers], prompt: "no red", photoColor: nil,
                anchorProductID: anchor.productId
            )
            .isEmpty)
        #expect(
            WardrobeOutfitMatching.make(
                pieces: [trousers, loafers, sneakers], prompt: "", photoColor: nil,
                anchorProductID: anchor.productId
            )
            .isEmpty)
    }

    @Test func appliesTheSameExclusionsToSwaps() throws {
        let anchor = piece("shirt", "Shirt")
        let otherTop = piece("blouse", "Blouse")
        let pants = piece("pants", "Pants")
        let heels = piece("heel", "Shoes", title: "Black pumps")
        let sneakers = piece("sneaker", "Sneaker")
        let sandals = piece("sandal", "Sandal")
        let oneLoafer = piece("loafer-olive", "Loafer", title: "A loafer")
        let otherLoafer = piece("loafer-tan", "Loafer", title: "B loafer")
        let flats = piece("flat", "Flat")
        let pieces = [anchor, otherTop, pants, heels, sneakers, sandals, oneLoafer, otherLoafer, flats]
        let prompt = "Dinner outside, no heels, sneakers, or sandals"
        let excluded: Set<String> = [flats.productId]

        let looks = WardrobeOutfitMatching.make(
            pieces: pieces, prompt: prompt, photoColor: nil, anchorProductID: anchor.productId,
            excludedProductIDs: excluded)
        let look = try #require(looks.first)
        #expect(look.productIDs == [anchor.productId, pants.productId, oneLoafer.productId])
        #expect(
            WardrobeOutfitMatching.alternatives(
                for: anchor, in: look, pieces: pieces, prompt: prompt, anchorProductID: anchor.productId,
                excludedProductIDs: excluded
            ).isEmpty)
        #expect(
            WardrobeOutfitMatching.alternatives(
                for: oneLoafer, in: look, pieces: pieces, prompt: prompt, anchorProductID: anchor.productId,
                excludedProductIDs: excluded
            ) == [otherLoafer])
    }

    @Test func hostedPreviewLimitsAfterExcludingAndKeepsDifferentSlots() {
        let anchor = piece("shirt", "Shirt")
        let excluded = piece("excluded", "T-shirt")
        let unstocked = piece("unstocked", "Jeans", stock: 0)
        let heels = piece("heels", "Heel")
        let pants = piece("pants", "Pants")
        let flats = piece("flats", "Flat")
        let duplicate = piece("another-pants-row", "Pants", variant: pants.productId)
        let tees = (1...85).map { piece("tee-\($0)", "T-shirt") }

        let candidates = WardrobeOutfitMatching.hostedCandidates(
            from: tees + [anchor, excluded, unstocked, heels, pants, duplicate, flats], prompt: "no heels",
            photoColor: nil, anchorProductID: anchor.productId, excludedProductIDs: [excluded.productId])
        let ids = Set(candidates.map(\.productId))

        #expect(candidates.count == 80)
        #expect(candidates.first == anchor)
        #expect(ids.count == 80)
        #expect(ids.isDisjoint(with: [excluded.productId, unstocked.productId, heels.productId]))
        #expect(ids.isSuperset(of: [pants.productId, flats.productId]))
    }

    @Test func hostedResultsUseCurrentReviewedVariantsAndRejectInvalidOptions() throws {
        let anchor = piece("shirt", "Shirt")
        let pants = piece("pants-old", "Pants", variant: "pants")
        let moved = piece("pants-current", "Pants", variant: "pants")
        let sneaker = piece("sneaker", "Sneaker", stock: 0)
        let heel = piece("heel", "Heel")
        let garment = piece("unreviewed", "Sweater")
        let proposed = [
            outfit("missing-anchor", [pants, garment]),
            outfit("unreviewed", [anchor, garment]),
            outfit("unavailable", [anchor, sneaker]),
            outfit("excluded", [anchor, heel]),
            outfit("duplicate", [anchor, pants, pants]),
            outfit("valid", [pants, anchor]),
            outfit("same-variants-different-order", [anchor, pants]),
        ]

        let verified = WardrobeOutfitMatching.validatedHostedOutfits(
            proposed,
            reviewedProductIDs: [anchor.productId, pants.productId, heel.productId, sneaker.productId],
            currentPieces: [anchor, moved, sneaker, heel, garment], prompt: "no heels",
            anchorProductID: anchor.productId, excludedProductIDs: [])
        let look = try #require(verified.first)

        #expect(verified.count == 1)
        #expect(look.id == "pants|shirt")
        #expect(look.pieces == [anchor, moved])
        #expect(look.gaps == ["No footwear in this pairing."])
    }

    @Test func generalPairingsRequireAtLeastTwoPieces() {
        let loafers = piece("loafers", "Loafer")
        let shirt = piece("shirt", "Shirt")
        #expect(WardrobeOutfitMatching.make(pieces: [loafers], prompt: "", photoColor: nil).isEmpty)
        let looks = WardrobeOutfitMatching.make(pieces: [loafers, shirt], prompt: "", photoColor: nil)
        #expect(looks.first?.productIDs == [loafers.productId, shirt.productId])
        #expect(looks.first?.gaps == ["Choose pants, shorts or a skirt to go with this."])
    }

    @Test func recognizesExpandedFootwearTypesInShoesSlot() {
        for garmentType in ["Pump", "Clog", "Mule", "Dress shoe"] {
            #expect(piece("shoe-\(garmentType)", garmentType).slot == .shoes)
        }
    }

    private func piece(
        _ id: String, _ type: String, title: String? = nil, variant: String? = nil, color: String? = nil,
        stock: Double = 1
    ) -> WardrobeOutfitPiece {
        WardrobeOutfitPiece(
            id: id, productId: variant ?? id, title: title ?? id, type: type, color: color,
            secondaryColor: nil,
            imageURL: nil, availableQuantity: stock)
    }

    private func outfit(_ id: String, _ pieces: [WardrobeOutfitPiece]) -> WardrobeOutfit {
        WardrobeOutfit(id: id, pieces: pieces, explanation: "Sample provider pairing.")
    }
}

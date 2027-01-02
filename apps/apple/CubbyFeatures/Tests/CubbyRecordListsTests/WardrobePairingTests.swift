import CubbyKit
import Foundation
import Synchronization
import Testing

@testable import CubbyRecordLists

@MainActor
struct WardrobePairingTests {
    @Test func loadsServerMatchedOutfitsAndAppliesSwapsAndExclusions() async throws {
        let receivedInputs = Mutex<[WardrobeOutfitsInput]>([])
        let initialResponse = try decodeOutfits(
            """
            {
              "outfits": [
                {
                  "id": "PRD-1001|PRD-2001",
                  "pieces": [
                    { "id": "INV-1001", "productId": "PRD-1001", "title": "Linen shirt", "type": "shirt", "slot": "top", "color": "white", "secondaryColor": null, "photoUrl": null, "availableQuantity": 1 },
                    { "id": "INV-2001", "productId": "PRD-2001", "title": "Canvas trousers", "type": "pants", "slot": "bottom", "color": "navy", "secondaryColor": null, "photoUrl": null, "availableQuantity": 1 }
                  ],
                  "explanation": "Linen shirt matches the white color cue.",
                  "gaps": ["No footwear in this pairing."]
                }
              ],
              "swapsByProductId": {
                "PRD-2001": [
                  { "id": "INV-2002", "productId": "PRD-2002", "title": "Dark jeans", "type": "jeans", "slot": "bottom", "color": "blue", "secondaryColor": null, "photoUrl": null, "availableQuantity": 1 }
                ]
              },
              "hostedCandidates": [
                { "id": "INV-1001", "productId": "PRD-1001", "title": "Linen shirt", "type": "shirt", "slot": "top", "color": "white", "secondaryColor": null, "photoUrl": null, "availableQuantity": 1 },
                { "id": "INV-2001", "productId": "PRD-2001", "title": "Canvas trousers", "type": "pants", "slot": "bottom", "color": "navy", "secondaryColor": null, "photoUrl": null, "availableQuantity": 1 }
              ],
              "eligibleCount": 3,
              "excludedByPromptCount": 1
            }
            """)
        let altResponse = try decodeOutfits(
            """
            {
              "outfits": [],
              "swapsByProductId": {},
              "alternatives": [
                { "id": "INV-2001", "productId": "PRD-2001", "title": "Canvas trousers", "type": "pants", "slot": "bottom", "color": "navy", "secondaryColor": null, "photoUrl": null, "availableQuantity": 1 }
              ],
              "hostedCandidates": [],
              "eligibleCount": 3,
              "excludedByPromptCount": 1
            }
            """)

        let model = WardrobeOutfitsModel(anchorProductID: ProductCode("PRD-1001")) { input in
            receivedInputs.withLock { $0.append(input) }
            return input.alternativesFor != nil ? altResponse : initialResponse
        }

        await model.load(prompt: "Dinner outside, no heels", photoColor: "white")
        #expect(model.outfits.count == 1)
        #expect(model.eligibleCount == 3)
        #expect(model.excludedByPromptCount == 1)
        #expect(model.anchorPiece?.productId == ProductCode("PRD-1001"))
        #expect(model.hostedCandidates.count == 2)

        let first = try #require(model.outfits.first)
        let anchor = first.pieces[0]
        let bottom = first.pieces[1]
        #expect(model.replacements(for: anchor, in: first).isEmpty)
        let swaps = model.replacements(for: bottom, in: first)
        #expect(swaps.map(\.productId) == [ProductCode("PRD-2002")])

        let replacement = try #require(swaps.first)
        await model.swap(bottom, for: replacement, in: first, prompt: "Dinner outside, no heels")
        #expect(
            model.outfits.first?.pieces.map(\.productId) == [
                ProductCode("PRD-1001"), ProductCode("PRD-2002"),
            ])
        #expect(model.outfits.first?.explanation == "")

        await model.exclude(bottom, prompt: "Dinner outside, no heels")
        #expect(model.excludedProductIDs == [ProductCode("PRD-2001")])
        #expect(model.excludedTitles[ProductCode("PRD-2001")] == "Canvas trousers")

        let inputs = receivedInputs.withLock { $0 }
        #expect(inputs.count == 3)
        #expect(inputs[0].prompt == "Dinner outside, no heels")
        #expect(inputs[0].photoColor == "white")
        #expect(inputs[0].anchorProductId == ProductCode("PRD-1001"))
        #expect(inputs[1].alternativesFor?.replaceProductId == ProductCode("PRD-2002"))
        #expect(inputs[2].excludedProductIds == [ProductCode("PRD-2001")])
    }

    @Test func validatesHostedResultsAgainstReviewedCandidates() throws {
        let server = try decodeOutfits(
            """
            {
              "outfits": [],
              "swapsByProductId": {},
              "hostedCandidates": [
                { "id": "INV-1001", "productId": "PRD-1001", "title": "Shirt", "type": "shirt", "slot": "top", "color": null, "secondaryColor": null, "photoUrl": null, "availableQuantity": 1 },
                { "id": "INV-2001", "productId": "PRD-2001", "title": "Pants", "type": "pants", "slot": "bottom", "color": null, "secondaryColor": null, "photoUrl": null, "availableQuantity": 1 }
              ],
              "eligibleCount": 2,
              "excludedByPromptCount": 0
            }
            """)
        let shirt = server.hostedCandidates[0]
        let pants = server.hostedCandidates[1]
        let model = WardrobeOutfitsModel(anchorProductID: ProductCode("PRD-1001")) { _ in server }

        let applied = model.applyHostedOutfits(
            [
                DisplayedWardrobeOutfit(id: "bad-single", pieces: [shirt], explanation: "Too few"),
                DisplayedWardrobeOutfit(
                    id: "valid", pieces: [pants, shirt], explanation: "Balanced pairing.",
                    gaps: ["No footwear in this pairing."]),
            ],
            reviewedProductIDs: [ProductCode("PRD-1001"), ProductCode("PRD-2001")],
            latestResult: server)

        #expect(applied)
        #expect(model.usingHosted)
        #expect(model.outfits.count == 1)
        #expect(
            model.outfits.first?.pieces.map(\.productId) == [
                ProductCode("PRD-1001"), ProductCode("PRD-2001"),
            ])
        #expect(model.outfits.first?.gaps == ["No footwear in this pairing."])
    }

    @Test func emptyReasonDistinguishesExcludedAnchorFromUnrelatedExclusionsAndUnslottedAnchor()
        async throws
    {
        let anchorStillEligible = try decodeOutfits(
            """
            {
              "outfits": [],
              "swapsByProductId": {},
              "hostedCandidates": [
                { "id": "INV-1001", "productId": "PRD-1001", "title": "Linen shirt", "type": "shirt", "slot": "top", "color": "white", "secondaryColor": null, "photoUrl": null, "availableQuantity": 1 }
              ],
              "eligibleCount": 1,
              "excludedByPromptCount": 2
            }
            """)
        let anchorExcludedByPrompt = try decodeOutfits(
            """
            {
              "outfits": [],
              "swapsByProductId": {},
              "hostedCandidates": [
                { "id": "INV-2001", "productId": "PRD-2001", "title": "Canvas trousers", "type": "pants", "slot": "bottom", "color": "navy", "secondaryColor": null, "photoUrl": null, "availableQuantity": 1 }
              ],
              "eligibleCount": 1,
              "excludedByPromptCount": 1
            }
            """)
        let unslottedAnchor = try decodeOutfits(
            """
            {
              "outfits": [],
              "swapsByProductId": {},
              "hostedCandidates": [],
              "eligibleCount": 0,
              "excludedByPromptCount": 0
            }
            """)

        // Anchor is still eligible, so unrelated prompt exclusions must not blame the starting piece.
        let model = WardrobeOutfitsModel(anchorProductID: ProductCode("PRD-1001")) { input in
            input.prompt == "no shirts" ? anchorExcludedByPrompt : anchorStillEligible
        }
        await model.load(prompt: "no heels")
        #expect(model.isAnchorEligible)
        #expect(
            model.emptyReason(hasPrompt: true)
                == "Your request excluded 2 pieces, leaving too few for a pairing.")

        // When the prompt actually excludes the starting piece, retain `anchorPiece` and report it.
        await model.load(prompt: "no shirts")
        #expect(!model.isAnchorEligible)
        #expect(model.anchorPiece?.productId == ProductCode("PRD-1001"))
        #expect(
            model.emptyReason(hasPrompt: true)
                == "Your request excludes the starting piece. Change the request to keep it in the pairing."
        )

        // When the starting piece was unavailable/unslotted even without a prompt, keep that reason.
        let unslottedModel = WardrobeOutfitsModel(anchorProductID: ProductCode("PRD-9999")) { input in
            input.prompt == nil ? unslottedAnchor : anchorExcludedByPrompt
        }
        await unslottedModel.load()
        #expect(
            unslottedModel.emptyReason(hasPrompt: false)
                == "This piece is unavailable or doesn’t have pairing suggestions.")
        await unslottedModel.load(prompt: "no heels")
        #expect(
            unslottedModel.emptyReason(hasPrompt: true)
                == "This piece is unavailable or doesn’t have pairing suggestions.")
    }

    private func decodeOutfits(_ json: String) throws -> WardrobeOutfitsOut {
        try JSONDecoder.cubby().decode(WardrobeOutfitsOut.self, from: Data(json.utf8))
    }
}

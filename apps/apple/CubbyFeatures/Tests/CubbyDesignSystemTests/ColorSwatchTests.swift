import CubbyAPI
import CubbyKitCore
import Foundation
import SwiftUI
import Testing

@testable import CubbyDesignSystem

@Suite("Color swatch resolution and rendering")
struct ColorSwatchTests {
    private func decodeFact(_ json: String) throws -> ProductColorFact {
        try JSONDecoder.cubby().decode(ProductColorFact.self, from: Data(json.utf8))
    }

    @Test func nilDrawingPreservesFlatAndManyBehavior() throws {
        let solid = try decodeFact(
            ##"{ "name": "Marine", "families": ["Blue"], "pattern": "solid", "hexes": ["#0078BF"], "from": "brand" }"##
        )
        let split = try decodeFact(
            ##"{ "name": "Black / Gold", "families": ["Black", "Gold"], "pattern": "split", "hexes": ["#242428", "#B69542"], "from": "word" }"##
        )
        let unknown = try decodeFact(
            ##"{ "name": "Driftwood", "families": [], "pattern": "unknown", "hexes": [], "drawing": null, "from": null }"##
        )
        let many = try decodeFact(
            ##"{ "name": "Red / White / Blue", "families": ["Red", "White", "Blue"], "pattern": "many", "hexes": [], "drawing": null, "from": null }"##
        )

        #expect(ColorSwatch(solid).content == .solid(try #require(Color(swatchHex: "#0078BF"))))
        #expect(
            ColorSwatch(split).content
                == .split(
                    try #require(Color(swatchHex: "#242428")),
                    try #require(Color(swatchHex: "#B69542"))))
        #expect(ColorSwatch(unknown).content == .dashed)
        #expect(ColorSwatch(many).content == .none)
    }

    @Test func knownDrawingsResolveToMatchingContent() throws {
        let clear = try decodeFact(
            ##"{ "name": "Clear", "families": [], "pattern": "unknown", "hexes": [], "drawing": { "kind": "clear", "hexes": [] }, "from": null }"##
        )
        let rainbow = try decodeFact(
            ##"{ "name": "Multicolor", "families": [], "pattern": "unknown", "hexes": [], "drawing": { "kind": "rainbow", "hexes": [] }, "from": null }"##
        )
        let segments = try decodeFact(
            ##"{ "name": "Tri", "families": ["Black", "White", "Blue"], "pattern": "many", "hexes": [], "drawing": { "kind": "segments", "hexes": ["#242428", "#F5F5F3", "#273C60"] }, "from": null }"##
        )
        let stripe = try decodeFact(
            ##"{ "name": "Mint stripe", "families": ["Green"], "pattern": "unknown", "hexes": [], "drawing": { "kind": "stripe", "hexes": ["#9ED9B0", "#F5F5F3"] }, "from": null }"##
        )
        let plaid = try decodeFact(
            ##"{ "name": "Black plaid", "families": ["Black"], "pattern": "unknown", "hexes": [], "drawing": { "kind": "plaid", "hexes": ["#242428", "#A7A9AD"] }, "from": null }"##
        )
        let dots = try decodeFact(
            ##"{ "name": "Pink dots", "families": ["Pink"], "pattern": "unknown", "hexes": [], "drawing": { "kind": "dots", "hexes": ["#CF7596", "#F5F5F3"] }, "from": null }"##
        )
        let leopard = try decodeFact(
            ##"{ "name": "Leopard", "families": [], "pattern": "unknown", "hexes": [], "drawing": { "kind": "leopard", "hexes": ["#D2A565", "#5B3A22"] }, "from": null }"##
        )
        let snake = try decodeFact(
            ##"{ "name": "Snake", "families": [], "pattern": "unknown", "hexes": [], "drawing": { "kind": "snake", "hexes": ["#D2A565", "#5B3A22"] }, "from": null }"##
        )

        #expect(ColorSwatch(clear).content == .clear)
        #expect(ColorSwatch(rainbow).content == .rainbow)
        #expect(
            ColorSwatch(segments).content
                == .segments([
                    try #require(Color(swatchHex: "#242428")),
                    try #require(Color(swatchHex: "#F5F5F3")),
                    try #require(Color(swatchHex: "#273C60")),
                ]))
        #expect(
            ColorSwatch(stripe).content
                == .stripe(
                    try #require(Color(swatchHex: "#9ED9B0")),
                    try #require(Color(swatchHex: "#F5F5F3"))))
        #expect(
            ColorSwatch(plaid).content
                == .plaid(
                    try #require(Color(swatchHex: "#242428")),
                    try #require(Color(swatchHex: "#A7A9AD"))))
        #expect(
            ColorSwatch(dots).content
                == .dots(
                    try #require(Color(swatchHex: "#CF7596")),
                    try #require(Color(swatchHex: "#F5F5F3"))))
        #expect(
            ColorSwatch(leopard).content
                == .leopard(
                    try #require(Color(swatchHex: "#D2A565")),
                    try #require(Color(swatchHex: "#5B3A22"))))
        #expect(
            ColorSwatch(snake).content
                == .snake(
                    try #require(Color(swatchHex: "#D2A565")),
                    try #require(Color(swatchHex: "#5B3A22"))))
    }

    @Test func unrecognizedKindAndUnusableShadesFallBackToPatternAndHexes() throws {
        let unrecognizedSplit = try decodeFact(
            ##"{ "name": "Floral", "families": ["Pink", "Green"], "pattern": "split", "hexes": ["#CF7596", "#50804C"], "drawing": { "kind": "floral", "hexes": ["#CF7596", "#50804C"] }, "from": null }"##
        )
        let unrecognizedUnknown = try decodeFact(
            ##"{ "name": "Tie dye", "families": [], "pattern": "unknown", "hexes": [], "drawing": { "kind": "tie_dye", "hexes": [] }, "from": null }"##
        )
        let stripeMissingSecond = try decodeFact(
            ##"{ "name": "Mint stripe", "families": ["Green"], "pattern": "solid", "hexes": ["#9ED9B0"], "drawing": { "kind": "stripe", "hexes": ["#9ED9B0"] }, "from": null }"##
        )
        let dotsMalformedHex = try decodeFact(
            ##"{ "name": "Dots", "families": [], "pattern": "unknown", "hexes": [], "drawing": { "kind": "dots", "hexes": ["bad", "#F5F5F3"] }, "from": null }"##
        )
        let segmentsEmpty = try decodeFact(
            ##"{ "name": "Many", "families": ["Red", "White", "Blue"], "pattern": "many", "hexes": [], "drawing": { "kind": "segments", "hexes": [] }, "from": null }"##
        )

        #expect(
            ColorSwatch(unrecognizedSplit).content
                == .split(
                    try #require(Color(swatchHex: "#CF7596")),
                    try #require(Color(swatchHex: "#50804C"))))
        #expect(ColorSwatch(unrecognizedUnknown).content == .dashed)
        #expect(
            ColorSwatch(stripeMissingSecond).content
                == .solid(try #require(Color(swatchHex: "#9ED9B0"))))
        #expect(ColorSwatch(dotsMalformedHex).content == .dashed)
        #expect(ColorSwatch(segmentsEmpty).content == .none)
    }

    @MainActor
    @Test func everyDrawingKindRendersAtEverySize() throws {
        let facts = try [
            ##"{ "name": "Clear", "families": [], "pattern": "unknown", "hexes": [], "drawing": { "kind": "clear", "hexes": [] }, "from": null }"##,
            ##"{ "name": "Multicolor", "families": [], "pattern": "unknown", "hexes": [], "drawing": { "kind": "rainbow", "hexes": [] }, "from": null }"##,
            ##"{ "name": "Segments", "families": ["White", "Green", "Silver", "Blue"], "pattern": "many", "hexes": [], "drawing": { "kind": "segments", "hexes": ["#F5F5F3", "#50804C", "#A7A9AD", "#273C60"] }, "from": null }"##,
            ##"{ "name": "Mint stripe", "families": ["Green"], "pattern": "unknown", "hexes": [], "drawing": { "kind": "stripe", "hexes": ["#9ED9B0", "#F5F5F3"] }, "from": null }"##,
            ##"{ "name": "Black plaid", "families": ["Black"], "pattern": "unknown", "hexes": [], "drawing": { "kind": "plaid", "hexes": ["#242428", "#A7A9AD"] }, "from": null }"##,
            ##"{ "name": "Pink dots", "families": ["Pink"], "pattern": "unknown", "hexes": [], "drawing": { "kind": "dots", "hexes": ["#CF7596", "#F5F5F3"] }, "from": null }"##,
            ##"{ "name": "Leopard", "families": [], "pattern": "unknown", "hexes": [], "drawing": { "kind": "leopard", "hexes": ["#D2A565", "#5B3A22"] }, "from": null }"##,
            ##"{ "name": "Snake", "families": [], "pattern": "unknown", "hexes": [], "drawing": { "kind": "snake", "hexes": ["#D2A565", "#5B3A22"] }, "from": null }"##,
        ].map(decodeFact)

        for fact in facts {
            for size in [ColorSwatch.Size.small, .medium, .large] {
                let renderer = ImageRenderer(content: ColorSwatch(fact, size: size))
                let image = try #require(renderer.cgImage)
                #expect(image.width > 0 && image.height > 0)
            }
        }
    }
}

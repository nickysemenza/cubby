import CubbyKit
import Foundation
import Testing

@testable import CubbyRecordWorkflows

/// What each choice in the color editor writes, and to which level.
@Suite("Product color draft")
struct ProductColorDraftTests {
    private static let brand = #"{ "id": "VEN-2B01", "name": "Bramble", "displayImage": null }"#
    private static let solid =
        ##"{ "name": "Fern", "families": ["Green"], "pattern": "solid", "hexes": ["#3F6B45"], "from": "brand" }"##
    private static let halves =
        ##"{ "name": "Black / Gold", "families": ["Black", "Gold"], "pattern": "split", "hexes": ["#242428", "#B69542"], "from": "word" }"##

    private func record(brand: String?, hex: String?) -> String {
        """
        { "id": "CLR-2C01", "name": "Fern",
          "brand": \(brand.map { "{ \"id\": \"\($0)\", \"name\": \"Bramble\" }" } ?? "null"),
          "family": "Green", "hex": \(hex.map { "\"\($0)\"" } ?? "null"),
          "source": "photo", "updatedAt": "2026-04-01T10:00:00.000Z" }
        """
    }

    private func facts(
        brand: String = brand, color: String = solid, own: String = "null", record: String = "null"
    ) throws -> ProductColorOut {
        try JSONDecoder.cubby().decode(
            ProductColorOut.self,
            from: Data(
                """
                { "productId": "PRD-2C01", "brand": \(brand), "color": \(color), "own": \(own),
                  "record": \(record), "productCount": 3, "unset": [],
                  "families": [
                    { "family": "Green", "hex": "#50804C" }, { "family": "Blue", "hex": "#4779AB" },
                    { "family": "Black", "hex": "#242428" }, { "family": "Gold", "hex": "#B69542" }
                  ] }
                """.utf8))
    }

    @Test func editsTheBrandColorByDefaultAndKeepsItsExactShade() throws {
        var draft = ProductColorDraft(
            try facts(record: record(brand: "VEN-2B01", hex: "#3F6B45")))
        #expect(draft.scope == .shared)
        #expect(draft.change == nil)

        draft.family = .blue
        #expect(
            draft.change
                == .shared(
                    SetColorInput(
                        name: "Fern", brandId: "VEN-2B01", family: .blue, hex: .value("#3F6B45")),
                    clearsOwn: nil))
    }

    @Test func aSharedWordLendsItsFamilyButNotItsShadeToTheBrand() throws {
        var draft = ProductColorDraft(try facts(record: record(brand: nil, hex: "#3F6B45")))
        #expect(draft.hex == nil)
        #expect(draft.shownHexes == ["#3F6B45"])

        draft.family = .blue
        #expect(draft.shownHexes == ["#4779AB"])
        #expect(
            draft.change
                == .shared(
                    SetColorInput(name: "Fern", brandId: "VEN-2B01", family: .blue, hex: .value(nil)),
                    clearsOwn: nil))
    }

    @Test func undoSendsBackTheShadeTheProductHad() throws {
        let faded = ##"{ "family": "Green", "hex": "#8FA58F", "secondaryFamily": null }"##
        #expect(
            try facts(own: faded).restoresOwn
                == SetProductColorInput(
                    productId: ProductCode("PRD-2C01"),
                    own: .init(family: .green, hex: "#8FA58F", secondaryFamily: nil)))
        #expect(
            try facts().restoresOwn
                == SetProductColorInput(productId: ProductCode("PRD-2C01"), own: nil, unset: []))
        // A shade without a family cannot be saved, so there is nothing to offer.
        let bare = ##"{ "family": null, "hex": "#8FA58F", "secondaryFamily": null }"##
        #expect(try facts(own: bare).restoresOwn == nil)
    }

    @Test func withoutABrandTheFirstChoiceEditsTheSharedWord() throws {
        var draft = ProductColorDraft(
            try facts(brand: "null", record: record(brand: nil, hex: "#3F6B45")))
        draft.hex = "#446F4A"
        #expect(
            draft.change
                == .shared(
                    SetColorInput(name: "Fern", brandId: nil, family: .green, hex: .value("#446F4A")),
                    clearsOwn: nil))
    }

    @Test func opensOnAProductsOwnShadeAndSwitchingLevelsDropsUnsavedValues() throws {
        let own = ##"{ "family": "Green", "hex": "#7A9A7E", "secondaryFamily": null }"##
        var draft = ProductColorDraft(
            try facts(own: own, record: record(brand: "VEN-2B01", hex: "#3F6B45")))
        #expect(draft.scope == .product)
        #expect(draft.clearOwn == SetProductColorInput(productId: ProductCode("PRD-2C01"), own: nil))

        draft.secondaryFamily = .gold
        #expect(draft.shownHexes == ["#7A9A7E", "#B69542"])
        #expect(
            draft.change
                == .product(
                    SetProductColorInput(
                        productId: ProductCode("PRD-2C01"),
                        own: .init(family: .green, hex: "#7A9A7E", secondaryFamily: .gold))))

        draft.select(.shared)
        #expect(draft.hex == "#3F6B45")
        #expect(draft.secondaryFamily == nil)
        #expect(draft.change == nil)
        draft.family = .blue
        #expect(
            draft.change
                == .shared(
                    SetColorInput(
                        name: "Fern", brandId: "VEN-2B01", family: .blue, hex: .value("#3F6B45")),
                    clearsOwn: draft.clearOwn))
    }

    @Test func aNameWithTwoColorsKeepsBothOnTheProductAndOneWhenShared() throws {
        var draft = ProductColorDraft(try facts(color: Self.halves))
        #expect(draft.saved.mixesNamedColors)
        #expect(draft.scope == .shared)
        #expect(draft.secondaryFamily == nil)
        #expect(draft.change == nil)
        #expect(draft.shownHexes == ["#242428", "#B69542"])
        draft.hex = "#3F6B45"
        #expect(draft.shownHexes == ["#3F6B45"])

        draft.select(.product)
        #expect(draft.secondaryFamily == .gold)
        #expect(draft.shownHexes == ["#242428", "#B69542"])
    }

    @Test func shadeSourceDescribesDrawingsInsteadOfNoShadeYet() throws {
        func source(for kind: String, pattern: String = "unknown", hexes: String = "", own: String = "null")
            throws -> String
        {
            let color = """
                { "name": "Sample", "families": [], "pattern": "\(pattern)", "hexes": [],
                  "drawing": { "kind": "\(kind)", "hexes": [\(hexes)] }, "from": null }
                """
            return try facts(color: color, own: own).shadeSource
        }

        #expect(try source(for: "clear") == "See-through")
        #expect(try source(for: "rainbow") == "Several colors")
        #expect(
            try source(
                for: "segments", pattern: "many",
                hexes: ##""#242428", "#F5F5F3", "#273C60""##) == "Several colors")
        for printKind in ["stripe", "plaid", "dots", "leopard", "snake"] {
            #expect(
                try source(for: printKind, hexes: ##""#D2A565", "#5B3A22""##) == "Patterned")
        }
        #expect(try source(for: "unknown_future_kind") == "No shade yet")
        #expect(try source(for: "unknown_future_kind", pattern: "many") == "Several colors")
        let own = ##"{ "family": "Green", "hex": "#7A9A7E", "secondaryFamily": null }"##
        #expect(try source(for: "clear", own: own) == "This product only")
    }
}

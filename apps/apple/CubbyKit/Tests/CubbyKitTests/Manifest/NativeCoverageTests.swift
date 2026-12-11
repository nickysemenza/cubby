import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

/// `NativeCoverageManifest.shared` decodes the bundled `native-coverage.json` (declared in
/// `packages/schemas/src/native-coverage.ts`) and traps when it cannot. The generator already
/// refuses an unclassified id; these tests pin the Swift side of that contract.
@Suite("NativeCoverage")
struct NativeCoverageTests {
    private let coverage = NativeCoverageManifest.shared

    @Test func handoffDecodesItsWebTargetAndReason() throws {
        let json = Data(
            #"""
            [{"status":"handoff","web":{"section":"import-agent-live","label":"Open live agent on web"},"reason":"Streams on web."},
             {"status":"handoff","web":{"query":{"view":"analytics"},"label":"Open analytics on web"},"reason":"Charts."}]
            """#.utf8)
        let decoded = try JSONDecoder().decode([NativeCoverageStatus].self, from: json)
        let live = NativeWebHandoff(
            section: "import-agent-live", label: "Open live agent on web", reason: "Streams on web.")
        let analytics = NativeWebHandoff(
            query: ["view": "analytics"], label: "Open analytics on web", reason: "Charts.")
        #expect(decoded == [.handoff(live), .handoff(analytics)])
        #expect(coverage.detailSlot["run.import-agent-live"]?.handoff?.section == "import-agent-live")
    }

    @Test func everyHandoffNamesItsSurfaceAndReason() {
        let all = [
            coverage.control, coverage.list, coverage.detail, coverage.heroAction, coverage.detailSlot,
            coverage.listSlot, coverage.structuredField, coverage.sectionAction,
        ]
        for statuses in all {
            for case .handoff(let handoff) in statuses.values {
                #expect(!handoff.label.isEmpty && !handoff.reason.isEmpty)
            }
        }
    }

    /// Native draws no per-renderer list view: a `generic` list renderer prints the text the row
    /// carries at the field's `labelPath`, or its option label, so a field with neither would draw
    /// nothing.
    @Test func everyGenericListRendererFieldDeclaresALabelPath() {
        var missing: [String] = []
        for descriptor in EntityCatalog.all {
            for field in descriptor.fields {
                guard let renderer = field.listRenderer,
                    coverage.list[renderer.rawValue] == .generic, field.labelPath == nil,
                    field.kind != .enum, field.valueOptions == nil
                else { continue }
                missing.append("\(descriptor.key.rawValue).\(field.key) (\(renderer.rawValue))")
            }
        }
        #expect(missing.isEmpty, "\(missing)")
    }

    @Test func serverComposedLabelsResolveFromTheRowTheServerSends() throws {
        let product = try #require(EntityCatalog.all.first { $0.key == .product })
        let expected = try #require(product.fields.first { $0.key == "ledgerExpectedQuantity" })
        let row: JSONValue = ["ledgerExpectedQuantityLabel": "6 +2? −1?"]
        #expect(expected.labelPath == "ledgerExpectedQuantityLabel")
        #expect(row.pathText(try #require(expected.labelPath)) == "6 +2? −1?")

        let meal = try #require(EntityCatalog.all.first { $0.key == .meal })
        let recipes = try #require(meal.fields.first { $0.key == "recipes" })
        let mealRow: JSONValue = [
            "recipes": [["recipe": ["name": "Soup"]], ["recipe": ["name": "Bread"]]]
        ]
        #expect(mealRow.pathText(try #require(recipes.labelPath)) == "Soup, Bread")

        // Each Purchase pair keeps its own state; the row's strongest state cannot say which.
        let email = try #require(EntityCatalog.all.first { $0.key == .email })
        let links = try #require(email.fields.first { $0.key == "purchaseLinks" })
        let emailRow: JSONValue = [
            "purchaseLinks": [
                ["purchaseId": "PUR-AAAA", "state": "linked", "label": "PUR-AAAA (Linked)"],
                ["purchaseId": "PUR-BBBB", "state": "dismissed", "label": "PUR-BBBB (Dismissed)"],
            ]
        ]
        #expect(
            emailRow.pathText(try #require(links.labelPath))
                == "PUR-AAAA (Linked), PUR-BBBB (Dismissed)")
    }
}

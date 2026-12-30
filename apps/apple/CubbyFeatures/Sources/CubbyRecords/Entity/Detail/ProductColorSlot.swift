import CubbyAPI
import CubbyAPISupport
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordWorkflows
import SwiftUI

/// A product's shade under its color field: the swatch, where the shade comes from and the editor
/// that corrects the brand's color or only this product.
struct ProductColorSlot: View {
    /// The product's stored color overrides. The slot shows what they resolve to and its editor
    /// sets them, so the record does not list them again as raw fields.
    static let overrideFields: Set<String> = [
        "colorFamily", "secondaryColorFamily", "colorSwatchHex", "secondaryColorSwatchHex",
    ]

    let productID: ProductCode

    @Environment(AppModel.self) private var appModel
    @State private var saved: ProductColorOut?
    @State private var isEditing = false

    init(productID: ProductCode, initial: ProductColorOut? = nil) {
        self.productID = productID
        _saved = State(initialValue: initial)  // state-init-ok: previews start loaded
    }

    /// The field this slot sits under: the color name, or the family when there is no name.
    static func hostField(in raw: JSONValue) -> String {
        let name = raw["color"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? "colorFamily" : "color"
    }

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            if let saved {
                HStack(spacing: CubbyTokens.Space.sm) {
                    ColorSwatch(saved.color)
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        if !saved.color.families.isEmpty {
                            Text(saved.color.families.map(\.rawValue).joined(separator: " · "))
                        }
                        Text(saved.shadeSource.map { "Shade from: \($0)" } ?? "Shade not known")
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    .font(.caption)
                    .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
            Spacer(minLength: CubbyTokens.Space.sm)
            Button("Edit color") { isEditing = true }
                .buttonStyle(.borderless)
                .frame(minHeight: CubbyTokens.hitTarget)
                .accessibilityIdentifier("detail.product.color.editShade")
        }
        .task(id: productID) { if saved == nil { await load() } }
        .reloadsForEntityChanges(of: [.product, .vendor]) { await load() }
        .sheet(isPresented: $isEditing) {
            ProductColorEditorSheet(productID: productID) {
                appModel.recordEntityMutation(keys: [.product, .inventory])
            }
        }
    }

    /// The color name above still reads without this, and the editor reports its own load failure.
    private func load() async {
        guard let latest = try? await appModel.client.productColor(of: productID) else { return }
        saved = latest
    }
}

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
    let productID: ProductCode

    @Environment(AppModel.self) private var appModel
    @State private var saved: ProductColorOut?
    @State private var isEditing = false

    init(productID: ProductCode, initial: ProductColorOut? = nil) {
        self.productID = productID
        _saved = State(initialValue: initial)  // state-init-ok: previews start loaded
    }

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            if let saved {
                HStack(spacing: CubbyTokens.Space.sm) {
                    ColorSwatch(saved.color)
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(
                            saved.color.families.isEmpty
                                ? "No family"
                                : saved.color.families.map(\.rawValue).formatted(.list(type: .and)))
                        Text(saved.shadeSource)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    .font(.caption)
                    .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
            Spacer(minLength: CubbyTokens.Space.sm)
            Button("Edit shade") { isEditing = true }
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

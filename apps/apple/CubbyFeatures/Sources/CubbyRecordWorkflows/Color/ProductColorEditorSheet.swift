import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Corrects a product's color from the Closet or its record. The brand's color is the default, so
/// one correction reaches every product in it; the other choice sets this product apart.
package struct ProductColorEditorSheet: View {
    private let productID: ProductCode
    private let productNote: String?
    private let onSaved: @MainActor (ProductColorUndo?) -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var draft: ProductColorDraft?
    @State private var loadFailure: ErrorDiagnostic?
    @State private var saveFailure: ErrorDiagnostic?
    @State private var isLoading = false
    @State private var isSaving = false
    @State private var dismissal = DraftDismissalState()

    /// - Parameters:
    ///   - initial: Color facts the caller already read; the sheet loads them when nil.
    ///   - productNote: Who else a change to only this product reaches.
    ///   - onSaved: Gets what puts the change back, when it can be.
    package init(
        productID: ProductCode,
        initial: ProductColorOut? = nil,
        productNote: String? = nil,
        onSaved: @escaping @MainActor (ProductColorUndo?) -> Void
    ) {
        self.productID = productID
        self.productNote = productNote
        self.onSaved = onSaved
        _draft = State(initialValue: initial.map(ProductColorDraft.init))  // state-init-ok: sheet draft
    }

    private var isDirty: Bool { draft?.isDirty == true }

    package var body: some View {
        NavigationStack {
            Group {
                if let draft {
                    ProductColorForm(
                        draft: Binding(get: { self.draft ?? draft }, set: { self.draft = $0 }),
                        productNote: productNote, failure: saveFailure,
                        clearOwn: { Task { await clearOwn() } }
                    )
                    .disabled(isSaving)
                } else if let loadFailure {
                    LoadFailureView(title: "Could not load color", diagnostic: loadFailure) {
                        await load()
                    }
                } else {
                    LoadingIndicator(label: "Loading color")
                }
            }
            .navigationTitle("Edit shade")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dismissal.request(isDirty: isDirty, isSaving: isSaving, dismiss: dismiss)
                    }
                    .disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if isSaving {
                        LoadingIndicator.spinner(label: "Saving color")
                    } else {
                        Button("Save") { Task { await save() } }
                            .disabled(draft?.change == nil)
                            .accessibilityIdentifier("productColor.save")
                    }
                }
            }
            .draftDismissal(
                $dismissal, isDirty: isDirty, isSaving: isSaving, confirmInteractiveDismissal: true
            ) { dismiss() }
        }
        .nativeSheet(.editor)
        .task { if draft == nil { await load() } }
        .accessibilityIdentifier("productColor.editor")
    }

    private func load() async {
        guard !isLoading else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            draft = ProductColorDraft(try await appModel.client.productColor(of: productID))
            loadFailure = nil
        } catch {
            loadFailure = appModel.handleInlineError(error, context: "Load product color")
        }
    }

    private func save() async {
        guard let draft, let change = draft.change else { return }
        await write { client in
            switch change {
            case .shared(let input, let clearsOwn):
                let color = try await client.setColor(input)
                if let clearsOwn { try await client.setProductColor(clearsOwn) }
                return ProductColorUndo(
                    color: color, own: clearsOwn == nil ? nil : draft.saved.restoresOwn)
            case .product(let input):
                try await client.setProductColor(input)
                return ProductColorUndo(own: draft.saved.restoresOwn)
            }
        }
    }

    private func clearOwn() async {
        guard let draft else { return }
        await write { client in
            try await client.setProductColor(draft.clearOwn)
            return ProductColorUndo(own: draft.saved.restoresOwn)
        }
    }

    private func write(_ operation: (CubbyClient) async throws -> ProductColorUndo?) async {
        guard !isSaving else { return }
        isSaving = true
        saveFailure = nil
        defer { isSaving = false }
        do {
            let undo = try await operation(appModel.client)
            onSaved(undo)
            dismiss()
        } catch {
            saveFailure = appModel.handleInlineError(error, context: "Save product color")
        }
    }
}

/// The editor's fields, apart from loading and saving so previews can show every state.
package struct ProductColorForm: View {
    @Binding var draft: ProductColorDraft
    let productNote: String?
    let failure: ErrorDiagnostic?
    let clearOwn: () -> Void

    @Environment(\.self) private var environment

    package init(
        draft: Binding<ProductColorDraft>, productNote: String? = nil,
        failure: ErrorDiagnostic? = nil, clearOwn: @escaping () -> Void
    ) {
        _draft = draft
        self.productNote = productNote
        self.failure = failure
        self.clearOwn = clearOwn
    }

    private var saved: ProductColorOut { draft.saved }

    package var body: some View {
        Form {
            if let failure {
                Section {
                    Label("Couldn’t save color", icon: .warning)
                        .foregroundStyle(CubbyTokens.warningInk)
                    DiagnosticMessage(diagnostic: failure)
                }
            }
            Section {
                HStack(spacing: CubbyTokens.Space.md) {
                    if (saved.color.pattern == .many || saved.color.resolvedDrawing != nil),
                        !draft.isDirty
                    {
                        // The fields start on the first of its families, which is not the color.
                        ColorSwatch(saved.color, size: .large)
                    } else {
                        ColorSwatch(hexes: draft.shownHexes, size: .large)
                    }
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(saved.color.displayName ?? "No color yet")
                            .font(.headline)
                        Text(saved.shadeSource)
                            .font(.footnote)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
                .accessibilityElement(children: .combine)
            }
            scopeSection
            shadeSection
            if saved.own != nil {
                Section {
                    Button(saved.brand == nil ? "Use shared color" : "Use brand color", action: clearOwn)
                        .accessibilityIdentifier("productColor.clearOwn")
                } footer: {
                    Text("Removes this product’s own shade.")
                }
            }
        }
        .formStyle(.grouped)
    }

    @ViewBuilder
    private var scopeSection: some View {
        if let title = saved.sharedColorTitle {
            Section {
                Picker(
                    "Change it for",
                    selection: Binding(get: { draft.scope }, set: { draft.select($0) })
                ) {
                    scopeChoice(title, detail: sharedDetail).tag(ProductColorDraft.Scope.shared)
                    scopeChoice("Only this product", detail: "Faded, dyed or mislabeled")
                        .tag(ProductColorDraft.Scope.product)
                }
                .pickerStyle(.inline)
                .labelsHidden()
            } header: {
                Text("Change it for")
            } footer: {
                if let scopeNote { Text(scopeNote) }
            }
        }
    }

    private var sharedDetail: String {
        let count = saved.productCount == 1 ? "1 product" : "\(saved.productCount) products"
        return saved.brand == nil
            ? "\(count), plus brands without their own shade"
            : "\(count) in this color"
    }

    private var scopeNote: String? {
        switch draft.scope {
        case .shared: saved.own == nil ? nil : "This product will use this color again."
        case .product: productNote
        }
    }

    private func scopeChoice(_ title: String, detail: String) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(title)
            Text(detail)
                .font(.footnote)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    private var shadeSection: some View {
        Section {
            familyPicker("Family", emptyLabel: "Not set", selection: $draft.family)
            if draft.family != nil {
                shadePicker
                if draft.hex != nil {
                    Button("Clear exact shade") { draft.hex = nil }
                }
                if draft.scope == .product {
                    familyPicker(
                        "Second family", emptyLabel: "None", selection: $draft.secondaryFamily)
                }
            }
        } footer: {
            if saved.colorName == nil {
                Text("Add a color name to share this shade with other products.")
            } else if draft.scope == .shared, saved.mixesNamedColors {
                Text("Each color in this name has its own shade. Saving gives the name one shade.")
            }
        }
    }

    private func familyPicker(
        _ title: String, emptyLabel: String, selection: Binding<ProductColorFamily?>
    ) -> some View {
        Picker(title, selection: selection) {
            Text(emptyLabel).tag(ProductColorFamily?.none)
            ForEach(saved.families, id: \.family) { choice in
                HStack(spacing: CubbyTokens.Space.sm) {
                    ColorSwatch(hexes: [choice.hex], size: .small)
                    Text(choice.family.rawValue)
                }
                .tag(ProductColorFamily?.some(choice.family))
            }
        }
        #if os(iOS)
            .pickerStyle(.navigationLink)
        #endif
    }

    private var shadePicker: some View {
        ColorPicker(
            "Shade",
            selection: Binding(
                get: { draft.shownHexes.first.flatMap(Color.init(swatchHex:)) ?? CubbyTokens.well },
                set: { color in
                    let hex = color.swatchHex(in: environment)
                    // The system picker reports the color it opened on; that is not a choice.
                    if draft.shownHexes.first != hex { draft.hex = hex }
                }
            ),
            supportsOpacity: false)
    }
}

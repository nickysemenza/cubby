import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

struct RecipeIdentitySection: View {
    let row: EntityRow

    @State private var showingVariant = false
    @State private var editingServings = false
    @State private var undoRefresh = 0
    @State private var savedVariant: RecipeSummaryModel.RelatedRecipe?

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            FoodHistoryButton(subject: .recipe(.init(recipeId: row.id)))
            FoodEditUndoSection(
                subject: .recipe(.init(recipeId: row.id)),
                refreshToken: undoRefresh)
            if let source = RecipeSummaryModel.forkSource(in: row.raw) {
                LabeledContent("Forked from") { recipeLink(source) }
            }
            let variants = RecipeSummaryModel.variants(in: row.raw, adding: savedVariant)
            if !variants.isEmpty {
                DisclosureGroup("Variants (\(variants.count))") {
                    ForEach(variants) { recipeLink($0) }
                }
            }
            ForEach(RecipeSummaryModel.warningMessages(in: row.raw), id: \.self) {
                NutritionWarningLine(message: $0)
            }
            Menu {
                Button("Edit servings & yield…") { editingServings = true }
                Button("Save as variant…") { showingVariant = true }
            } label: {
                Text("Recipe actions")
                    .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
        }
        .sheet(isPresented: $editingServings) {
            FoodIdentityEditorSheet(
                reference: .init(key: .recipe, id: row.id),
                subject: .recipe(.init(recipeId: row.id)), initialField: "servings",
                onSave: { undoRefresh += 1 })
        }
        .sheet(isPresented: $showingVariant) {
            SaveRecipeVariantSheet(row: row) { variant in savedVariant = variant }
        }
    }

    private func recipeLink(_ recipe: RecipeSummaryModel.RelatedRecipe) -> some View {
        RecordReferenceLink(ref: .init(entity: .recipe, id: recipe.id, title: recipe.name))
    }
}

private struct SaveRecipeVariantSheet: View {
    let row: EntityRow
    let onSave: (RecipeSummaryModel.RelatedRecipe) -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var cloneImage = true
    @State private var isSaving = false
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Variant name", text: $name)
                    Toggle("Use original cover image", isOn: $cloneImage)
                } footer: {
                    Text(
                        "The new recipe keeps a link to \(row.title). Its ingredients and method start as a copy."
                    )
                }
                if let errorMessage {
                    Text(errorMessage).foregroundStyle(CubbyTokens.destructive)
                }
            }
            .disabled(isSaving)
            .navigationTitle("Save as variant")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSaving ? "Saving…" : "Save") {
                        guard !isSaving else { return }
                        isSaving = true
                        Task { await save() }
                    }
                    .disabled(isSaving || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .interactiveDismissDisabled(isSaving)
        .onAppear { if name.isEmpty { name = "\(row.title) (variant)" } }
        #if os(macOS)
            .frame(minWidth: 440, minHeight: 280)
        #endif
    }

    private func save() async {
        defer { isSaving = false }
        errorMessage = nil
        do {
            let draft = try RecipeVariantDraft.make(
                name: name.trimmingCharacters(in: .whitespacesAndNewlines), from: row.raw)
            let saved = try await appModel.client.saveRecipeAsVariant(
                .init(sourceRecipeId: row.id, recipe: draft, cloneSourceImage: cloneImage))
            appModel.recordEntityMutation(keys: [.recipe])
            onSave(.init(id: saved.id, name: saved.name))
            dismiss()
        } catch {
            errorMessage = error.userMessage
        }
    }
}

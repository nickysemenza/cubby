import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

struct PreparationProductChoices: View {
    private struct Product: Identifiable {
        let id: String
        let name: String
        let detail: String?
    }

    private struct Options: Identifiable {
        let line: PreparationProductDecisions.Line
        let ingredientName: String
        let products: [Product]
        var id: String { line.id }
    }

    private struct Selection: Hashable {
        let snapshot: PreparationProductDecisions
        let path: String
        let productID: String?

        var decisions: [String: JSONValue] { snapshot.replacingProduct(at: path, with: productID) }
    }

    let snapshot: PreparationProductDecisions
    let before: MacroRollup
    let client: CubbyClient
    let save: (PreparationProductDecisions, [String: JSONValue]) async throws -> Void

    @State private var expanded = false
    @State private var options: [Options]?
    @State private var loadError: String?
    @State private var selection: Selection?
    @State private var preview: MacroRollup?
    @State private var previewError: String?
    @State private var saveError: String?
    @State private var conflict = false

    var body: some View {
        DisclosureGroup("Batch product choices", isExpanded: $expanded) {
            Text("Product choices apply to this batch and its leftovers.")
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)

            if let loadError {
                NutritionWarningLine(message: loadError)
                Button("Retry loading products") { Task { await loadOptions() } }
            } else if let options {
                if options.isEmpty {
                    Text("No linked products are available for the ingredient lines editable here.")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                ForEach(options) { row in
                    choiceRow(row, allRows: options)
                }
            } else {
                ProgressView("Loading linked products…")
            }

            if let selection, selection.snapshot == snapshot {
                review(selection)
            }
            if let saveError {
                NutritionWarningLine(message: saveError)
            }
        }
        .task(id: expanded ? snapshot : nil) {
            guard expanded else { return }
            await loadOptions()
        }
        .task(id: selection) {
            guard let selection else { return }
            await loadPreview(selection)
        }
    }

    private func choiceRow(_ row: Options, allRows: [Options]) -> some View {
        let savedID = snapshot.saved[row.id]?["productId"]?.stringValue
        let active = selection.flatMap { $0.path == row.id && $0.snapshot == snapshot ? $0 : nil }
        let productID = active == nil ? savedID : active?.productID
        let matching = allRows.filter {
            $0.ingredientName == row.ingredientName && $0.line.context == row.line.context
        }
        let occurrence =
            matching.count > 1
            ? matching.firstIndex(where: { $0.id == row.id }).map { "Line \($0 + 1) of \(matching.count)" }
            : nil
        let context = [row.line.context.isEmpty ? nil : row.line.context, occurrence]
            .compactMap { $0 }.joined(separator: " · ")
        let productLabel =
            row.products.first(where: { $0.id == productID })?.name
            ?? (productID == nil ? "Any linked product" : "Saved product unavailable")
        return LabeledContent {
            Menu(productLabel) {
                Button("Any linked product") { choose(nil, row: row, savedID: savedID) }
                ForEach(row.products) { product in
                    Button {
                        choose(product.id, row: row, savedID: savedID)
                    } label: {
                        Text(product.name)
                        if let detail = product.detail { Text(detail) }
                    }
                }
            }
            .disabled(conflict)
            .accessibilityLabel("Product for \(row.ingredientName), \(context)")
            .accessibilityValue(productLabel)
        } label: {
            Text(row.ingredientName)
            if !context.isEmpty { Text(context) }
        }
    }

    private func choose(_ id: String?, row: Options, savedID: String?) {
        let next = id == savedID ? nil : Selection(snapshot: snapshot, path: row.id, productID: id)
        guard next != selection else { return }
        preview = nil
        previewError = nil
        saveError = nil
        selection = next
    }

    @ViewBuilder
    private func review(_ selection: Selection) -> some View {
        if let previewError {
            NutritionWarningLine(message: previewError)
            Button("Retry estimate") { Task { await loadPreview(selection) } }
        } else if let preview {
            LabeledContent("Whole batch now", value: nutritionLabel(before))
            LabeledContent("With this choice", value: nutritionLabel(preview))
            Button("Save batch product choice") {
                Task { await saveSelection(selection) }
            }
            .disabled(conflict)
        } else {
            ProgressView("Calculating batch nutrition…")
        }
        Button("Discard product change") {
            self.selection = nil
            preview = nil
            previewError = nil
        }
    }

    private func nutritionLabel(_ totals: MacroRollup) -> String {
        "\(totals.label(.calories)) · \(totals.label(.protein)) protein"
    }

    private func loadOptions() async {
        options = nil
        loadError = nil
        do {
            guard let recipe = try await client.row(EntityCatalog[.recipe], id: snapshot.recipeID)?.raw,
                recipe["sections"]?.arrayValue != nil
            else { throw PreparationProductError.recipeUnavailable }

            var ingredients: [String: JSONValue] = [:]
            var rows: [Options] = []
            for line in snapshot.lines(in: recipe) {
                if ingredients[line.ingredientID] == nil {
                    guard
                        let ingredient = try await client.row(
                            EntityCatalog[.ingredient], id: line.ingredientID)?.raw,
                        ingredient["product"]?.arrayValue != nil
                    else { throw PreparationProductError.ingredientUnavailable }
                    ingredients[line.ingredientID] = ingredient
                }
                let ingredient = ingredients[line.ingredientID]
                let comparison = IngredientNutritionComparison(ingredient?["nutritionComparison"])
                let products = (ingredient?["product"]?.arrayValue ?? []).compactMap { raw -> Product? in
                    guard let id = raw["id"]?.stringValue else { return nil }
                    let candidate = comparison?.products.first { $0.id == id }
                    let detail = candidate.flatMap { item in
                        comparison.map { item.batchChoiceDetail(unit: $0.unit) }
                    }
                    return Product(
                        id: id,
                        name: candidate?.name ?? raw.recordValue("name")?.stringValue ?? "Unnamed product",
                        detail: detail)
                }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
                if !products.isEmpty || snapshot.saved[line.id]?["productId"] != nil {
                    rows.append(
                        Options(
                            line: line,
                            ingredientName: ingredient?.recordValue("name")?.stringValue ?? "Ingredient",
                            products: products))
                }
            }
            try Task.checkCancellation()
            options = rows
        } catch {
            if !Task.isCancelled { loadError = error.userMessage }
        }
    }

    private func loadPreview(_ selection: Selection) async {
        preview = nil
        previewError = nil
        do {
            let result = try await client.explainRecipeCosting(
                .init(
                    id: selection.snapshot.recipeID,
                    decisions: JSONValue.object(selection.decisions).decoded()))
            try Task.checkCancellation()
            guard self.selection == selection else { return }
            preview = selection.snapshot.preview(MacroRollup(totals: result.computed.totals))
        } catch {
            if !Task.isCancelled, self.selection == selection { previewError = error.userMessage }
        }
    }

    private func saveSelection(_ selection: Selection) async {
        saveError = nil
        do {
            try await save(selection.snapshot, selection.decisions)
            self.selection = nil
            preview = nil
        } catch {
            if let issue = error as? PreparationProductError, case .batchChanged = issue {
                conflict = true
            }
            saveError = error.userMessage
        }
    }
}

extension IngredientNutritionComparison.Product {
    func batchChoiceDetail(unit: String) -> String {
        let basis = servingNutrition == nil ? unit : "serving"
        let quantity = basis == "serving" ? 1.0 : 100.0
        var parts = [basis == "serving" ? "Per serving" : "Per 100 " + (unit == "ml" ? "mL" : unit)]
        if let weight = servingWeight, weight.bounds != nil {
            parts.append(MeasuredText.label(weight, style: .grams))
        }
        for key in ["kcal", "protein"] {
            let value = amount(key, quantity: quantity, unit: basis)
            guard value.bounds != nil else { continue }
            let label = MeasuredText.label(value, style: key == "kcal" ? .calories : .grams)
            parts.append(key == "kcal" ? label : label + " protein")
            if let source = source(for: key), !parts.contains(source) { parts.append(source) }
        }
        return parts.count > 1 ? parts.joined(separator: " · ") : "Nutrition unavailable"
    }
}

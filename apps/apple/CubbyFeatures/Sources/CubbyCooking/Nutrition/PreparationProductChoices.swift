import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

struct PreparationProductChoices: View {
    private struct Product: Identifiable {
        let id: String
        let name: String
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
                    Button(product.name) { choose(product.id, row: row, savedID: savedID) }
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
                let products = (ingredient?["product"]?.arrayValue ?? []).compactMap { raw -> Product? in
                    guard let id = raw["id"]?.stringValue else { return nil }
                    return Product(id: id, name: raw.recordValue("name")?.stringValue ?? "Unnamed product")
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
            // Use the shared operation transport for this query, which has no typed native method.
            let transport = CubbyDebugClient(baseURL: client.baseURL, credentials: client.credentials)
            let input = try JSONEncoder().encode(
                selection.snapshot.previewBody(decisions: selection.decisions))
            let data = try await transport.call(operationID: "recipe.explainCosting", input: input)
            let result = try JSONDecoder().decode(JSONValue.self, from: data)
            try Task.checkCancellation()
            guard self.selection == selection else { return }
            preview = try selection.snapshot.preview(from: result)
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

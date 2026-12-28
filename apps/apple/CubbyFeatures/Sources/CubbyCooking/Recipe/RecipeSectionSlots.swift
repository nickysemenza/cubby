import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// `ingredient.nutrition-product`: what this ingredient holds across the products that could supply it
/// (`nutritionComparison`). A server without the comparison names one product instead
/// (`nutritionProduct`), shown as that product's figures and not as the ingredient's.
package struct IngredientNutritionProductSlot: View {
    let row: EntityRow

    package init(row: EntityRow) {
        self.row = row
    }

    package var body: some View {
        if let comparison = IngredientNutritionComparison(row.raw["nutritionComparison"]) {
            IngredientNutritionComparisonView(
                comparison: comparison,
                recipeQuantity: comparison.recipeQuantity(from: row.raw["recipeUsages"]))
        } else if let chosen = row.raw["nutritionProduct"], let display = chosen["display"],
            display["title"]?.stringValue != nil
        {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text("From one product, used for this ingredient")
                    .font(.caption).foregroundStyle(.secondary)
                if let productID = chosen["productId"]?.stringValue {
                    NavigationLink(value: Route.entityDetail(.product, id: productID)) {
                        Text(FoodIdentityPresentation.productCaption(chosen))
                            .frame(minHeight: CubbyTokens.touchTarget)
                    }
                }
                ProductNutritionFacts(display: display)
            }
        } else {
            Text(
                "No nutrition on file — none of this ingredient's products carries a USDA food or a package label."
            )
            .foregroundStyle(.secondary)
        }
    }
}

/// `cookbook.toc`: which ingredients the book's recipes use most, from `recipe.getIngredientUsage`
/// scoped to this cookbook (the share is the server's rounded percent), and the stored extraction's
/// report, which the server words (`cookbook.extraction-report`) and stays open.
/// A book in the retired format has no readable report, as on web.
package struct CookbookContentsSlot: View {
    let cookbookID: String
    let extraction: FieldEnvelope?
    var rowLimit: Int? = nil
    var onOpenAll: (() -> Void)? = nil
    var showsExtractionReport = true
    private var hasReadableExtraction: Bool? {
        extraction?.effectiveValue?.boolValue.map { !$0 }
    }
    @Environment(AppModel.self) private var appModel
    @State private var usage: IngredientUsage?
    @State private var error: String?

    package init(
        cookbookID: String,
        extraction: FieldEnvelope?,
        rowLimit: Int? = nil,
        onOpenAll: (() -> Void)? = nil,
        showsExtractionReport: Bool = true
    ) {
        self.cookbookID = cookbookID
        self.extraction = extraction
        self.rowLimit = rowLimit
        self.onOpenAll = onOpenAll
        self.showsExtractionReport = showsExtractionReport
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if let usage {
                CookbookContentsList(usage: usage, rowLimit: rowLimit, onOpenAll: onOpenAll)
            } else if let error {
                InlineLoadFailure(message: error) { await load() }
            } else {
                LoadingIndicator(label: "Loading contents")
            }
            if showsExtractionReport {
                if hasReadableExtraction == true {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                        CubbySectionHeader("Extraction report", style: .group)
                        ReportDetailSlot(slot: .cookbookExtractionReport, id: cookbookID)
                            .transformPreference(DetailSectionEmpty.self) { $0 = false }
                    }
                    .accessibilityIdentifier("cookbook.extractionReport")
                } else if hasReadableExtraction == false {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                        CubbySectionHeader("Extraction report", style: .group)
                        CubbyEmptyState("No readable extraction report", style: .inline)
                    }
                } else {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                        CubbySectionHeader("Extraction report", style: .group)
                        if let field = EntityCatalog[.cookbook].field("needsReextract") {
                            CubbyEmptyState(
                                FieldEnvelopePresentation.emptyLabel(extraction, field: field),
                                style: .inline
                            )
                        }
                    }
                }
            }
        }
        .task(id: cookbookID) { await load() }
    }

    private func load() async {
        error = nil
        do {
            let loaded = try await appModel.client.ingredientUsage(
                .init(cookbookId: CookbookShortcode(cookbookID)))
            guard !Task.isCancelled else { return }
            usage = loaded
        } catch {
            guard !Task.isCancelled else { return }
            Diagnostics.report(error, context: "Cookbook contents")
            self.error = error.userMessage
        }
    }
}

struct CookbookContentsList: View {
    let usage: IngredientUsage
    var rowLimit: Int? = nil
    var onOpenAll: (() -> Void)? = nil
    @State private var visibleCount = 25

    var body: some View {
        if usage.rows.isEmpty {
            Text("No ingredient usage to show. Add recipes with ingredients to see usage counts.")
                .foregroundStyle(.secondary)
        } else {
            let cap = rowLimit ?? visibleCount
            Text("\(usage.rows.count) ingredients across \(ValueFormat.number(usage.totalRecipes)) recipes")
                .font(.caption).foregroundStyle(.secondary)
            ForEach(usage.rows.prefix(cap), id: \.ingredientId) { row in
                NavigationLink(value: Route.entityDetail(.ingredient, id: row.ingredientId)) {
                    LabeledContent(row.name, value: usageLabel(row))
                        .frame(minHeight: CubbyTokens.touchTarget)
                }
                .buttonStyle(.plain)
            }
            if usage.rows.count > cap {
                if let onOpenAll, rowLimit != nil {
                    Button("View all \(usage.rows.count) ingredients") { onOpenAll() }
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(CubbyTokens.interaction)
                        .buttonStyle(.plain)
                        .frame(minHeight: CubbyTokens.hitTarget)
                } else {
                    Button("Show \(min(25, usage.rows.count - visibleCount)) more ingredients") {
                        visibleCount += 25
                    }
                }
            }
        }
    }

    /// The denominator is stated so the share never reads as a share of ingredients.
    private func usageLabel(_ row: IngredientUsageRowsItem) -> String {
        let count = ValueFormat.number(row.recipeCount)
        let total = ValueFormat.number(usage.totalRecipes)
        return "\(count) of \(total) recipes · \(ValueFormat.number(row.sharePercent))%"
    }
}

/// `cookbook.import-progress`: how much of the book's source has become recipes (from the record),
/// and, once opened, the server's section: the source recipes not yet imported with a command to
/// add each (or all) and a confirmed Reprocess. Both write through existing recipe operations.
package struct CookbookImportProgressSlot: View {
    let row: EntityRow
    @State private var open = false

    package init(row: EntityRow) {
        self.row = row
    }

    package var body: some View {
        let imported = row.raw.recordValue("recipeCount")?.doubleValue
        let source = row.raw.recordValue("sourceRecipeCount")?.doubleValue
        let retired = row.raw.recordValue("needsReextract")?.boolValue
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if retired == true {
                Label(
                    "Extracted with a retired format. Re-extract from the EPUB on web to restore the source, its run report, and sub-recipe links.",
                    icon: .warning
                )
                .font(.caption).foregroundStyle(CubbyTokens.warning)
            }
            if let imported, let source {
                if source > 0 {
                    ProgressMeter(fraction: imported / source)
                }
                Text(
                    "\(ValueFormat.number(imported)) of \(ValueFormat.number(source)) source recipes imported."
                )
                .font(.caption).foregroundStyle(.secondary)
            }
            ForEach(["recipeCount", "sourceRecipeCount", "needsReextract"], id: \.self) { key in
                if let field = EntityCatalog[.cookbook].field(key) {
                    let envelope = FieldEnvelope.of(row.raw, key: key)
                    let value = row.raw.recordValue(key)
                    if value == nil || value == .null || envelope?.isUpdating == true
                        || envelope?.unsupportedKinds.isEmpty == false
                    {
                        HStack {
                            if value == nil || value == .null {
                                LabeledContent(
                                    field.label,
                                    value: FieldEnvelopePresentation.emptyLabel(envelope, field: field)
                                )
                                .font(.caption).foregroundStyle(.secondary)
                            }
                            FieldValueStatus(raw: row.raw, field: field)
                        }
                    }
                }
            }
            // An unavailable format decision cannot enable reprocessing.
            if retired == false {
                DisclosureGroup("Add or reprocess recipes", isExpanded: $open) {
                    if open {
                        ReportDetailSlot(slot: .cookbookImportProgress, id: row.id)
                            .transformPreference(DetailSectionEmpty.self) { $0 = false }
                    }
                }
                .accessibilityIdentifier("cookbook.importProgress")
            }
        }
    }
}

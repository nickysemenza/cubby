import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// An ingredient's `nutritionComparison` reports what one amount holds across its alternatives.
struct IngredientNutritionComparison {
    struct Product: Identifiable {
        let id: String
        let name: String
        let isStocked: Bool
        let display: JSONValue?
        let formulationKey: String
        let lowerFor: Set<String>
        let upperFor: Set<String>
        let referenceFDCID: Int?
        let servingWeight: MeasuredAmount?

        init?(_ raw: JSONValue) {
            guard let id = raw["productId"]?.stringValue else { return nil }
            self.id = id
            name = FoodIdentityPresentation.productCaption(raw)
            isStocked = raw["stocked"]?.boolValue == true
            display = raw["display"]
            formulationKey = raw["formulationKey"]?.stringValue ?? id
            lowerFor = Set(raw["lowerFor"]?.arrayValue?.compactMap(\.stringValue) ?? [])
            upperFor = Set(raw["upperFor"]?.arrayValue?.compactMap(\.stringValue) ?? [])
            referenceFDCID = raw["referenceFdcId"]?.doubleValue.flatMap { Int(exactly: $0) }
            servingWeight = raw["weight"].map { MeasuredAmount(json: $0) }
        }

        func source(for nutrient: String) -> String? {
            switch display?["source"]?.stringValue {
            case "usda": return "USDA"
            case "label":
                let row = display?["rows"]?.arrayValue?.first { $0["key"]?.stringValue == nutrient }
                if row?["inferred"]?.boolValue == true { return "Zero inferred from package label" }
                if row?["label"]?.stringValue?.hasSuffix(" · USDA") == true { return "USDA supplement" }
                return "Package label"
            default: return nil
            }
        }
    }

    struct Formulation: Identifiable {
        let id: String
        let packages: [Product]
    }

    struct Evidence {
        let bounds: MeasuredBounds
        let isPoint: Bool
        let lowest: [Formulation]
        let highest: [Formulation]
        let mean: Double?
        let covered: Int
        let total: Int
        let basisQuantity: Double
    }

    let unit: String
    let products: [Product]
    private let per100: [String: MeasuredAmount]
    private let estimates: [String: JSONValue]
    private let servingRaw: JSONValue?
    private var basisQuantity: Double { unit == "serving" ? 1 : 100 }

    var unitLabel: String { unit == "ml" ? "mL" : unit }

    init?(_ raw: JSONValue?, servingBasis: Bool = false) {
        guard let raw, let unit = raw["unit"]?.stringValue,
            (servingBasis ? unit == "serving" : ["g", "ml"].contains(unit)),
            case .object(let estimates) = raw["per100"] ?? .null
        else { return nil }
        let products = (raw["products"]?.arrayValue ?? []).compactMap(Product.init)
        guard !products.isEmpty else { return nil }
        self.unit = unit
        self.estimates = estimates
        servingRaw = raw["serving"]
        self.products = products
        per100 = estimates.mapValues { MeasuredAmount(json: $0) }
    }

    func amount(_ key: String, quantity: Double) -> MeasuredAmount {
        (per100[key] ?? .missing).scaled(by: quantity / basisQuantity)
    }

    func evidence(_ key: String, quantity: Double) -> Evidence? {
        let nutrient = amount(key, quantity: quantity)
        guard let basis = per100[key]?.bounds, let bounds = nutrient.bounds else { return nil }
        let coverage = estimates[key]?["coverage"]
        let lower = products.filter {
            $0.lowerFor.contains(key) || (basis.isPoint && $0.upperFor.contains(key))
        }
        let upper = basis.isPoint ? [] : products.filter { $0.upperFor.contains(key) }
        let lowerID = coverage?["lowerProductId"]?.stringValue
        let upperID = coverage?["upperProductId"]?.stringValue
        return Evidence(
            bounds: bounds, isPoint: basis.isPoint,
            lowest: formulations(lower, representative: lowerID ?? (basis.isPoint ? upperID : nil)),
            highest: basis.isPoint ? [] : formulations(upper, representative: upperID),
            mean: coverage?["mean"]?.doubleValue.map { $0 * (quantity / basisQuantity) },
            covered: nutrient.covered,
            total: nutrient.alternatives, basisQuantity: basisQuantity)
    }

    private func formulations(_ matched: [Product], representative: String?) -> [Formulation] {
        // Older records name one endpoint product and have no per-package match flags.
        let candidates = matched.isEmpty ? products.filter { $0.id == representative } : matched
        let grouped = Dictionary(grouping: candidates, by: \.formulationKey)
        return candidates.compactMap { product in
            let key = product.formulationKey
            guard let packages = grouped[key], packages.first?.id == product.id else { return nil }
            return Formulation(id: key, packages: packages)
        }
    }

    /// Each alternative supplies its own package serving, calculated by the server.
    func comparison(for amountUnit: String) -> IngredientNutritionComparison? {
        let normalized = amountUnit.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalized == unit || (unit == "serving" && normalized == "servings") { return self }
        guard ["serving", "servings"].contains(normalized),
            let servingRaw, let nutrition = servingRaw["nutrition"],
            let servingProducts = servingRaw["products"]?.arrayValue
        else { return nil }
        let rows: [JSONValue] = servingProducts.compactMap { supplied in
            guard let id = supplied["productId"]?.stringValue,
                let product = products.first(where: { $0.id == id }),
                case .object(var fields) = supplied
            else { return nil }
            fields["name"] = .string(product.name)
            fields["stocked"] = .bool(product.isStocked)
            if let display = product.display { fields["display"] = display }
            return .object(fields)
        }
        return IngredientNutritionComparison(
            ["unit": "serving", "per100": nutrition, "products": .array(rows)],
            servingBasis: true)
    }

    /// A recipe preset is meaningful when every use specifies the same single amount in this basis.
    func recipeQuantity(from usages: JSONValue?) -> Double? {
        guard let usages = usages?.arrayValue, let first = usages.first,
            let amount = recipeAmount(in: first), usages.allSatisfy({ recipeAmount(in: $0) == amount })
        else { return nil }
        return amount
    }

    private func recipeAmount(in usage: JSONValue) -> Double? {
        guard let amounts = usage["amounts"]?.arrayValue, amounts.count == 1, let amount = amounts.first,
            amount["unit"]?.stringValue == unit, let value = amount["value"]?.doubleValue,
            value.isFinite, value > 0, amount["upperValue"] == nil || amount["upperValue"] == .null
        else { return nil }
        return value
    }

    func preview(quantity: Double, unit: String, estimated: Bool) -> MacroRollup? {
        guard let comparison = comparison(for: unit), quantity.isFinite, quantity > 0 else { return nil }
        var rollup = MacroRollup()
        rollup.entryCount = 1
        rollup.hasEstimates = estimated
        for nutrient in DiaryNutrient.allCases {
            rollup[nutrient] = comparison.amount(nutrient.manualKey, quantity: quantity)
        }
        return DiaryNutrient.allCases.contains { rollup[$0].bounds != nil } ? rollup : nil
    }
}

extension FoodIdentityPresentation {
    static func productCaption(_ product: JSONValue) -> String {
        let name = product["name"]?.stringValue ?? "Product"
        guard let maker = product["brandName"]?.stringValue, !maker.isEmpty else { return name }
        return "\(name) by \(maker)"
    }
}

struct IngredientNutritionComparisonView: View {
    let comparison: IngredientNutritionComparison
    var recipeQuantity: Double?

    @State private var quantityOverride: String?

    private var defaultQuantity: Double { recipeQuantity ?? 100 }
    private var quantityText: String { quantityOverride ?? quantityLabel(defaultQuantity) }
    private var quantity: Double? {
        guard let quantityOverride else { return defaultQuantity }
        guard let value = try? Double(quantityOverride, format: .number), value.isFinite, value > 0 else {
            return nil
        }
        return value
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            quantityField
            if let quantity {
                IngredientNutritionFacts(comparison: comparison, quantity: quantity)
            } else {
                Text("Enter an amount above zero.").font(.caption).foregroundStyle(.secondary)
            }
            DisclosureGroup(comparison.products.count == 1 ? "Product and source" : "Compare products") {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    ForEach(comparison.products) { product in
                        DisclosureGroup {
                            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                                ProductNutritionFacts(display: product.display)
                                NavigationLink(value: Route.entityDetail(.product, id: product.id)) {
                                    Text("Open product").frame(minHeight: CubbyTokens.hitTarget)
                                }
                            }
                            .padding(.top, CubbyTokens.Space.xs)
                        } label: {
                            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                                Text(product.name)
                                if product.isStocked { StatusPill(text: "In stock", tone: .positive) }
                            }
                            .font(.subheadline)
                        }
                    }
                }
                .padding(.top, CubbyTokens.Space.xs)
            }
        }
    }

    private func quantityLabel(_ value: Double) -> String {
        value.formatted(.number.grouping(.never).precision(.significantDigits(1...17)))
    }

    private var quantityField: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text("For").foregroundStyle(.secondary)
                TextField("Amount", text: Binding(get: { quantityText }, set: { quantityOverride = $0 }))
                    #if os(iOS)
                        .keyboardType(.decimalPad)
                    #endif
                    .multilineTextAlignment(.trailing)
                    .frame(minWidth: 56, maxWidth: 96, minHeight: CubbyTokens.hitTarget)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .background(CubbyTokens.well, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.well))
                    .accessibilityLabel("Amount in \(comparison.unit == "ml" ? "milliliters" : "grams")")
                Text(comparison.unitLabel)
            }
            if quantity != 100 {
                Button("Use 100 \(comparison.unitLabel)") { quantityOverride = "100" }
                    .font(.caption)
                    .buttonStyle(.borderless)
                    .frame(minHeight: CubbyTokens.hitTarget)
            }
            if let recipeQuantity, quantity != recipeQuantity {
                Button("Use recipe amount") { quantityOverride = nil }
                    .font(.caption)
                    .buttonStyle(.borderless)
                    .frame(minHeight: CubbyTokens.hitTarget)
            } else if let recipeQuantity, recipeQuantity != 100 {
                Text("Amount used in recipes")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .font(.subheadline)
    }
}

struct IngredientNutritionFacts: View {
    let comparison: IngredientNutritionComparison
    let quantity: Double
    var estimated = false

    @State private var selection: NutrientCatalogItem?

    private static let core = [
        "kcal", "fat", "saturated_fat", "cholesterol", "sodium", "carbs", "fiber", "protein",
    ]

    private var nutrients: [NutrientCatalogItem] {
        let catalog = NutrientCatalogItem.all
        let core = Self.core.compactMap { key in catalog.first { $0.key == key } }
        return core
            + catalog.filter { item in
                guard !Self.core.contains(item.key) else { return false }
                let amount = comparison.amount(item.key, quantity: quantity)
                return amount.bounds != nil || amount.hasPending
            }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text("Nutrition Facts").font(.headline).accessibilityAddTraits(.isHeader)
            let count = comparison.products.count
            Text(
                "Per \(quantity.formatted(.number.precision(.significantDigits(1...10)))) \(comparison.unitLabel) · \(count) \(count == 1 ? "product" : "products")"
            )
            .font(.caption)
            .foregroundStyle(.secondary)
            Divider()
            ForEach(nutrients) { item in
                let amount = comparison.amount(item.key, quantity: quantity)
                let fact = NutrientFact(
                    id: item.key, label: item.label, amount: amount, style: item.style,
                    estimated: estimated, dailyValue: amount.isPartial ? nil : item.dailyValue)
                if amount.bounds != nil {
                    Button {
                        selection = item
                    } label: {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            NutrientRow(fact: fact)
                            Image(.info).font(.caption).foregroundStyle(CubbyTokens.interaction)
                                .accessibilityHidden(true)
                        }
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Shows nutrition evidence")
                } else {
                    NutrientRow(fact: fact).frame(minHeight: CubbyTokens.hitTarget)
                }
                Divider()
            }
        }
        .sheet(item: $selection) { item in
            if let evidence = comparison.evidence(item.key, quantity: quantity) {
                IngredientNutrientEvidenceSheet(
                    item: item, evidence: evidence, quantity: quantity, unit: comparison.unitLabel)
            }
        }
    }
}

private struct IngredientNutrientEvidenceSheet: View {
    let item: NutrientCatalogItem
    let evidence: IngredientNutritionComparison.Evidence
    let quantity: Double
    let unit: String

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section("Basis") {
                    Text(
                        "Per \(quantity.formatted(.number.precision(.significantDigits(1...10)))) \(unit), scaled from \(evidence.basisQuantity.formatted()) \(unit)."
                    )
                    if evidence.total == 1, evidence.covered == 1 {
                        Text("One formulation reports this nutrient.")
                    } else if evidence.total > 0 {
                        Text("\(evidence.covered) of \(evidence.total) formulations report this nutrient.")
                        if evidence.covered < evidence.total {
                            Text("Formulations with missing figures could fall outside these bounds.")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    if let mean = evidence.mean {
                        LabeledContent("Mean of reporting formulations", value: figure(mean))
                    }
                }
                endpoint(
                    evidence.isPoint ? "Reported amount" : "Lowest reported", evidence.bounds.lower,
                    evidence.lowest)
                if !evidence.isPoint {
                    endpoint("Highest reported", evidence.bounds.upper, evidence.highest)
                }
            }
            .navigationTitle(item.label)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
        }
    }

    private func endpoint(
        _ title: String, _ amount: Double, _ formulations: [IngredientNutritionComparison.Formulation]
    ) -> some View {
        Section {
            if formulations.isEmpty {
                Text("Product evidence is unavailable.").foregroundStyle(.secondary)
            }
            ForEach(formulations) { formulation in
                if formulation.packages.count > 1 {
                    Text("Same formulation").font(.caption).foregroundStyle(.secondary)
                }
                ForEach(formulation.packages) { product in
                    NavigationLink(value: Route.entityDetail(.product, id: product.id)) {
                        productEvidence(product)
                    }
                }
            }
        } header: {
            Text("\(title) · \(figure(amount))")
        }
    }

    private func productEvidence(_ product: IngredientNutritionComparison.Product) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(product.name)
            if let weight = product.servingWeight, weight.bounds != nil {
                Text("1 serving = \(MeasuredText.label(weight, style: .grams))")
                    .font(.caption).foregroundStyle(.secondary)
            }
            let source = product.source(for: item.key)
            if let source {
                let basis = product.display?["basis"]?.stringValue
                let origin = product.referenceFDCID == nil ? source : "Generic USDA reference"
                Text([origin, basis].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let description = product.display?["usda"]?["description"]?.stringValue,
                product.display?["source"]?.stringValue == "usda"
                    || product.source(for: item.key) == "USDA supplement"
            {
                Text(description).font(.caption).foregroundStyle(.secondary)
            }
            if let note = product.display?["sourceNote"]?.stringValue, !note.isEmpty {
                Text(note).font(.caption).foregroundStyle(.secondary)
            }
        }
        .frame(minHeight: CubbyTokens.hitTarget)
    }

    private func figure(_ value: Double) -> String {
        "\(value.formatted(.number.precision(.significantDigits(1...6)))) \(item.unit)"
    }
}

/// One product's `nutritionDisplay`: its source, its stated figures and where they come from.
struct ProductNutritionFacts: View {
    let display: JSONValue?

    var body: some View {
        let rows = (display?["rows"]?.arrayValue ?? []).compactMap(NutritionDisplayFacts.Row.init)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if let title = display?["title"]?.stringValue {
                Text(title).font(.caption).foregroundStyle(.secondary)
            }
            NutritionDisplayFacts(basis: display?["basis"]?.stringValue ?? "", rows: rows)
            ForEach(
                [display?["inferenceEvidence"]?.stringValue, display?["sourceNote"]?.stringValue]
                    .compactMap { $0 }, id: \.self
            ) {
                Text($0).font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}

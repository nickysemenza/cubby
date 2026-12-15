import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// An ingredient's `nutritionComparison`: what 100 g or 100 mL holds across every product that could
/// supply it. The products are alternatives, so their figures bound one amount and never add up.
struct IngredientNutritionComparison {
    struct Product: Identifiable {
        let id: String
        let name: String
        let isStocked: Bool
        let display: JSONValue?
    }

    let unit: String
    let per100: [String: MeasuredAmount]
    let products: [Product]
    /// Products with a calorie figure, of those compared; nil when the server does not say.
    let calorieCoverage: (known: Int, total: Int)?
    let meanCalories: Double?
    let lowestCalorieProduct: String?
    let highestCalorieProduct: String?

    /// Nil on a server without the comparison, or when there is nothing to compare.
    init?(_ raw: JSONValue?) {
        guard let raw, let unit = raw["unit"]?.stringValue,
            case .object(let estimates) = raw["per100"] ?? .null
        else { return nil }
        self.unit = unit
        per100 = estimates.mapValues { MeasuredAmount(json: $0) }
        let products = (raw["products"]?.arrayValue ?? []).compactMap { product in
            product["productId"]?.stringValue.map { id in
                Product(
                    id: id, name: FoodIdentityPresentation.productCaption(product),
                    isStocked: product["stocked"]?.boolValue == true, display: product["display"])
            }
        }
        guard !products.isEmpty else { return nil }
        self.products = products
        let coverage = estimates["kcal"]?["coverage"]
        calorieCoverage =
            if let known = coverage?["alternativesCovered"]?.doubleValue,
                let total = coverage?["alternativesTotal"]?.doubleValue
            { (Int(known), Int(total)) } else { nil }
        meanCalories = coverage?["mean"]?.doubleValue
        func name(_ key: String) -> String? {
            let id = coverage?[key]?.stringValue
            return products.first { $0.id == id }?.name
        }
        lowestCalorieProduct = name("lowerProductId")
        highestCalorieProduct = name("upperProductId")
    }

    func amount(_ key: String, quantity: Double) -> MeasuredAmount {
        (per100[key] ?? .missing).scaled(by: quantity / 100)
    }
}

extension FoodIdentityPresentation {
    static func productCaption(_ product: JSONValue) -> String {
        let name = product["name"]?.stringValue ?? "Product"
        guard let maker = product["brandName"]?.stringValue, !maker.isEmpty else { return name }
        return "\(name) by \(maker)"
    }
}

/// The ingredient overview: an amount the person can change, the key figures for it as ranges across
/// products, how much is known, and then each product's own label or USDA figures.
struct IngredientNutritionComparisonView: View {
    let comparison: IngredientNutritionComparison

    @State private var quantityText = "100"
    @State private var showsAll = false

    private static let keyNutrients = [DiaryNutrient.calories, .protein, .carbs, .fat]

    private var quantity: Double? {
        guard let value = try? Double(quantityText, format: .number), value.isFinite, value > 0 else {
            return nil
        }
        return value
    }

    private var unitLabel: String { comparison.unit == "ml" ? "mL" : comparison.unit }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            quantityField
            if let quantity {
                NutrientGrid(
                    facts: Self.keyNutrients.map {
                        NutrientFact(
                            id: $0.manualKey, label: $0.label,
                            amount: comparison.amount($0.manualKey, quantity: quantity), style: $0.style)
                    }, prominent: true)
                evidence(quantity: quantity)
                DisclosureGroup("All nutrients", isExpanded: $showsAll) {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                        NutrientCatalogRows(excluding: Set(Self.keyNutrients.map(\.manualKey))) {
                            comparison.amount($0.key, quantity: quantity)
                        }
                    }
                    .padding(.top, CubbyTokens.Space.xs)
                }
            } else {
                Text("Enter an amount above zero.").font(.caption).foregroundStyle(.secondary)
            }
            products
        }
    }

    private var quantityField: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            Text("For").foregroundStyle(.secondary)
            TextField("Amount", text: $quantityText)
                #if os(iOS)
                    .keyboardType(.decimalPad)
                #endif
                .multilineTextAlignment(.trailing)
                .frame(minWidth: 56, maxWidth: 96, minHeight: CubbyTokens.hitTarget)
                .padding(.horizontal, CubbyTokens.Space.sm)
                .background(CubbyTokens.well, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.well))
                .accessibilityLabel("Amount in \(comparison.unit == "ml" ? "milliliters" : "grams")")
            Text(unitLabel)
            if quantity != 100 {
                Button("Reset to 100 \(unitLabel)") { quantityText = "100" }
                    .font(.caption)
                    .buttonStyle(.borderless)
                    .frame(minHeight: CubbyTokens.hitTarget)
            }
        }
        .font(.subheadline)
    }

    private func evidence(quantity: Double) -> some View {
        let count = comparison.products.count
        let scope =
            count == 1
            ? "From one product linked to this ingredient."
            : "Range across \(count) products. This is not a package label."
        let coverage = comparison.calorieCoverage.flatMap { known, total in
            known < total
                ? "Calories are known for \(known) of \(total) products; the rest could fall outside this range."
                : nil
        }
        let mean = comparison.meanCalories.flatMap { mean -> String? in
            guard count > 1 else { return nil }
            let amount = MeasuredAmount(known: mean * quantity / 100)
            return "Average \(MeasuredText.label(amount, style: .calories)) across products with a figure."
        }
        let ends: String? =
            if let low = comparison.lowestCalorieProduct, let high = comparison.highestCalorieProduct,
                low != high
            { "Fewest calories: \(low). Most: \(high)." } else { nil }
        return VStack(alignment: .leading, spacing: 2) {
            ForEach([scope, coverage, mean, ends].compactMap { $0 }, id: \.self) { Text($0) }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var products: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text("Products").cubbyEyebrow().accessibilityAddTraits(.isHeader)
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
                            .font(.subheadline)
                            .multilineTextAlignment(.leading)
                        if product.isStocked { StatusPill(text: "In stock", tone: .positive) }
                    }
                }
            }
        }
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

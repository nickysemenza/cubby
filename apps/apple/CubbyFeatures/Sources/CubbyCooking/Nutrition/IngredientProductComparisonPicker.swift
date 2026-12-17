import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The selection only opens evidence for one product on this ingredient screen.
struct IngredientProductComparisonPicker: View {
    let comparison: IngredientNutritionComparison
    let quantity: Double

    @State private var selectedID: String?

    private var selected: IngredientNutritionComparison.Product? {
        comparison.products.first { $0.id == selectedID }
    }

    var body: some View {
        DisclosureGroup(comparison.products.count == 1 ? "Product and source" : "Compare products") {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                let basis = quantity.formatted(.number.precision(.significantDigits(1...10)))
                Text("Per \(basis) \(comparison.unitLabel) · Choose a product to preview here.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if comparison.products.count > 1 {
                    range("kcal", title: "Calories", style: .calories)
                    range("protein", title: "Protein", style: .grams)
                }
                ForEach(comparison.products) { product in
                    option(product)
                    if selected?.id == product.id {
                        ProductNutritionFacts(display: product.display)
                        NavigationLink(value: Route.entityDetail(.product, id: product.id)) {
                            Text("Open product")
                                .frame(minHeight: CubbyTokens.hitTarget)
                        }
                    }
                    Divider()
                }
            }
            .padding(.top, CubbyTokens.Space.sm)
        }
    }

    private func option(_ product: IngredientNutritionComparison.Product) -> some View {
        let isSelected = selected?.id == product.id
        return Button {
            selectedID = isSelected ? nil : product.id
        } label: {
            HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                Image(isSelected ? CubbyIcon.success : CubbyIcon.incomplete)
                    .foregroundStyle(isSelected ? CubbyTokens.interaction : Color.secondary)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(product.name).font(.subheadline.weight(.semibold))
                    if product.isStocked {
                        StatusPill(text: "In stock", tone: .positive)
                    }
                    if let weight = product.servingWeight, weight.bounds != nil {
                        Text("1 serving weighs \(MeasuredText.label(weight, style: .grams))")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .accessibilityLabel(
                                "One serving weighs \(MeasuredText.spoken(weight, style: .grams))")
                    }
                    metric("Calories", key: "kcal", style: .calories, product: product)
                    metric("Protein", key: "protein", style: .grams, product: product)
                }
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityHint(isSelected ? "Closes product source details" : "Opens product source details")
    }

    private func metric(
        _ title: String, key: String, style: MeasureStyle, product: IngredientNutritionComparison.Product
    ) -> some View {
        let amount = product.amount(key, quantity: quantity, unit: comparison.unit)
        let figure = MeasuredText.label(amount, style: style)
        let spoken = MeasuredText.spoken(amount, style: style)
        let source = amount.bounds == nil ? nil : product.source(for: key)
        return Text([title, figure, source].compactMap { $0 }.joined(separator: " · "))
            .font(.caption)
            .foregroundStyle(.secondary)
            .accessibilityLabel([title, spoken, source].compactMap { $0 }.joined(separator: ", "))
    }

    @ViewBuilder
    private func range(_ key: String, title: String, style: MeasureStyle) -> some View {
        if let evidence = comparison.evidence(key, quantity: quantity),
            !evidence.bounds.isPoint, evidence.bounds.spread.isFinite
        {
            IngredientComparisonRangePlot(title: title, style: style, evidence: evidence)
        }
    }
}

private struct IngredientComparisonRangePlot: View {
    let title: String
    let style: MeasureStyle
    let evidence: IngredientNutritionComparison.Evidence

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text("\(title) · \(label(evidence.bounds.lower)) to \(label(evidence.bounds.upper))")
                .font(.caption.weight(.semibold))
            HStack(spacing: 0) {
                Circle().frame(width: 7, height: 7)
                Rectangle().frame(height: 2)
                Circle().frame(width: 7, height: 7)
            }
            .foregroundStyle(CubbyTokens.interaction)
            .overlay {
                if let mean = evidence.mean, (evidence.bounds.lower...evidence.bounds.upper).contains(mean) {
                    GeometryReader { geometry in
                        let fraction = (mean - evidence.bounds.lower) / evidence.bounds.spread
                        Circle()
                            .fill(CubbyTokens.interaction)
                            .frame(width: 11, height: 11)
                            .position(
                                x: 3.5 + max(0, geometry.size.width - 7) * CGFloat(fraction),
                                y: geometry.size.height / 2)
                    }
                }
            }
            .accessibilityHidden(true)
            if let mean = evidence.mean {
                Text("Mean of reporting formulations · \(label(mean))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            suppliers("Lowest reported", evidence.lowest)
            suppliers("Highest reported", evidence.highest)
        }
        .accessibilityElement(children: .combine)
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    private func label(_ amount: Double) -> String {
        MeasuredText.label(MeasuredAmount(known: amount), style: style)
    }

    private func suppliers(
        _ endpoint: String, _ formulations: [IngredientNutritionComparison.Formulation]
    ) -> some View {
        let names = formulations.flatMap(\.packages).map(\.name)
        let suppliers = names.isEmpty ? "Product evidence unavailable" : names.formatted(.list(type: .and))
        return Text("\(endpoint) · \(suppliers)")
            .font(.caption)
            .foregroundStyle(.secondary)
    }
}

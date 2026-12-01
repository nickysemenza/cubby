import CubbyKit
import SwiftUI

/// Renders the server's `nutritionDisplay` (source, basis, rows); which source leads is not decided here.
struct ProductNutritionDetailSlot: View {
    let row: EntityRow

    private var display: Result<ProductNutritionDisplay, any Error> {
        Result {
            guard let value = row.raw.recordValue("nutritionDisplay") else {
                throw DecodingError.dataCorrupted(
                    .init(
                        codingPath: [],
                        debugDescription: "Product.nutritionDisplay: required presentation is missing"))
            }
            return try value.decoded(ProductNutritionDisplay.self)
        }
    }

    var body: some View {
        switch display {
        case .success(let display): nutritionContents(display)
        case .failure(let error):
            Text(error.userMessage).foregroundStyle(FieldGuideTokens.destructive)
                .task { Diagnostics.report(error, context: "product.nutrition-display") }
        }
    }

    @ViewBuilder private func nutritionContents(_ display: ProductNutritionDisplay) -> some View {
        if display.rows.isEmpty {
            Text(display.title).foregroundStyle(.secondary)
        } else {
            VStack(alignment: .leading, spacing: FieldGuideTokens.Space.sm) {
                Text(display.title).font(.headline)
                Text(display.basis).font(.caption).foregroundStyle(.secondary)
                ForEach(display.rows, id: \.key) { nutrient in
                    LabeledContent(
                        nutrient.label,
                        value: nutrient.inferred
                            ? "0 · inferred from label"
                            : nutrient.amount.formatted(.number.precision(.fractionLength(0...3))))
                }
                if let evidence = display.inferenceEvidence {
                    Text(evidence).font(.caption).foregroundStyle(.secondary)
                }
                if let source = display.sourceNote {
                    Text(source).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }
}

struct ProductUnitMappingsDetailSlot: View {
    let row: EntityRow
    private var mappings: [JSONValue] { row.raw["unitMappings"]?.arrayValue ?? [] }

    var body: some View {
        if mappings.isEmpty {
            Text("No unit conversions recorded.").foregroundStyle(.secondary)
        } else {
            ForEach(Array(mappings.enumerated()), id: \.offset) { indexed in
                let mapping = indexed.element
                VStack(alignment: .leading, spacing: FieldGuideTokens.Space.xs) {
                    Text("\(amount(mapping["a"])) = \(amount(mapping["b"]))")
                    if let source = mapping["source"]?.stringValue {
                        Text(source).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    private func amount(_ value: JSONValue?) -> String {
        guard let number = value?["value"]?.doubleValue, let unit = value?["unit"]?.stringValue else {
            return "Unknown amount"
        }
        return "\(number.formatted(.number.precision(.fractionLength(0...6)))) \(unit)"
    }
}

#Preview("Nutrition") { Form { ProductNutritionDetailSlot(row: EntityScreenFixture.product.detailRow) } }
#Preview("Unit mappings") {
    Form { ProductUnitMappingsDetailSlot(row: EntityScreenFixture.product.detailRow) }
}

import CubbyAppCore
import CubbyAppServices
import CubbyCooking
import CubbyDesignSystem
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
            Text(error.userMessage).foregroundStyle(CubbyTokens.destructive)
                .task { Diagnostics.report(error, context: "product.nutrition-display") }
        }
    }

    @ViewBuilder private func nutritionContents(_ display: ProductNutritionDisplay) -> some View {
        if display.rows.isEmpty {
            Text(display.title).foregroundStyle(.secondary)
        } else {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text(display.title).font(.headline)
                NutritionDisplayFacts(
                    basis: display.basis,
                    rows: display.rows.map {
                        .init(key: $0.key, label: $0.label, amount: $0.amount, isInferred: $0.inferred)
                    })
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
            CubbyEmptyState("No unit conversions recorded.", style: .inline)
        } else {
            ForEach(
                mappings.stableKeyed {
                    "\(amount($0["a"]))=\(amount($0["b"]))|\($0["source"]?.stringValue ?? "")"
                }
            ) { entry in
                let mapping = entry.value
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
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
        return ValueFormat.amount(unit: unit, value: number, upperValue: value?["upperValue"]?.doubleValue)
    }
}

import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// External USDA JSON has no scalar detail projection. Preserve its supplied names, units and
/// values; never reconstruct nutrition from nutrient codes or convert serving amounts here.
struct USDASummaryFields: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let keys: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            ForEach(keys, id: \.self) { key in
                if let field = descriptor.field(key), let value = row.raw[key], value != .null {
                    switch key {
                    case "foodInfo":
                        text("Description", value["description"])
                        dataType(value["data_type"])
                    case "nutritionInfo":
                        let nutrients = value["nutrientSummary"]?.arrayValue ?? []
                        ForEach(
                            nutrients.prefix(4).stableKeyed { $0["name"]?.stringValue ?? "" }
                        ) { entry in
                            let nutrient = entry.value
                            if let name = nutrient["name"]?.stringValue,
                                let amount = nutrient["amount"]?.doubleValue,
                                let unit = nutrient["unit"]?.stringValue
                            {
                                LabeledContent(name, value: ValueFormat.amount(unit: unit, value: amount))
                            } else {
                                Text("Unsupported USDA nutrient value").font(.caption)
                            }
                        }
                        if nutrients.isEmpty {
                            Text("Nutrient summary unavailable").foregroundStyle(.secondary)
                        }
                        if nutrients.count > 4 {
                            DisclosureGroup("All \(nutrients.count) nutrients") {
                                RawRecordDisclosure(raw: value)
                            }
                        }
                    case "portionInfoRaw":
                        let portions = value.arrayValue ?? []
                        ForEach(
                            portions.prefix(3).stableKeyed {
                                "\($0["modifier"]?.stringValue ?? ""):\($0["gram_weight"]?.doubleValue ?? 0)"
                            }
                        ) { entry in
                            let portion = entry.value
                            if let grams = portion["gram_weight"]?.doubleValue,
                                let amount = portion["amount"]?.doubleValue
                            {
                                LabeledContent(
                                    "\(ValueFormat.number(amount)) \(portion["modifier"]?.stringValue ?? "portion")",
                                    value: ValueFormat.amount(unit: "g", value: grams))
                            } else {
                                Text("Unsupported USDA portion value").font(.caption)
                            }
                        }
                        if portions.count > 3 {
                            DisclosureGroup("All \(portions.count) portions") {
                                RawRecordDisclosure(raw: value)
                            }
                        }
                    case "brandedFoodInfo":
                        text("Brand", value["brand_name"])
                        text("Brand owner", value["brand_owner"])
                        text("Barcode", value["gtin_upc"])
                        DisclosureGroup("Brand information") { RawRecordDisclosure(raw: value) }
                    case "legacyFoodInfo":
                        text("NDB number", value["ndb_number"])
                    case "inferredUnitMappings":
                        let mappings = value.arrayValue ?? []
                        ForEach(
                            mappings.prefix(6).stableKeyed {
                                "\($0["fromUnit"]?.stringValue ?? ""):\($0["toUnit"]?.stringValue ?? ""):\($0["factor"]?.doubleValue ?? 0)"
                            }
                        ) { entry in
                            let mapping = entry.value
                            if let from = mapping["fromUnit"]?.stringValue,
                                let to = mapping["toUnit"]?.stringValue,
                                let factor = mapping["factor"]?.doubleValue
                            {
                                LabeledContent(
                                    "1 \(from)",
                                    value: ValueFormat.amount(unit: to, value: factor))
                            } else {
                                Text("Unsupported unit conversion").font(.caption)
                            }
                        }
                        if mappings.count > 6 {
                            DisclosureGroup("All \(mappings.count) conversions") {
                                RawRecordDisclosure(raw: value)
                            }
                        }
                    default:
                        FieldsSectionView(
                            descriptor: descriptor, row: row, keys: [field.key], exactKeys: true,
                            showsUnrecordedSummary: false, showsFieldIcons: false)
                    }
                }
            }
        }
        .font(.subheadline)
    }

    /// FoodData Central's data type in words. The source token stays in help and VoiceOver, and
    /// an unlisted token shows verbatim rather than being guessed at.
    @ViewBuilder private func dataType(_ value: JSONValue?) -> some View {
        if let raw = value?.stringValue, !raw.isEmpty {
            let labels = [
                "foundation_food": "Foundation", "sr_legacy_food": "SR Legacy",
                "survey_fndds_food": "Survey (FNDDS)", "branded_food": "Branded",
            ]
            LabeledContent("Data type", value: labels[raw] ?? raw)
                .help(raw)
                .accessibilityValue(labels[raw].map { "\($0), \(raw)" } ?? raw)
        }
    }

    @ViewBuilder private func text(_ label: String, _ value: JSONValue?) -> some View {
        if let text = value?.stringValue, !text.isEmpty {
            LabeledContent(label, value: text)
        } else if let number = value?.doubleValue {
            LabeledContent(label, value: ValueFormat.number(number))
        }
    }
}

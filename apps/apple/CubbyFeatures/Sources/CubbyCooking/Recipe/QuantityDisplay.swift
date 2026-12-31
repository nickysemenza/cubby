import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// A recipe amount with a touch target for authored and built-in equivalents.
package struct QuantityDisplay: View {
    private let text: String
    private let equivalents: [String]
    @State private var showsEquivalents = false

    package init(
        _ primary: IngredientParser.Amount, authored: [IngredientParser.Amount] = [],
        factor: Double = 1, text: String? = nil
    ) {
        let scaled = RecipeScaling.scale(primary, by: factor)
        let label = text ?? Self.label(scaled)
        self.text = label
        let units: [String] =
            switch RecipePortion.unitKind(primary.unit) {
            case "weight": ["g", "kg", "oz", "lb"]
            case "volume": ["mL", "L", "tsp", "tbsp", "cup", "fl oz"]
            default: []
            }
        var seen: Set<String> = [label, Self.label(scaled)]
        equivalents =
            (authored.map { RecipeScaling.scale($0, by: factor) }
            + units.compactMap { RecipePortion.convert(scaled, to: $0) }).compactMap(Self.equivalentLabel)
            .filter { seen.insert($0).inserted }
    }

    package var body: some View {
        if equivalents.isEmpty {
            Text(text)
        } else {
            Button {
                showsEquivalents = true
            } label: {
                Text(text)
                    .underline(pattern: .dot)
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(SharedCopy.Quantity.unitEquivalents)
            .popover(isPresented: $showsEquivalents) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    HStack {
                        Text(SharedCopy.Quantity.unitEquivalents).font(.headline)
                        Spacer(minLength: CubbyTokens.Space.lg)
                        Button("Done") { showsEquivalents = false }
                    }
                    Text(text).font(.subheadline.weight(.semibold))
                    ForEach(equivalents, id: \.self) { value in
                        Text(value)
                    }
                }
                .font(.cubbyData)
                .padding(CubbyTokens.Space.md)
                .frame(minWidth: 220)
                .presentationDetents([.medium])
            }
        }
    }

    private static func label(_ amount: IngredientParser.Amount) -> String {
        let lower = ValueFormat.displayQuantity(value: amount.value, unit: amount.unit)
        guard let upperValue = amount.upperValue, upperValue != amount.value else { return lower }
        return lower + " – " + ValueFormat.displayQuantity(value: upperValue, unit: amount.unit)
    }

    static func equivalentLabel(_ amount: IngredientParser.Amount) -> String? {
        let values = [amount.value, amount.upperValue].compactMap { $0 }
        for value in values where value > 0 {
            let display = ValueFormat.displayQuantity(value: value, unit: amount.unit)
            if display.hasPrefix("<") || display.hasPrefix("0 ") { return nil }
        }
        return label(amount)
    }
}

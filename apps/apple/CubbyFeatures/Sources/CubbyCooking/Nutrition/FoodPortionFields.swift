import CubbyDesignSystem
import SwiftUI

struct FoodPortionFields: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let amountLabel: String
    let unitLabel: String
    let draft: () -> FoodPortionContext.Draft
    let setDraft: (FoodPortionContext.Draft) -> Void
    let portionContext: FoodPortionContext

    var body: some View {
        let layout =
            dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.xs))
            : AnyLayout(HStackLayout(spacing: CubbyTokens.Space.sm))
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            layout {
                TextField(
                    amountLabel,
                    text: Binding(
                        get: { draft().valueText },
                        set: { value in
                            var current = draft()
                            current.valueText = value
                            setDraft(current)
                        })
                )
                .monospacedDigit()
                #if os(iOS)
                    .keyboardType(.decimalPad)
                    .frame(minHeight: 44)
                #endif
                Picker(
                    unitLabel,
                    selection: Binding(
                        get: { draft().unit },
                        set: { setDraft(portionContext.changing(draft(), to: $0)) })
                ) {
                    ForEach(portionContext.options(including: draft().unit), id: \.self) { option in
                        Text(portionContext.label(for: option)).tag(option)
                    }
                }
                .pickerStyle(.menu)
                .labelsHidden()
                #if os(iOS)
                    .frame(minHeight: 44)
                #endif
            }
            if let equivalent = portionContext.equivalent(for: draft().unit),
                let resolved = portionContext.resolved(draft()), resolved != equivalent
            {
                Text(resolved.label).font(.footnote).foregroundStyle(.secondary)
            }
            if portionContext.allowsCustomUnits, case .custom(let unit) = draft().unit,
                !portionContext.standardOptions.contains(draft().unit)
            {
                TextField(
                    "Unit name",
                    text: Binding(
                        get: { unit },
                        set: { value in
                            var current = draft()
                            current.unit = .custom(value)
                            setDraft(current)
                        })
                )
                .textFieldStyle(.roundedBorder)
            }
        }
    }
}

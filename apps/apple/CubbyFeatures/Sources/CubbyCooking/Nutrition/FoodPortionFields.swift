import CubbyDesignSystem
import SwiftUI

struct FoodPortionFields: View {
    let amountLabel: String
    let unitLabel: String
    let draft: () -> FoodPortionContext.Draft
    let setDraft: (FoodPortionContext.Draft) -> Void
    let portionContext: FoodPortionContext

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(spacing: CubbyTokens.Space.sm) {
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

extension View {
    /// Inline navigation title, Cancel / async Confirm toolbar, and interactive dismiss guard
    /// shared by nutrition logging and portion sheets.
    func nutritionSheetChrome(
        title: String,
        confirmTitle: String,
        isSaving: Bool,
        canConfirm: Bool,
        onCancel: @escaping () -> Void,
        onConfirm: @escaping () async -> Void
    ) -> some View {
        navigationTitle(title)
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                        .disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(confirmTitle) {
                        Task { await onConfirm() }
                    }
                    .disabled(!canConfirm || isSaving)
                }
            }
            .interactiveDismissDisabled(isSaving)
    }
}

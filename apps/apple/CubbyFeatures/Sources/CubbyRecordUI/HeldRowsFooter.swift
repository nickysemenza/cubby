import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// What an overview list says under its rows when it holds some back, with the control that opens
/// the rest. Every capped list on a record page ends with this one footer.
package struct HeldRowsFooter: View {
    let held: HeldRows
    /// What the rows are ("purchases"), spoken after the control's own wording.
    let noun: String
    let identifier: String
    let onShowAll: (() -> Void)?

    package init(held: HeldRows, noun: String, identifier: String, onShowAll: (() -> Void)?) {
        self.held = held
        self.noun = noun
        self.identifier = identifier
        self.onShowAll = onShowAll
    }

    package var body: some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
            Text(held.label)
                .monospacedDigit()
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .accessibilityLabel("\(held.label) \(noun)")
            if let onShowAll {
                Button(action: onShowAll) {
                    Text(held.action)
                        .fontWeight(.medium)
                        .monospacedDigit()
                        .foregroundStyle(CubbyTokens.interaction)
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(held.action) \(noun)")
                .accessibilityIdentifier(identifier)
            }
        }
        .font(.subheadline)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

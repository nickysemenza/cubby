import CubbyKit
import SwiftUI

/// What kind of record this is (`presentation.kind`), as a small tag with the option's glyph.
/// It names the kind; colour is not used.
package struct KindTag: View {
    package let option: LabeledOption

    package init(option: LabeledOption) {
        self.option = option
    }

    package var body: some View {
        HStack(spacing: 4) {
            if let symbol = option.glyph?.sfSymbol {
                Image(systemName: symbol).imageScale(.small).foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
            Text(option.label)
        }
        .font(.caption.weight(.medium))
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(RoundedRectangle(cornerRadius: FieldGuideTokens.radiusChip).fill(FieldGuideTokens.inset))
        .fixedSize()
    }
}

/// The kind option's declared explanation, folded behind one line: what it targets and leaves
/// out, its effects, dependencies, cost and recovery.
package struct KindExplanation: View {
    package let option: LabeledOption
    package let explanation: OptionExplanation

    package init(option: LabeledOption, explanation: OptionExplanation) {
        self.option = option
        self.explanation = explanation
    }

    package var body: some View {
        DisclosureGroup("About \(option.label)") {
            VStack(alignment: .leading, spacing: FieldGuideTokens.Space.sm) {
                fact("Works on", explanation.targets)
                fact("Leaves out", explanation.exclusions)
                fact("Effects", explanation.effects)
                fact("Needs", explanation.dependencies)
                fact("Cost", explanation.cost)
                fact("Recovery", explanation.recovery)
            }
            .padding(.top, FieldGuideTokens.Space.xs)
        }
        .font(.subheadline)
    }

    private func fact(_ label: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(label).font(.fieldGuideLabel).foregroundStyle(.secondary)
            Text(text).font(.subheadline).fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }
}

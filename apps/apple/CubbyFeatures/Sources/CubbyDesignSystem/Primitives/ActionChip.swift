import CubbyKitCore
import SwiftUI

/// The action colour channel: what confirming a pending decision will do. It never states a
/// record's condition or identity, and never fills a primary button (DESIGN.md "Appearance").
package enum ActionOutcome: CaseIterable {
    case create, link, change, remove

    package var ink: Color {
        switch self {
        case .create: CubbyTokens.Action.create
        case .link: CubbyTokens.Action.slate
        case .change: CubbyTokens.Action.change
        case .remove: CubbyTokens.destructive
        }
    }

    package var surface: Color {
        switch self {
        case .create: CubbyTokens.Action.createSurface
        case .link: CubbyTokens.well
        case .change: CubbyTokens.Action.changeSurface
        case .remove: CubbyTokens.destructiveSurface
        }
    }

    package var symbol: CubbyIcon {
        switch self {
        case .create: .add
        case .link: .link
        case .change: .edit
        case .remove: .excluded
        }
    }
}

/// A pending outcome in words, glyph and colour.
package struct ActionChip: View {
    package let outcome: ActionOutcome
    package let text: String

    package init(outcome: ActionOutcome, text: String) {
        self.outcome = outcome
        self.text = text
    }

    package var body: some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            Image(outcome.symbol)
                .imageScale(.small)
                .accessibilityHidden(true)
            Text(text)
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(outcome.ink)
        .padding(.horizontal, CubbyTokens.Space.sm)
        .padding(.vertical, CubbyTokens.Space.xs)
        .background(
            outcome.surface, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
        )
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
    }
}

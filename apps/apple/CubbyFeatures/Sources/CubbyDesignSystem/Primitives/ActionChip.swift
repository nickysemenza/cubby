import SwiftUI

/// The action colour channel: what confirming a pending decision will do. It never states a
/// record's condition or identity, and never fills a primary button (DESIGN.md "Appearance").
package enum ActionOutcome: CaseIterable {
    case create, link, change, remove

    package var ink: Color {
        switch self {
        case .create: Color("ActionCreate")
        case .link: Color("Slate")
        case .change: Color("ActionChange")
        case .remove: CubbyTokens.destructive
        }
    }

    package var surface: Color {
        switch self {
        case .create: Color("ActionCreateSurface")
        case .link: Color("Inset")
        case .change: Color("ActionChangeSurface")
        case .remove: Color("DestructiveSurface")
        }
    }

    package var symbol: String {
        switch self {
        case .create: "plus"
        case .link: "link"
        case .change: "pencil"
        case .remove: "minus.circle"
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
        HStack(spacing: 3) {
            Image(systemName: outcome.symbol)
                .imageScale(.small)
                .accessibilityHidden(true)
            Text(text)
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(outcome.ink)
        .padding(.horizontal, CubbyTokens.Space.sm - 2)
        .padding(.vertical, 2)
        .background(
            outcome.surface, in: RoundedRectangle(cornerRadius: CubbyTokens.radiusChip, style: .continuous)
        )
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
    }
}

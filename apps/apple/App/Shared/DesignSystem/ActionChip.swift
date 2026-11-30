import SwiftUI

/// The action colour channel: what confirming a pending decision will do. It never states a
/// record's condition or identity, and never fills a primary button (DESIGN.md "Appearance").
enum ActionOutcome: CaseIterable {
    case create, link, change, remove

    var ink: Color {
        switch self {
        case .create: Color("ActionCreate")
        case .link: Color("Slate")
        case .change: Color("ActionChange")
        case .remove: FieldGuideTokens.destructive
        }
    }

    var surface: Color {
        switch self {
        case .create: Color("ActionCreateSurface")
        case .link: Color("Inset")
        case .change: Color("ActionChangeSurface")
        case .remove: Color("DestructiveSurface")
        }
    }

    var symbol: String {
        switch self {
        case .create: "plus"
        case .link: "link"
        case .change: "pencil"
        case .remove: "minus.circle"
        }
    }
}

/// A pending outcome in words, glyph and colour.
struct ActionChip: View {
    let outcome: ActionOutcome
    let text: String

    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: outcome.symbol)
                .imageScale(.small)
                .accessibilityHidden(true)
            Text(text)
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(outcome.ink)
        .padding(.horizontal, FieldGuideTokens.Space.sm - 2)
        .padding(.vertical, 2)
        .background(outcome.surface, in: RoundedRectangle(cornerRadius: FieldGuideTokens.radiusChip))
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
    }
}

#Preview("Action chips") {
    WrappingFactsLayout(spacing: FieldGuideTokens.Space.sm) {
        ActionChip(outcome: .create, text: "New")
        ActionChip(outcome: .link, text: "Moves to Sample record")
        ActionChip(outcome: .change, text: "Changes 3 tasks")
        ActionChip(outcome: .remove, text: "Removed")
    }
    .padding(FieldGuideTokens.Space.lg)
    .background(FieldGuideTokens.canvas)
}

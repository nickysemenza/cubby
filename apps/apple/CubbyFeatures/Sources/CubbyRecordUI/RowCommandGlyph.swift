import CubbyAPISupport
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The one leading row-command button across entity lists, detail relations, and report rows:
/// the verb's glyph in ink when it can run, a filled check once applied (a done task), and the
/// same verb dimmed while unavailable, keeping its fixed slot so rows stay aligned. Always sits
/// outside the row's link so tapping it never navigates.
package struct LeadingRowCommand: View {
    let symbol: CubbyIcon
    let isApplied: Bool
    let enabled: Bool
    let busy: Bool
    let help: String
    let accessibilityLabel: String?
    let accessibilityValue: String
    let accessibilityHint: String
    let accessibilityHidden: Bool
    let accessibilityIdentifier: String
    let perform: () -> Void

    package init(
        symbol: CubbyIcon,
        isApplied: Bool = false,
        enabled: Bool = true,
        busy: Bool = false,
        help: String,
        accessibilityLabel: String? = nil,
        accessibilityValue: String = "",
        accessibilityHint: String = "",
        accessibilityHidden: Bool = false,
        accessibilityIdentifier: String,
        action: @escaping () -> Void
    ) {
        self.symbol = symbol
        self.isApplied = isApplied
        self.enabled = enabled
        self.busy = busy
        self.help = help
        self.accessibilityLabel = accessibilityLabel
        self.accessibilityValue = accessibilityValue
        self.accessibilityHint = accessibilityHint
        self.accessibilityHidden = accessibilityHidden
        self.accessibilityIdentifier = accessibilityIdentifier
        self.perform = action
    }

    package init(
        action placed: PlacedAction,
        busy: Bool,
        accessibilityHidden: Bool = false,
        accessibilityIdentifier: String,
        perform: @escaping () -> Void
    ) {
        self.init(
            symbol: placed.symbol,
            isApplied: placed.isApplied,
            enabled: placed.enabled,
            busy: busy,
            help: placed.reason ?? placed.label,
            accessibilityLabel: accessibilityHidden ? nil : placed.label,
            accessibilityValue: placed.isApplied ? "Done" : "",
            accessibilityHint: RowCommandGlyph.hint(placed),
            accessibilityHidden: accessibilityHidden,
            accessibilityIdentifier: accessibilityIdentifier,
            action: perform
        )
    }

    package var body: some View {
        Button(action: perform) {
            Group {
                if isApplied {
                    Image(.success).foregroundStyle(.secondary)
                } else {
                    Image(symbol)
                        // A List row or toolbar can hand down `.fill`; an open task's circle stays empty.
                        .symbolVariant(.none)
                        .foregroundStyle(
                            enabled && !busy ? CubbyTokens.interaction : Color.secondary
                        )
                        .opacity(enabled ? 1 : 0.4)
                }
            }
            #if os(iOS)
                .font(.title3)
                .frame(width: CubbyTokens.touchTarget, height: CubbyTokens.touchTarget)
            #else
                .font(.body)
                .frame(width: 28, height: 28)
            #endif
            .contentShape(Rectangle())
        }
        // Borderless so a List row fires only this control, never the adjacent link.
        .buttonStyle(.borderless)
        .disabled(!enabled || busy)
        .help(help)
        .modifier(
            RowCommandAccessibility(
                label: accessibilityLabel,
                value: accessibilityValue,
                hint: accessibilityHint,
                hidden: accessibilityHidden
            )
        )
        .accessibilityIdentifier(accessibilityIdentifier)
    }
}

private struct RowCommandAccessibility: ViewModifier {
    let label: String?
    let value: String
    let hint: String
    let hidden: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        if hidden {
            content.accessibilityHidden(true)
        } else if let label {
            content
                .accessibilityLabel(label)
                .accessibilityValue(value)
                .accessibilityHint(hint)
        } else {
            content
                .accessibilityValue(value)
                .accessibilityHint(hint)
        }
    }
}

/// Shared accessibility hint helper for a row's declared `PlacedAction` command.
package enum RowCommandGlyph {
    /// The spoken reason an unavailable command cannot run; nothing when it can, or once applied.
    package static func hint(_ action: PlacedAction) -> String {
        guard !action.enabled, !action.isApplied else { return "" }
        return ["\(action.label) unavailable", action.reason].compactMap { $0 }.joined(separator: ": ")
    }
}

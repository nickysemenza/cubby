import CubbyAPISupport
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// A row command's glyph: the verb in ink when it can run, the filled check once the record
/// already carries its write (a done task), and the same verb dimmed while unavailable, so an
/// unavailable command never reads as done. Every state keeps its fixed slot so rows stay aligned.
package struct RowCommandGlyph: View {
    let action: PlacedAction

    package init(action: PlacedAction) {
        self.action = action
    }

    package var body: some View {
        Group {
            if action.isApplied {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.secondary)
            } else {
                Image(systemName: action.symbol)
                    .foregroundStyle(action.enabled ? CubbyTokens.interaction : Color.secondary)
                    .opacity(action.enabled ? 1 : 0.4)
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

    /// The spoken reason an unavailable command cannot run; nothing when it can, or once applied.
    package static func hint(_ action: PlacedAction) -> String {
        guard !action.enabled, !action.isApplied else { return "" }
        return ["\(action.label) unavailable", action.reason].compactMap { $0 }.joined(separator: ": ")
    }
}

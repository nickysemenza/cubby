import CubbyKitCore
import SwiftUI

/// A row's record count: plain, muted, tabular digits at the trailing edge — no box, so a column
/// of counts reads as quiet data rather than a stack of controls. Hierarchical `.secondary` (not a
/// fixed color) so it stays legible on a selected sidebar row.
package struct NativeCountBadge: View {
    package let count: Int

    package init(count: Int) {
        self.count = count
    }

    package var body: some View {
        Text(ValueFormat.count(count))
            .font(.footnote.monospacedDigit())
            .foregroundStyle(.secondary)
            .accessibilityLabel(count == 1 ? "1 record" : "\(ValueFormat.count(count)) records")
    }
}

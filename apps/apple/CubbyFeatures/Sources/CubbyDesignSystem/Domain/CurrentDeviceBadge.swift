import SwiftUI

/// Compact pill identifying the current physical device ("This device") or running app copy
/// ("This app") on Apple lists and detail screens.
package struct CurrentDeviceBadge: View {
    package let label: String

    package init(label: String) {
        self.label = label
    }

    package var body: some View {
        Text(label)
            .font(.caption.weight(.semibold))
            .foregroundStyle(CubbyTokens.interaction)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                    .fill(CubbyTokens.interaction.opacity(0.14))
            )
            .fixedSize()
            .accessibilityLabel(label)
    }
}

import SwiftUI

/// Compact pill identifying the current physical device ("This device") or running app copy
/// ("This app") on Apple lists and detail screens.
struct CurrentDeviceBadge: View {
    let label: String

    var body: some View {
        Text(label)
            .font(.caption.weight(.semibold))
            .foregroundStyle(CubbyTokens.interaction)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
                RoundedRectangle(cornerRadius: CubbyTokens.radiusChip)
                    .fill(CubbyTokens.interaction.opacity(0.14))
            )
            .fixedSize()
            .accessibilityLabel(label)
    }
}

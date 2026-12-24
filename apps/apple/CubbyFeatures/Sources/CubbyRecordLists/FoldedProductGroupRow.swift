import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Read-only folded Product group header row in the Products list (`entity.list` with
/// `foldGroups: true`). Never navigates directly and cannot be bulk selected; tapping toggles
/// inline expansion of the group's individual member rows.
package struct FoldedProductGroupRow: View {
    package let row: EntityRow
    package let fold: ProductGroupFold
    package let expanded: Bool
    package let toggle: () -> Void

    package init(
        row: EntityRow,
        fold: ProductGroupFold,
        expanded: Bool,
        toggle: @escaping () -> Void
    ) {
        self.row = row
        self.fold = fold
        self.expanded = expanded
        self.toggle = toggle
    }

    private var spokenLabel: String {
        var parts = [row.title]
        if let subtitle = row.subtitle, !subtitle.isEmpty {
            parts.append(subtitle)
        }
        parts.append(fold.label)
        parts.append(expanded ? "expanded" : "collapsed")
        return parts.joined(separator: ", ")
    }

    package var body: some View {
        Button(action: toggle) {
            HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
                Thumb(
                    url: row.imageURL,
                    size: 40,
                    symbol: EntityCatalog[.product].icon,
                    contentMode: .fit
                )

                VStack(alignment: .leading, spacing: 2) {
                    Text(row.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    if let subtitle = row.subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Text(fold.label)
                    .font(.caption2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(CubbyTokens.interaction)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .padding(.vertical, 3)
                    .background(
                        Capsule().fill(CubbyTokens.positiveSurface)
                    )
                    .overlay(
                        Capsule().strokeBorder(
                            CubbyTokens.interaction.opacity(0.25),
                            lineWidth: CubbyTokens.hairlineWidth
                        )
                    )

                Image(expanded ? .chevronDown : .chevronRight)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(
                        expanded ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary
                    )
                    .frame(width: 24, height: CubbyTokens.touchTarget)
                    .accessibilityHidden(true)
            }
            .padding(.vertical, CubbyTokens.Space.xs)
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spokenLabel)
        .accessibilityHint(expanded ? "Collapses group members" : "Expands group members")
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("browse.product.folded.\(row.id)")
    }
}

/// Visual chrome wrapping an expanded folded-group member row: a 3 pt left rail and recessed tint
/// plus the server-provided `groupDiff` caption when present.
package struct FoldedGroupMemberChrome<Content: View>: View {
    package let diff: String?
    package let content: Content

    package init(diff: String?, @ViewBuilder content: () -> Content) {
        self.diff = diff
        self.content = content()
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            content
            if let diff, !diff.isEmpty {
                Text(diff)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .padding(.leading, 56)
                    .padding(.bottom, CubbyTokens.Space.xs)
                    .lineLimit(1)
            }
        }
        .padding(.leading, CubbyTokens.Space.sm)
        .overlay(alignment: .leading) {
            Rectangle()
                .fill(CubbyTokens.hairlineStrong)
                .frame(width: 3)
        }
        .listRowBackground(CubbyTokens.well.opacity(0.45))
    }
}

/// Loading or failure status row indented under an expanded folded Product group header.
package struct FoldedProductGroupStatusRow: View {
    package enum State {
        case loading
        case failed(String, retry: @MainActor () async -> Void)
    }

    package let state: State

    package init(state: State) {
        self.state = state
    }

    package var body: some View {
        Group {
            switch state {
            case .loading:
                LoadingIndicator(label: "Loading sizes")
                    .padding(.vertical, CubbyTokens.Space.xs)
            case .failed(let message, let retry):
                InlineLoadFailure(message: message, retry: retry)
                    .padding(.vertical, CubbyTokens.Space.xs)
            }
        }
        .padding(.leading, CubbyTokens.Space.md)
        .overlay(alignment: .leading) {
            Rectangle()
                .fill(CubbyTokens.hairlineStrong)
                .frame(width: 3)
        }
        .listRowBackground(CubbyTokens.well.opacity(0.45))
    }
}

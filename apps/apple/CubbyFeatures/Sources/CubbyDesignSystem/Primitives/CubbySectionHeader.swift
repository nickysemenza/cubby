import CubbyKitCore
import SwiftUI

/// The one non-List section heading across Today, detail groups, inspectors and Summary blocks.
/// List sections that own `DetailContentsHeader` anchor state keep `ContinuousDetailSection` /
/// `ExplainedDetailSection`; collapsible list groups with rail totals keep `EntityListSectionHeader`.
package struct CubbySectionHeader<Trailing: View>: View {
    package enum Style {
        /// Standard content section title (`cubbyTitle`) for Today and canvas groups.
        case section
        /// Subtle detail or relation group heading (`subheadline.weight(.semibold)`), optionally
        /// led by an icon and trailed by a muted monospaced count.
        case group
        /// Compact uppercase label (`caption2.weight(.semibold)`) for inspector and provenance panels.
        case inspector
        /// Editorial serif heading (`cubbyEditorialHeadline`) for curated Summary and nutrition blocks.
        case editorial
    }

    private let title: String
    private let count: String?
    private let icon: CubbyIcon?
    private let style: Style
    private let trailing: Trailing

    package init(
        _ title: String,
        count: String? = nil,
        icon: CubbyIcon? = nil,
        style: Style = .section,
        @ViewBuilder trailing: () -> Trailing
    ) {
        self.title = title
        self.count = count
        self.icon = icon
        self.style = style
        self.trailing = trailing()
    }

    package var body: some View {
        switch style {
        case .section:
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                titleLabel
                    .font(.cubbyTitle)
                    .foregroundStyle(CubbyTokens.foreground)
                countView
                Spacer(minLength: CubbyTokens.Space.sm)
                trailing
            }
            .accessibilityAddTraits(.isHeader)
        case .group:
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                titleLabel
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                countView
                if Trailing.self != EmptyView.self {
                    Spacer(minLength: CubbyTokens.Space.sm)
                    trailing
                }
            }
            .accessibilityElement(children: Trailing.self == EmptyView.self ? .combine : .contain)
            .accessibilityAddTraits(.isHeader)
        case .inspector:
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text(title.uppercased())
                    .font(.caption2.weight(.semibold))
                    .tracking(0.6)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                countView
                if Trailing.self != EmptyView.self {
                    Spacer(minLength: CubbyTokens.Space.sm)
                    trailing
                }
            }
            .accessibilityAddTraits(.isHeader)
        case .editorial:
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                titleLabel
                    .font(.cubbyEditorialHeadline)
                    .foregroundStyle(CubbyTokens.foreground)
                countView
                Spacer(minLength: CubbyTokens.Space.sm)
                trailing
            }
            .accessibilityAddTraits(.isHeader)
        }
    }

    @ViewBuilder private var titleLabel: some View {
        if let icon {
            AttributeLabel(title, icon: icon)
        } else {
            Text(title)
        }
    }

    @ViewBuilder private var countView: some View {
        if let count {
            Text(count)
                .font(.subheadline)
                .monospacedDigit()
                .foregroundStyle(.secondary)
        }
    }
}

package extension CubbySectionHeader where Trailing == EmptyView {
    init(
        _ title: String,
        count: String? = nil,
        icon: CubbyIcon? = nil,
        style: Style = .section
    ) {
        self.init(title, count: count, icon: icon, style: style) { EmptyView() }
    }
}

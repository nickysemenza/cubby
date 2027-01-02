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

    private var hasTrailing: Bool { Trailing.self != EmptyView.self }

    package var body: some View {
        let row = HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            headingGroup
            if hasTrailing || style == .section || style == .editorial {
                Spacer(minLength: CubbyTokens.Space.sm)
                trailing
            }
        }
        if hasTrailing {
            row.accessibilityElement(children: .contain)
        } else {
            row
        }
    }

    private var headingGroup: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            switch style {
            case .section:
                titleLabel
                    .font(.cubbyTitle)
                    .foregroundStyle(CubbyTokens.foreground)
            case .group:
                titleLabel
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
            case .inspector:
                Text(title.uppercased())
                    .font(.caption2.weight(.semibold))
                    .tracking(0.6)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            case .editorial:
                titleLabel
                    .font(.cubbyEditorialHeadline)
                    .foregroundStyle(CubbyTokens.foreground)
            }
            countView
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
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

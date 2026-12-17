import CubbyKitCore
import SwiftUI

/// The colour voice of one Summary figure, segment or stamp. The colour grammar holds: condition
/// hues mean state, a domain hue means place, and the category ramp names kinds that are not states
/// (vendors, cost types, sub-projects).
package enum SummaryTone: Hashable {
    case neutral
    case positive
    case warning
    case destructive
    case urgency
    case interaction
    case info
    case domain(AppDomain)
    /// The nth hue of the category ramp, cycling past the eighth.
    case category(Int)

    package var color: Color {
        switch self {
        case .neutral: CubbyTokens.graphiteSecondary
        case .positive: CubbyTokens.positive
        case .warning: CubbyTokens.warning
        case .destructive: CubbyTokens.destructive
        case .urgency: CubbyTokens.urgency
        case .interaction: CubbyTokens.interaction
        case .info: CubbyTokens.info
        case .domain(let domain): domain.color
        case .category(let index):
            CubbyTokens.categoryRamp[
                ((index % CubbyTokens.categoryRamp.count) + CubbyTokens.categoryRamp.count)
                    % CubbyTokens.categoryRamp.count]
        }
    }
}

/// One figure in a Summary: a label, its already formatted value, and an optional context line.
/// Figures never invent numbers; callers pass what a field or server report already says.
package struct SummaryFigure: Identifiable, Hashable {
    package let id: String
    package let label: String
    package let icon: CubbyIcon?
    package let value: String
    package var context: String?
    package var tone: SummaryTone?
    /// The value is a floor: an input is missing, so the true figure is at least this (◐).
    package var isFloor: Bool
    /// The value in words, for one whose symbols or range do not read aloud well.
    package var spokenValue: String?

    package init(
        _ label: String, value: String, context: String? = nil, tone: SummaryTone? = nil,
        isFloor: Bool = false, spokenValue: String? = nil, id: String? = nil, icon: CubbyIcon? = nil
    ) {
        self.id = id ?? label
        self.label = label
        self.icon = icon
        self.value = value
        self.context = context
        self.tone = tone
        self.isFloor = isFloor
        self.spokenValue = spokenValue
    }
}

/// The ◐ data-gap marker: a half-filled ochre circle beside a value that is a floor because an
/// input is missing. One glyph replaces repeated "partial" sentences; its help names the reason.
package struct SummaryFloorMarker: View {
    package var reason: String?

    package init(reason: String? = nil) {
        self.reason = reason
    }

    package var body: some View {
        Image(.inProgress)
            .font(.caption2)
            .foregroundStyle(CubbyTokens.warning)
            .help(reason ?? "Partial: at least this much; some inputs are missing")
            .accessibilityLabel("Partial")
            .accessibilityHint(reason ?? "Some inputs are missing, so this is a floor")
    }
}

/// The quiet title over one Summary block, with an optional trailing control or count.
package struct SummaryBlockHeader<Trailing: View>: View {
    private let title: String
    private let trailing: Trailing

    package init(_ title: String, @ViewBuilder trailing: () -> Trailing) {
        self.title = title
        self.trailing = trailing()
    }

    package var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            Text(title)
                .font(.cubbyEditorialHeadline)
                .foregroundStyle(CubbyTokens.foreground)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: CubbyTokens.Space.sm)
            trailing
        }
    }
}

package extension SummaryBlockHeader where Trailing == EmptyView {
    init(_ title: String) {
        self.init(title) { EmptyView() }
    }
}

/// A full-width hairline that parts two Summary blocks without boxing either.
package struct SummaryRule: View {
    package var strong = false

    package init(strong: Bool = false) {
        self.strong = strong
    }

    package var body: some View {
        Rectangle()
            .fill(strong ? CubbyTokens.foreground : CubbyTokens.hairline)
            .frame(height: strong ? 2 : CubbyTokens.hairlineWidth)
            .accessibilityHidden(true)
    }
}

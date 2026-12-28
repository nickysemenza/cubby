import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

extension EnvironmentValues {
    /// The glance's first cell reads its figure at the display figure size.
    @Entry package var glanceFigureIsHero = false
}

/// Cells that cannot be read as one figure ask the grid for a full row.
package struct GlanceCellWide: PreferenceKey {
    package static let defaultValue: Set<String> = []
    package static func reduce(value: inout Set<String>, nextValue: () -> Set<String>) {
        value.formUnion(nextValue())
    }
}

/// The glance cell frame: a quiet label over its content.
package struct GlanceCell<Content: View>: View {
    let label: String
    let icon: CubbyIcon
    @ViewBuilder let content: Content

    package init(label: String, icon: CubbyIcon, @ViewBuilder content: () -> Content) {
        self.label = label
        self.icon = icon
        self.content = content()
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            AttributeLabel(label, icon: icon)
                .font(.cubbyLabel)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .lineLimit(1)
            content
        }
    }
}

/// One figure and its context line, the shape every loaded glance cell resolves to.
package struct GlanceFigure: View {
    let figure: String
    var context: String? = nil
    var muted = false
    /// A figure that opens a record reads in the link colour.
    var linked = false
    @Environment(\.glanceFigureIsHero) private var isHero

    package init(figure: String, context: String? = nil, muted: Bool = false, linked: Bool = false) {
        self.figure = figure
        self.context = context
        self.muted = muted
        self.linked = linked
    }

    package var body: some View {
        Text(figure)
            .font(isHero ? .cubbyFigure : Self.figureFont)
            .monospacedDigit()
            .foregroundStyle(
                muted
                    ? AnyShapeStyle(.secondary)
                    : linked ? AnyShapeStyle(CubbyTokens.interaction) : AnyShapeStyle(.primary)
            )
            .lineLimit(2)
            .minimumScaleFactor(0.85)
            .fixedSize(horizontal: false, vertical: true)
        if let context, !context.isEmpty {
            Text(context)
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .lineLimit(Self.contextLines)
        }
    }

    /// A phone cell is half a screen wide: a headline figure keeps a breadcrumb such as
    /// `Home › Cedar Pantry` on one line where the title3 figure wrapped it.
    #if os(iOS)
        private static let figureFont = Font.headline
        private static let contextLines = 1
    #else
        private static let figureFont = Font.title3.weight(.semibold)
        private static let contextLines = 2
    #endif
}

import CubbyKitCore
import SwiftUI

/// The Tray step of the flat surface ladder: a warm 12pt continuous region for sidebar, inspector and
/// edge panels. It is never wrapped around inline sheets on a screen's canvas (Today renders titled
/// groups of flat sheets instead). It publishes its corners as the container shape, so a sheet or
/// well inside draws concentric corners. An optional title row names the region and can carry a
/// trailing count or action.
package struct TrayContainer<Content: View, Accessory: View>: View {
    private let title: String?
    private let symbol: CubbyIcon?
    private let tint: Color?
    private let spacing: CGFloat
    private let content: Content
    private let accessory: Accessory

    package init(
        _ title: String? = nil,
        symbol: CubbyIcon? = nil,
        tint: Color? = nil,
        spacing: CGFloat = CubbyTokens.Space.sm,
        @ViewBuilder content: () -> Content,
        @ViewBuilder accessory: () -> Accessory
    ) {
        self.title = title
        self.symbol = symbol
        self.tint = tint
        self.spacing = spacing
        self.content = content()
        self.accessory = accessory()
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: spacing) {
            if let title {
                HStack(spacing: CubbyTokens.Space.sm) {
                    if let symbol {
                        Image(symbol)
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(tint ?? CubbyTokens.graphiteSecondary)
                            .accessibilityHidden(true)
                    }
                    Text(title)
                        .font(.cubbyTitle)
                        .foregroundStyle(CubbyTokens.foreground)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    accessory
                }
                .padding(.horizontal, CubbyTokens.Space.xs)
            }
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(CubbyTokens.Space.sm)
        .sunroomSurface(.tray)
    }
}

package extension TrayContainer where Accessory == EmptyView {
    init(
        _ title: String? = nil,
        symbol: CubbyIcon? = nil,
        tint: Color? = nil,
        spacing: CGFloat = CubbyTokens.Space.sm,
        @ViewBuilder content: () -> Content
    ) {
        self.init(
            title, symbol: symbol, tint: tint, spacing: spacing, content: content,
            accessory: { EmptyView() })
    }
}

/// A live count beside a tray or tab title. Citron with dark ink is reserved for Needs You.
package struct LiveCountBadge: View {
    package let count: Int
    package var attention = false

    package init(count: Int, attention: Bool = false) {
        self.count = count
        self.attention = attention
    }

    package var body: some View {
        Text(count, format: .number)
            .font(.caption.weight(.semibold).monospacedDigit())
            .foregroundStyle(attention ? CubbyTokens.signalInk : CubbyTokens.graphiteSecondary)
            .padding(.horizontal, CubbyTokens.Space.sm)
            .padding(.vertical, 1)  // token-ok: compact 1pt vertical inset for inline count capsule
            .background(Capsule().fill(attention ? CubbyTokens.signal : CubbyTokens.well))
            .accessibilityLabel("\(count)")
    }
}

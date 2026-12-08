import SwiftUI

/// One headline figure on Today.
package struct KPICapsule: Identifiable, Hashable {
    package enum Tone: Hashable {
        case plain
        /// Citron with dark ink: Needs You and live counts only.
        case attention
        /// Terracotta: low stock, overdue, "now".
        case urgency
        case positive
    }

    package let id: String
    package let label: String
    package let value: String
    package var detail: String? = nil
    package var symbol: String? = nil
    package var tone: Tone = .plain

    package init(
        id: String, label: String, value: String, detail: String? = nil, symbol: String? = nil,
        tone: Tone = .plain
    ) {
        self.id = id
        self.label = label
        self.value = value
        self.detail = detail
        self.symbol = symbol
        self.tone = tone
    }
}

/// A horizontally snapping strip of KPI capsules: a regular-weight mono figure over its label,
/// each capsule a sheet on the canvas. Scrolls one capsule at a time (`.viewAligned`). At
/// accessibility sizes the capsules wrap into a vertical stack instead of shrinking.
package struct KPICapsuleStrip: View {
    package let capsules: [KPICapsule]
    package var onSelect: ((KPICapsule) -> Void)? = nil

    package init(capsules: [KPICapsule], onSelect: ((KPICapsule) -> Void)? = nil) {
        self.capsules = capsules
        self.onSelect = onSelect
    }

    @Environment(\.dynamicTypeSize) private var textSize

    package var body: some View {
        if textSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                ForEach(capsules) { capsule($0) }
            }
            .padding(.horizontal, Self.gutter)
        } else {
            ScrollView(.horizontal) {
                LazyHStack(spacing: CubbyTokens.Space.sm) {
                    ForEach(capsules) { capsule($0) }
                }
                .scrollTargetLayout()
            }
            .scrollTargetBehavior(.viewAligned)
            .scrollIndicators(.hidden)
            // The strip spans the screen; its first capsule starts on the screen's 16pt gutter
            // and later ones scroll out past the edge instead of being clipped by an inset.
            .contentMargins(.horizontal, Self.gutter, for: .scrollContent)
        }
    }

    private static let gutter = CubbyTokens.Space.lg

    @ViewBuilder private func capsule(_ kpi: KPICapsule) -> some View {
        let content = VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: CubbyTokens.Space.xs) {
                if let symbol = kpi.symbol {
                    Image(systemName: symbol).font(.caption.weight(.semibold)).accessibilityHidden(true)
                }
                Text(kpi.label).font(.cubbyLabel)
            }
            .foregroundStyle(labelInk(kpi.tone))
            Text(kpi.value)
                .font(.title2.monospacedDigit().weight(.regular))
                .foregroundStyle(valueInk(kpi.tone))
                .contentTransition(.numericText())
            if let detail = kpi.detail {
                Text(detail).font(.caption2).foregroundStyle(labelInk(kpi.tone)).lineLimit(1)
            }
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
        .frame(minWidth: 112, minHeight: CubbyTokens.touchTarget, alignment: .leading)
        .background(
            fill(kpi.tone), in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                .strokeBorder(
                    kpi.tone == .attention ? .clear : CubbyTokens.hairline,
                    lineWidth: CubbyTokens.hairlineWidth)
        )
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("today.kpi.\(kpi.id)")
        if let onSelect {
            Button {
                onSelect(kpi)
            } label: {
                content
            }
            .buttonStyle(.plain)
        } else {
            content
        }
    }

    private func fill(_ tone: KPICapsule.Tone) -> Color {
        switch tone {
        case .attention: CubbyTokens.signal
        case .urgency: CubbyTokens.urgencySurface
        case .positive: CubbyTokens.positiveSurface
        case .plain: CubbyTokens.surface
        }
    }

    private func valueInk(_ tone: KPICapsule.Tone) -> Color {
        switch tone {
        case .attention: CubbyTokens.signalInk
        case .urgency: CubbyTokens.urgency
        case .positive: CubbyTokens.positive
        case .plain: CubbyTokens.foreground
        }
    }

    private func labelInk(_ tone: KPICapsule.Tone) -> Color {
        tone == .attention ? CubbyTokens.signalInk.opacity(0.8) : CubbyTokens.graphiteSecondary
    }
}

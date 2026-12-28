import SwiftUI

/// The top of a Summary: the record's domain mark and kind, its title in the editorial serif (or
/// SF Pro for utilitarian layouts), an optional dek, state and kind pills, and a meta strip of
/// short facts under a 2pt ink rule. Everything it shows is passed in already worded.
package struct SummaryMastheadView<Pills: View>: View {
    private let domain: AppDomain
    private let eyebrow: String
    private let title: String
    private let dek: String?
    private let meta: [SummaryFigure]
    private let editorial: Bool
    private let pills: Pills

    package init(
        domain: AppDomain, eyebrow: String, title: String, dek: String? = nil,
        meta: [SummaryFigure] = [], editorial: Bool = true, @ViewBuilder pills: () -> Pills
    ) {
        self.domain = domain
        self.eyebrow = eyebrow
        self.title = title
        self.dek = dek
        self.meta = meta
        self.editorial = editorial
        self.pills = pills()
    }

    private var titleFont: Font {
        #if os(iOS)
            editorial ? .system(.title2, design: .serif).weight(.semibold) : .title2.weight(.semibold)
        #else
            editorial ? .cubbyEditorialDisplay : .cubbyDisplay
        #endif
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack(spacing: CubbyTokens.Space.xs) {
                DomainMark(domain, size: 8, hued: true)
                Text(eyebrow).cubbyEyebrow()
                    #if os(iOS)
                        .fixedSize(horizontal: false, vertical: true)
                    #else
                        .lineLimit(1)
                    #endif
            }
            Text(title)
                .font(titleFont)
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .accessibilityAddTraits(.isHeader)
            if let dek, !dek.isEmpty {
                Text(dek)
                    .font(editorial ? .cubbyEditorialBody : .cubbyBody)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if Pills.self != EmptyView.self {
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) { pills }
            }
            if !meta.isEmpty { metaStrip }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var metaStrip: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            SummaryRule(strong: true)
            WrappingFactsLayout(spacing: CubbyTokens.Space.lg) {
                ForEach(meta) { item in
                    SummaryMetaItem(figure: item)
                }
            }
        }
        .padding(.top, CubbyTokens.Space.xs)
    }
}

package extension SummaryMastheadView where Pills == EmptyView {
    init(
        domain: AppDomain, eyebrow: String, title: String, dek: String? = nil,
        meta: [SummaryFigure] = [], editorial: Bool = true
    ) {
        self.init(
            domain: domain, eyebrow: eyebrow, title: title, dek: dek, meta: meta, editorial: editorial
        ) { EmptyView() }
    }
}

/// One spec in the masthead's meta strip: a quiet label over a mono value.
private struct SummaryMetaItem: View {
    let figure: SummaryFigure

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            AttributeLabel(figure.label, icon: figure.icon).cubbyEyebrow().lineLimit(1)
            HStack(spacing: CubbyTokens.Space.xs) {
                Text(figure.value)
                    .font(.cubbyData)
                    .foregroundStyle(figure.tone?.color ?? CubbyTokens.foreground)
                    .lineLimit(1)
                if figure.isFloor { SummaryFloorMarker() }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

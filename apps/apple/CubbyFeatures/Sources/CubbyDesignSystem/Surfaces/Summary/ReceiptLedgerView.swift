import CubbyKitCore
import SwiftUI

/// One line on a receipt or spec sheet.
package struct ReceiptLine: Identifiable, Hashable {
    package enum Kind: Hashable {
        /// An itemized line: a product, an expense, a spec value.
        case item
        /// Tax, shipping, a discount or a tip.
        case adjustment
        case subtotal
        case total
    }

    package let id: String
    package let label: String
    package let icon: CubbyIcon?
    package var detail: String?
    package let amount: String
    package var kind: Kind
    package var isFloor: Bool

    package init(
        id: String? = nil, label: String, detail: String? = nil, amount: String, kind: Kind = .item,
        isFloor: Bool = false, icon: CubbyIcon? = nil
    ) {
        self.id = id ?? "\(label)|\(amount)"
        self.label = label
        self.icon = icon
        self.detail = detail
        self.amount = amount
        self.kind = kind
        self.isFloor = isFloor
    }
}

/// The reconciliation verdict printed under a receipt (`Reconciles`, `Off by $2.10`).
package struct ReceiptStamp: Hashable {
    package let text: String
    package let tone: SummaryTone
    package let symbol: CubbyIcon

    package init(text: String, tone: SummaryTone, symbol: CubbyIcon = .verified) {
        self.text = text
        self.tone = tone
        self.symbol = symbol
    }
}

/// A hairline receipt or spec sheet laid straight on the sheet, never boxed: itemized lines with
/// mono amounts, adjustments in secondary ink, subtotals under a hairline, the total under a 2pt
/// ink rule, then the reconciliation stamp in words, glyph and condition colour.
package struct ReceiptLedgerView: View {
    private let title: String?
    private let lines: [ReceiptLine]
    private let stamp: ReceiptStamp?
    private let footnote: String?

    package init(
        title: String? = nil, lines: [ReceiptLine], stamp: ReceiptStamp? = nil, footnote: String? = nil
    ) {
        self.title = title
        self.lines = lines
        self.stamp = stamp
        self.footnote = footnote
    }

    package var body: some View {
        if !lines.isEmpty || stamp != nil {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                if let title { SummaryBlockHeader(title).padding(.bottom, CubbyTokens.Space.xs) }
                ForEach(lines) { line in
                    if line.kind == .subtotal { SummaryRule() }
                    if line.kind == .total { SummaryRule(strong: true) }
                    ReceiptLineRow(line: line)
                }
                if let stamp {
                    StatusPill(text: stamp.text, color: stamp.tone.color, symbol: stamp.symbol)
                        .padding(.top, CubbyTokens.Space.sm)
                }
                if let footnote, !footnote.isEmpty {
                    Text(footnote)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct ReceiptLineRow: View {
    let line: ReceiptLine

    private var labelFont: Font {
        switch line.kind {
        case .item: .subheadline
        case .adjustment: .subheadline
        case .subtotal: .cubbyTitle
        case .total: .headline
        }
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            VStack(alignment: .leading, spacing: 1) {
                Group {
                    if let icon = line.icon {
                        AttributeLabel(line.label, icon: icon)
                    } else {
                        Text(line.label)
                    }
                }
                .font(labelFont)
                .foregroundStyle(
                    line.kind == .adjustment ? CubbyTokens.foregroundSecondary : CubbyTokens.foreground
                )
                .lineLimit(3)
                if let detail = line.detail, !detail.isEmpty {
                    Text(detail).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary).lineLimit(2)
                }
            }
            Spacer(minLength: CubbyTokens.Space.md)
            HStack(spacing: 3) {
                if line.isFloor { SummaryFloorMarker() }
                Text(line.amount)
                    .font(line.kind == .total ? .cubbyData.weight(.semibold) : .cubbyData)
                    .foregroundStyle(
                        line.kind == .adjustment ? CubbyTokens.foregroundSecondary : CubbyTokens.foreground
                    )
                    .lineLimit(1)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}

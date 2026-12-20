import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Both sections use identical column widths, even when rendered in separate stacks.
struct FieldLedgerRow: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    var rank: Int? = nil
    var title = "Source"
    var reference: RecordReference? = nil
    var status = "Status"
    var value = "Value"
    var used = false

    static let indent: CGFloat = 20 + CubbyTokens.Space.sm

    var body: some View {
        let stacked = typeSize.isAccessibilitySize
        let header = rank == nil
        let columns =
            stacked
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.xs))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm))
        if !stacked || !header {
            columns {
                Text(rank.map(String.init) ?? "#").monospacedDigit().foregroundStyle(.secondary)
                    .accessibilityLabel(rank.map { "Priority \($0)" } ?? "Priority")
                    .frame(width: stacked ? nil : 20, alignment: .leading)
                Group {
                    if let reference {
                        ViewThatFits(in: .horizontal) {
                            RecordReferenceLink(ref: reference, style: .chip).fixedSize()
                            RecordReferenceLink(ref: reference, showsMark: true)
                        }
                    } else {
                        Text(title).fontWeight(.medium)
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
                Text(status)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(used ? CubbyTokens.positive : CubbyTokens.graphiteSecondary)
                    .frame(width: stacked ? nil : 84, alignment: .leading)
                Text(value).monospacedDigit().multilineTextAlignment(stacked ? .leading : .trailing)
                    .fontWeight(used ? .semibold : .regular)
                    .frame(width: stacked ? nil : 72, alignment: .trailing)
            }
            .font(header ? .caption : .callout)
            .foregroundStyle(header ? Color.secondary : Color.primary)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityElement(children: .contain)
            .accessibilityAddTraits(header ? .isHeader : [])
        }
    }
}

#if DEBUG
    #Preview("Field sources") {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            FieldLedgerRow()
            Divider()
            FieldLedgerRow(rank: 1, title: "This product", status: "Used", value: "$40", used: true)
            Divider()
            FieldLedgerRow(rank: 2, title: "Expense-derived unit price", status: "Overridden", value: "$25")
            Divider()
            FieldLedgerRow(
                rank: 3, title: "Synthetic acquisition",
                reference: RecordReference(entity: .expense, id: "EXP-12345", title: "Synthetic acquisition"),
                status: "Price sample", value: "$25")
        }
        .padding()
        .environment(AppModel.preview(signedIn: true))
    }
#endif

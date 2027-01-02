import CubbyAPI
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import Observation
import SwiftUI

/// Server-backed state for a Purchase receipt (`purchase.receipt`). The server owns line
/// classification (`items` vs `adjustments`), subtotals/variance/reconciliation, payment/shipping
/// wording, gap summarization, and `blocks`.
@MainActor
@Observable
final class PurchaseReceiptModel {
    let purchaseID: String
    private let fetcher: @Sendable (PurchaseReceiptInput) async throws -> PurchaseReceiptOut

    private(set) var receipt: PurchaseReceiptOut?
    private(set) var hasLoaded = false
    private(set) var isLoading = false
    private(set) var errorMessage: String?

    var orderedLines: [CubbyAPI.PurchaseReceiptLine] {
        guard let receipt else { return [] }
        return receipt.items + receipt.adjustments
    }

    var reportPresentation: ReportPresentation? {
        guard let receipt, !receipt.blocks.isEmpty else { return nil }
        return ReportPresentation(blocks: receipt.blocks)
    }

    /// Server-composed product gaps keyed by product shortcode, for related product rows.
    func productGaps(for productID: String) -> [PurchaseReceiptGap] {
        var result: [PurchaseReceiptGap] = []
        var seen = Set<String>()
        for line in orderedLines where line.product?.id.rawValue == productID {
            for gap in line.productGaps where seen.insert("\(gap.check):\(gap.message)").inserted {
                result.append(gap)
            }
        }
        return result
    }

    init(purchaseID: String, client: CubbyClient) {
        self.purchaseID = purchaseID
        self.fetcher = { input in
            try await client.purchaseReceipt(input)
        }
    }

    /// Testable initializer accepting a synthetic loader without network I/O.
    init(
        purchaseID: String,
        fetcher: @escaping @Sendable (PurchaseReceiptInput) async throws -> PurchaseReceiptOut
    ) {
        self.purchaseID = purchaseID
        self.fetcher = fetcher
    }

    func reload(replacing: Bool = true) async {
        if replacing { errorMessage = nil }
        isLoading = true
        defer { isLoading = false }
        do {
            receipt = try await fetcher(PurchaseReceiptInput(purchaseId: purchaseID))
            hasLoaded = true
            errorMessage = nil
        } catch  where error.isCancellation {
        } catch {
            errorMessage = error.userMessage
        }
    }
}

enum PurchaseReceipt {
    static func toneColor(_ tone: String) -> Color {
        switch tone {
        case "positive": CubbyTokens.positive
        case "warning": CubbyTokens.warningInk
        case "destructive": CubbyTokens.destructive
        case "muted": CubbyTokens.graphiteSecondary
        default: CubbyTokens.foregroundSecondary
        }
    }
}

package struct PurchaseReceiptTotals: View {
    let totals: PurchaseReceiptOutTotals
    /// How many lines the totals cover, when the list above them holds some back.
    let heldLineCount: Int?

    package init(totals: PurchaseReceiptOutTotals, heldLineCount: Int? = nil) {
        self.totals = totals
        self.heldLineCount = heldLineCount
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let stated = totals.formattedStatedTotal {
                LabeledContent("Stated total") {
                    Text(stated).monospacedDigit()
                }
            }
            if let label = totals.expenseTotalLabel, let expense = totals.formattedExpenseTotal {
                LabeledContent(label) {
                    Text(expense).monospacedDigit()
                }
            }
            if let variance = totals.varianceLabel {
                LabeledContent("Variance") {
                    Text(variance)
                        .monospacedDigit()
                        .foregroundStyle(PurchaseReceipt.toneColor(totals.varianceTone.rawValue))
                }
            }
            if let heldLineCount {
                Label("Totals cover all \(ValueFormat.count(heldLineCount)) lines", icon: .info)
            }
            if let unpriced = totals.unpricedLineNote {
                Label(unpriced, icon: .info)
            }
        }
        .font(.footnote)
        .foregroundStyle(CubbyTokens.foregroundSecondary)
    }
}

/// Shared SwiftUI parts for one server-composed `CubbyAPI.PurchaseReceiptLine`.
struct PurchaseReceiptLineParts {
    let line: CubbyAPI.PurchaseReceiptLine

    @ViewBuilder var plannedNote: some View {
        if let note = line.plannedNote, !note.isEmpty {
            Label(note, icon: .info)
                .font(.footnote)
                .foregroundStyle(CubbyTokens.foregroundSecondary)
        }
    }

    @ViewBuilder var categoryLabels: some View {
        if let field = EntityCatalog[.expense].field("spendingCategoryId") {
            ForEach(line.categories.stableKeyed { "\($0.name):\($0.label)" }) { entry in
                let category = entry.value
                categoryLabel(category)
                    .lineLimit(nil)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(minHeight: EntityTableCell.minimumHeight)
                    .modifier(
                        FieldExplanationPresenter(
                            field: field, subject: EntityRef(entity: .expense, id: line.id),
                            opensOnClick: true))
            }
        }
    }

    @ViewBuilder
    private func categoryLabel(_ category: PurchaseReceiptCategory) -> some View {
        let label = category.label.replacing("−$", with: "−\u{2060}$")
        if category.suggested {
            Label(label, icon: .info)
                .padding(.horizontal, CubbyTokens.Space.sm)
                .padding(.vertical, CubbyTokens.Space.xs)
                .iridescentProposal(true, cornerRadius: CubbyTokens.Radius.chip)
        } else {
            Label(label, icon: .info)
                .foregroundStyle(CubbyTokens.interaction)
        }
    }

    @ViewBuilder var productLink: some View {
        if let product = line.product {
            let ref = RecordReference(
                entity: .product, id: product.id.rawValue, title: product.shortenedLabel)
            RecordReferenceLink(ref: ref, showsMark: true, hasMenu: false)
                .accessibilityLabel(
                    product.shortenedLabel == product.title
                        ? product.title : "Product, \(product.title)"
                )
                .frame(minHeight: EntityTableCell.minimumHeight)
        }
    }

    var noteText: String? {
        let parts = [line.lineKindLabel, line.otherDayLabel].compactMap {
            $0?.isEmpty == false ? $0 : nil
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    var titleBlock: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(line.title)
                .font(.subheadline.weight(line.isAdjustment ? .regular : .medium))
                .foregroundStyle(
                    line.isAdjustment
                        ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground
                )
                .fixedSize(horizontal: false, vertical: true)
            if let note = noteText {
                Text(note)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    var gaps: PurchaseReceiptGaps {
        PurchaseReceiptGaps(
            expense: line.expenseGaps,
            product: line.productGaps,
            summary: line.gapSummary)
    }
}

/// An iPhone receipt line driven directly by server `CubbyAPI.PurchaseReceiptLine`.
struct PurchaseReceiptLineView: View {
    let line: CubbyAPI.PurchaseReceiptLine

    var body: some View {
        let parts = PurchaseReceiptLineParts(line: line)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            NavigationLink(value: Route.entityDetail(.expense, id: line.id)) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    parts.titleBlock
                    Spacer(minLength: CubbyTokens.Space.xs)
                    Text(line.formattedCost ?? "—")
                        .font(.cubbyData.weight(.medium))
                        .foregroundStyle(
                            line.formattedCost == nil
                                ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground)
                }
                .frame(minHeight: CubbyTokens.touchTarget, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("relation.row.expense.\(line.id)")

            parts.plannedNote

            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                if let quantity = line.quantityLabel {
                    Label(quantity, icon: .number)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .accessibilityLabel("Quantity, \(quantity)")
                }
                parts.categoryLabels
                if let project = line.project {
                    RecordReferenceLink(
                        ref: RecordReference(entity: .project, id: project.id, title: project.title),
                        showsMark: true, hasMenu: false
                    )
                    .frame(minHeight: EntityTableCell.minimumHeight)
                }
                parts.productLink
            }
            .font(.footnote)

            parts.gaps
        }
    }
}

/// A purchase's lines as a receipt table for iPad and Mac, driven directly by server
/// `CubbyAPI.PurchaseReceiptLine`.
struct PurchaseReceiptTable: View {
    let lines: [CubbyAPI.PurchaseReceiptLine]
    let available: CGFloat

    enum Column: String, CaseIterable {
        case quantity, category, project, cost

        var column: RelatedTableColumn {
            let expense = EntityCatalog[.expense]
            return switch self {
            case .quantity:
                RelatedTableColumn(
                    id: rawValue, header: "Quantity", width: .init(bucket: "sm"), isNumeric: true)
            case .category:
                RelatedTableColumn(
                    id: rawValue, header: "Category",
                    label: expense.field("spendingCategoryId")?.label, width: .init(bucket: "md"))
            case .project:
                RelatedTableColumn(
                    id: rawValue, header: "Project", label: expense.field("projectId")?.label,
                    width: .init(bucket: "md"))
            case .cost:
                RelatedTableColumn(
                    id: rawValue, header: "Cost", label: expense.field("cost")?.label,
                    width: .init(bucket: "sm"), isNumeric: true, isPinned: true)
            }
        }
    }

    private struct IdentifiableLine: Identifiable {
        let line: CubbyAPI.PurchaseReceiptLine
        var id: String { line.id }
    }

    var body: some View {
        let rows = lines.map(IdentifiableLine.init)
        RelatedRecordTable(
            nameHeader: "Item", nameWidth: .title, columns: Column.allCases.map(\.column), rows: rows,
            available: available, route: { .entityDetail(.expense, id: $0.id) }
        ) { entry in
            item(entry.line)
        } cell: { entry, column in
            if let column = Column(rawValue: column.id) { cell(entry.line, column) }
        } below: { entry in
            PurchaseReceiptLineParts(line: entry.line).gaps
        }
    }

    private func item(_ line: CubbyAPI.PurchaseReceiptLine) -> some View {
        let parts = PurchaseReceiptLineParts(line: line)
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            NavigationLink(value: Route.entityDetail(.expense, id: line.id)) {
                parts.titleBlock
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("relation.row.expense.\(line.id)")
            parts.plannedNote
            parts.productLink
        }
    }

    @ViewBuilder
    private func cell(_ line: CubbyAPI.PurchaseReceiptLine, _ column: Column) -> some View {
        switch column {
        case .quantity:
            value(line.quantityLabel, missing: "Not recorded")
        case .category:
            if line.categories.isEmpty {
                value(nil, missing: "Not recorded")
            } else {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    PurchaseReceiptLineParts(line: line).categoryLabels
                }
                .font(.footnote)
            }
        case .project:
            if let project = line.project {
                RecordReferenceLink(
                    ref: RecordReference(entity: .project, id: project.id, title: project.title),
                    style: .field)
            } else {
                value(nil, missing: "Not recorded")
            }
        case .cost:
            value(line.formattedCost, missing: "Price unknown", emphasized: true)
        }
    }

    @ViewBuilder
    private func value(_ text: String?, missing: String, emphasized: Bool = false) -> some View {
        if let text {
            Text(text)
                .monospacedDigit()
                .fontWeight(emphasized ? .medium : .regular)
                .foregroundStyle(emphasized ? CubbyTokens.foreground : CubbyTokens.graphiteSecondary)
        } else {
            Text("—").foregroundStyle(.tertiary).accessibilityLabel(missing)
        }
    }
}

struct PurchaseReceiptGaps: View {
    var expense: [PurchaseReceiptGap] = []
    let product: [PurchaseReceiptGap]
    var summary: String? = nil
    @State private var expanded = false

    private var summaryText: String {
        if let summary, !summary.isEmpty { return summary }
        let count = expense.count + product.count
        return count == 1 ? "1 record gap" : "\(count) record gaps"
    }

    var body: some View {
        let gaps = expense + product
        if !gaps.isEmpty {
            DisclosureGroup(isExpanded: $expanded) {
                details("Expense", gaps: expense)
                details("Product", gaps: product)
            } label: {
                Label(summaryText, icon: .info)
                    .frame(minHeight: CubbyTokens.touchTarget, alignment: .leading)
            }
            .font(.caption)
            .foregroundStyle(CubbyTokens.foregroundSecondary)
        }
    }

    @ViewBuilder
    private func details(_ title: String, gaps: [PurchaseReceiptGap]) -> some View {
        if !gaps.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(title).fontWeight(.semibold)
                ForEach(gaps.stableKeyed { "\($0.check):\($0.message)" }) { entry in
                    Text(entry.value.message)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.bottom, CubbyTokens.Space.sm)
        }
    }
}

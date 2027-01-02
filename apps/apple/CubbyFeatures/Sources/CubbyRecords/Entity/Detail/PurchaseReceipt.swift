import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

enum PurchaseReceipt {
    /// Whether an expense line is a tax, fee, discount or other adjustment, not a thing bought,
    /// matching web's `isPurchaseAdjustmentExpense`. An unclassified line stays with the items.
    static func isAdjustment(_ expense: EntityRow) -> Bool {
        guard let kind = expense.raw.recordValue("lineKind")?.stringValue else { return false }
        return kind != "principal" && kind != "unclassified"
    }

    /// Lines as a receipt prints them: the things bought, then the adjustments, each in the order
    /// the list gave them.
    static func ordered(_ expenses: [EntityRow]) -> [EntityRow] {
        expenses.filter { !isAdjustment($0) } + expenses.filter(isAdjustment)
    }

    struct Gap: Equatable {
        let check: String
        let message: String

        var missingFact: String? {
            switch check {
            case "product_brand": "brand"
            case "product_external_id": "identifier"
            case "product_image", "product_display_image": "photo"
            case "product_category": "product category"
            case "expense_cost": "price"
            case "expense_quantity": "quantity"
            default: nil
            }
        }
    }

    static func gaps(in row: EntityRow, entity: EntityKey) -> [Gap] {
        readGaps(row.raw.recordValue("dataQuality")?["gaps"], entity: entity)
    }

    static func productGaps(product: EntityRow?, id: String, expense: EntityRow, purchase: EntityRow?)
        -> [Gap]
    {
        if let product, product.raw.recordValue("dataQuality")?["gaps"]?.arrayValue != nil {
            return gaps(in: product, entity: .product)
        }
        return [expense, purchase].compactMap { $0 }.flatMap { record in
            readGaps(record.raw.recordValue("dataQuality")?["relatedGaps"], entity: .product, id: id)
        }
    }

    private static func readGaps(_ value: JSONValue?, entity: EntityKey, id: String? = nil) -> [Gap] {
        (value?.arrayValue ?? []).compactMap { gap in
            guard gap["targetType"]?.stringValue == entity.rawValue,
                id == nil || gap["targetId"]?.stringValue == id,
                let message = gap["message"]?.stringValue, !message.isEmpty
            else { return nil }
            return Gap(check: gap["check"]?.stringValue ?? "", message: message)
        }
    }

    static func gapSummary(_ gaps: [Gap]) -> String {
        let facts = distinct(gaps.compactMap(\.missingFact))
        let other = distinct(gaps.filter { $0.missingFact == nil }.map(\.message)).count
        if facts.isEmpty { return other == 1 ? "1 record gap" : "\(other) record gaps" }
        let missing = "Missing \(facts.formatted(.list(type: .and)))"
        return other == 0 ? missing : "\(missing) · +\(other)"
    }

    static func distinct(_ values: [String]) -> [String] {
        var seen = Set<String>()
        return values.filter { seen.insert($0).inserted }
    }

    static func product(for expense: EntityRow) -> RecordReference? {
        guard let field = EntityCatalog[.expense].field("productId"),
            let product = EntityFieldValue.reference(in: expense.raw, field: field, surface: "list")
        else { return nil }
        return RecordReference(product)
    }

    static func categories(for expense: EntityRow) -> [Category] {
        // Detail rows may include split allocations. List rows use the effective field envelope.
        if let value = expense.raw.recordValue("spendingCategoryAllocations"),
            let allocations = try? value.decoded(SpendingCategoryAllocations.self), !allocations.isEmpty
        {
            return allocations.map {
                Category(
                    name: $0.spendingCategoryName ?? SharedCopy.Spending.uncategorized,
                    suggested: $0.suggested == true, amount: $0.amount, incomplete: $0.incomplete)
            }
        }
        let descriptor = EntityCatalog[.expense]
        guard
            let fact = EntityRowPresentation.fact("spendingCategoryId", descriptor: descriptor, row: expense),
            EntityRowPresentation.isVisibleListFactValue(fact.value)
        else { return [] }
        let envelope = FieldEnvelope.of(expense.raw, key: "spendingCategoryId")
        let suggested: Bool
        if case .default(nil)? = envelope?.decision?.provenance {
            suggested = true
        } else {
            suggested = false
        }
        return [Category(name: fact.value, suggested: suggested)]
    }

    struct Category: Equatable {
        let name: String
        let suggested: Bool
        var amount: Double? = nil
        var incomplete = false

        func label(showAmount: Bool) -> String {
            var parts = [name]
            if showAmount {
                if let amount {
                    parts.append(amount.usdColumn)
                } else if incomplete {
                    parts.append("Unpriced share")
                }
            }
            if suggested { parts.append(SharedCopy.Proposal.suggested) }
            if incomplete { parts.append("Allocation incomplete") }
            return parts.joined(separator: " · ")
        }
    }

    static func quantity(in expense: EntityRow) -> String? {
        if let quantity = expense.raw.recordValue("productQuantity")?.doubleValue {
            if let unit = expense.raw.recordValue("productQuantityUnit")?.stringValue {
                return ValueFormat.displayQuantity(value: quantity, unit: unit)
            }
            return ValueFormat.number(quantity)
        }
        return expense.raw.recordValue("printedQuantity")?.doubleValue.map(ValueFormat.number)
    }

    private static func incurredCounts(in purchase: EntityRow) -> (count: Double, unpriced: Double)? {
        guard let count = purchase.raw.recordValue("incurredExpenseCount")?.doubleValue,
            let unpriced = purchase.raw.recordValue("unpricedIncurredExpenseCount")?.doubleValue
        else { return nil }
        return (count, unpriced)
    }

    static func unpricedLineNote(in purchase: EntityRow) -> String? {
        let incurred = incurredCounts(in: purchase)
        if incurred?.count == 0 { return "No incurred expenses" }
        guard let count = incurred?.unpriced ?? purchase.raw.recordValue("unpricedExpenseCount")?.doubleValue,
            count > 0
        else { return nil }
        return count == 1 ? "1 expense line unpriced" : "\(ValueFormat.count(count)) expense lines unpriced"
    }

    static func expenseTotalLabel(in purchase: EntityRow) -> String? {
        if let incurred = incurredCounts(in: purchase) {
            if incurred.count == 0 || incurred.unpriced == incurred.count { return nil }
            return incurred.unpriced > 0 ? "Priced lines subtotal" : "Expense lines"
        }
        guard let unpriced = purchase.raw.recordValue("unpricedExpenseCount")?.doubleValue, unpriced > 0
        else { return "Expense lines" }
        if purchase.raw.recordValue("expenseCount")?.doubleValue == unpriced { return nil }
        return "Priced lines subtotal"
    }

    /// Matches web's `hasNoPaymentFound`: zero linked bank transactions and no pending shipment bill.
    static func hasNoPaymentFound(in row: EntityRow) -> Bool {
        guard let settlement = row.raw.recordValue("financialReconciliation"),
            settlement.objectValue != nil
        else { return false }
        let bankCount =
            settlement["bankTransactionCount"]?.doubleValue
            ?? settlement["transactionCount"]?.doubleValue
        let hasPendingShipment = settlement["pendingShipmentAmount"]?.doubleValue != nil
        return bankCount == 0 && !hasPendingShipment
    }

    /// Verified posted bank payments matched to this purchase, matching web's `PurchasePaymentFacts`.
    static func matchedBankPayments(in row: EntityRow) -> Double? {
        guard !hasNoPaymentFound(in: row),
            let settlement = row.raw.recordValue("financialReconciliation"),
            (settlement["postedTransactionCount"]?.doubleValue ?? 0) > 0,
            let posted = settlement["postedTotal"]?.doubleValue
        else { return nil }
        let unverified = settlement["unverifiedPostedTotal"]?.doubleValue ?? 0
        return posted - unverified
    }

    static func paymentStatus(in row: EntityRow) -> String? {
        if hasNoPaymentFound(in: row) {
            return "No payment found"
        }
        let settlement = row.raw.recordValue("financialReconciliation")
        let outstanding = settlement?["outstandingTransactionCount"]?.doubleValue ?? 0
        if outstanding > 0 && (settlement?["postedTransactionCount"]?.doubleValue ?? 0) == 0 {
            return "Awaiting bank posting"
        }
        guard let status = settlement?["status"]?.stringValue else { return nil }
        switch status {
        case "pending":
            return outstanding > 0 ? "Awaiting bank posting" : "Payment unconfirmed"
        case "partly_settled": return "Partly settled"
        case "match": return "Settled"
        case "mismatch": return "Payment mismatch"
        case "unknown": return "Payment unconfirmed"
        default: return nil
        }
    }

    @MainActor
    static func shippingStatus(
        in row: EntityRow, shipments: GenericEntityListModel?, shopOrders: GenericEntityListModel?
    ) -> String? {
        if let status = row.raw.recordValue("effectiveDeliveryStatus")?.stringValue,
            let field = EntityCatalog[.purchase].field("effectiveDeliveryStatus")
        {
            return status == "pending" ? "Shipment pending" : EntityFieldValue.enumLabel(status, field: field)
        }
        guard let shipments, shipments.phase == .loaded, shipments.refreshError == nil else { return nil }
        guard shipments.rows.isEmpty else { return nil }
        if let shopOrders, shopOrders.phase == .loaded, shopOrders.refreshError == nil,
            let onlyOrder = shopOrders.rows.first, shopOrders.rows.count == 1, !shopOrders.hasMore,
            let fact = EntityRowPresentation.fact(
                "effectiveDeliveryStatus", descriptor: EntityCatalog[.shopOrder], row: onlyOrder),
            EntityRowPresentation.isVisibleListFactValue(fact.value)
        {
            return fact.value
        }
        return "No shipment linked"
    }
}

package struct PurchaseReceiptTotals: View {
    let row: EntityRow
    /// How many lines the totals cover, when the list above them holds some back.
    let heldLineCount: Int?

    package init(row: EntityRow, heldLineCount: Int? = nil) {
        self.row = row
        self.heldLineCount = heldLineCount
    }

    package var body: some View {
        let descriptor = EntityCatalog[.purchase]
        let unpriced = PurchaseReceipt.unpricedLineNote(in: row)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            let entries = [
                ("statedTotal", "Stated total"),
                ("expenseTotal", PurchaseReceipt.expenseTotalLabel(in: row)),
            ]
            ForEach(entries, id: \.0) { key, label in
                if let label, let fact = EntityRowPresentation.fact(key, descriptor: descriptor, row: row),
                    EntityRowPresentation.isVisibleListFactValue(fact.value)
                {
                    LabeledContent(label) {
                        Text(fact.value).monospacedDigit()
                    }
                }
            }
            if let heldLineCount {
                Label("Totals cover all \(ValueFormat.count(heldLineCount)) lines", icon: .info)
            }
            if let unpriced {
                Label(unpriced, icon: .info)
            }
        }
        .font(.footnote)
        .foregroundStyle(CubbyTokens.foregroundSecondary)
    }
}

/// The parts of one receipt line that iPhone rows and the iPad and Mac table both draw.
struct PurchaseReceiptParts {
    let row: EntityRow
    let product: EntityRow?
    let purchase: EntityRow?

    var reference: RecordReference? { PurchaseReceipt.product(for: row) }

    var gaps: PurchaseReceiptGaps {
        PurchaseReceiptGaps(
            expense: PurchaseReceipt.gaps(in: row, entity: .expense),
            product: reference.map {
                PurchaseReceipt.productGaps(product: product, id: $0.id, expense: row, purchase: purchase)
            } ?? [])
    }

    @ViewBuilder var plannedNote: some View {
        if row.raw.recordValue("future")?.boolValue == true {
            Label("Planned · Excluded from expense total", icon: .info)
                .font(.footnote)
                .foregroundStyle(CubbyTokens.foregroundSecondary)
        }
    }

    /// One label per category, with its share when the line is split or not fully allocated.
    @ViewBuilder var categoryLabels: some View {
        let categories = PurchaseReceipt.categories(for: row)
        let cost = row.raw.recordValue("cost")?.doubleValue
        if let field = EntityCatalog[.expense].field("spendingCategoryId") {
            ForEach(categories.stableKeyed { $0.name }) { entry in
                let category = entry.value
                categoryLabel(
                    category,
                    showAmount: categories.count > 1 || category.incomplete
                        || (category.amount != nil && category.amount != cost)
                )
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
                .frame(minHeight: EntityTableCell.minimumHeight)
                .modifier(
                    FieldExplanationPresenter(
                        field: field, subject: EntityRef(entity: .expense, id: row.id),
                        opensOnClick: true, displayed: FieldEnvelope.of(row.raw, field: field)))
            }
        }
    }

    @ViewBuilder
    private func categoryLabel(_ category: PurchaseReceipt.Category, showAmount: Bool) -> some View {
        // Keeps a minus sign on the same line as its figure.
        let label = category.label(showAmount: showAmount).replacing("−$", with: "−\u{2060}$")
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

    /// The line's Product, shortened to "Product" when it only repeats the line's own name.
    @ViewBuilder var productLink: some View {
        if let reference {
            Group {
                if let title = reference.title ?? product?.title,
                    title.caseInsensitiveCompare(row.title) == .orderedSame
                {
                    RecordReferenceLink(ref: shortened(reference), showsMark: true, hasMenu: false)
                        .accessibilityLabel("Product, \(title)")
                } else {
                    RecordReferenceLink(ref: reference, showsMark: true, hasMenu: false)
                }
            }
            .frame(minHeight: EntityTableCell.minimumHeight)
        }
    }

    private func shortened(_ reference: RecordReference) -> RecordReference {
        var short = reference
        short.title = "Product"
        return short
    }
}

/// An iPhone receipt line: the expense's own row, then its facts and gaps.
struct PurchaseReceiptLine: View {
    let row: EntityRow
    let columns: [String]?
    let contextFields: Set<String>
    let product: EntityRow?
    var purchase: EntityRow? = nil
    let showsFallbackImage: Bool

    var body: some View {
        let parts = PurchaseReceiptParts(row: row, product: product, purchase: purchase)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            NavigationLink(value: Route.entityDetail(.expense, id: row.id)) {
                EntityRowView(
                    key: .expense, row: row, columns: columns,
                    contextFields: contextFields.union([
                        "spendingCategoryId", "productId", "printedQuantity", "productQuantity",
                        "productQuantityUnit",
                    ]),
                    showsFallbackImage: showsFallbackImage, role: .related
                )
                .frame(minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("relation.row.expense.\(row.id)")

            parts.plannedNote

            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                if let quantity = PurchaseReceipt.quantity(in: row) {
                    Label(quantity, icon: .number)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .accessibilityLabel("Quantity, \(quantity)")
                }
                parts.categoryLabels
                parts.productLink
            }
            .font(.footnote)

            parts.gaps
        }
    }
}

/// A purchase's lines as a receipt table for iPad and Mac: item, quantity, category, project and
/// cost, with the same product link, badges and gaps the iPhone rows carry.
struct PurchaseReceiptTable<Command: View>: View {
    let lines: [EntityRow]
    let products: [String: EntityRow]
    let purchase: EntityRow
    let available: CGFloat
    @ViewBuilder let command: (EntityRow) -> Command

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

    var body: some View {
        RelatedRecordTable(
            nameHeader: "Item", nameWidth: .title, columns: Column.allCases.map(\.column), rows: lines,
            available: available, route: { .entityDetail(.expense, id: $0.id) }
        ) { line in
            HStack(alignment: .top, spacing: 0) {
                command(line)
                item(line)
            }
        } cell: { line, column in
            if let column = Column(rawValue: column.id) { cell(line, column) }
        } below: { line in
            parts(line).gaps
        }
    }

    private func parts(_ line: EntityRow) -> PurchaseReceiptParts {
        PurchaseReceiptParts(
            row: line, product: PurchaseReceipt.product(for: line).flatMap { products[$0.id] },
            purchase: purchase)
    }

    private func item(_ line: EntityRow) -> some View {
        let parts = parts(line)
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            NavigationLink(value: Route.entityDetail(.expense, id: line.id)) {
                EntityRowView(
                    key: .expense, row: line,
                    columns: [
                        "cost", "date", "productId", "spendingCategoryId", "projectId", "purchaseId",
                        "lineKind",
                    ],
                    showsFallbackImage: false, note: kindAndDay(line), role: .tableName)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("relation.row.expense.\(line.id)")
            parts.plannedNote
            parts.productLink
        }
    }

    /// What kind of line this is, and its day when that is not the purchase's own.
    private func kindAndDay(_ line: EntityRow) -> EntityRowView.Note? {
        let kind = EntityRowPresentation.fact("lineKind", descriptor: EntityCatalog[.expense], row: line)
            .map(\.value).flatMap { EntityRowPresentation.isVisibleListFactValue($0) ? $0 : nil }
        let day = line.raw.recordValue("date")?.stringValue
        let otherDay =
            day == purchase.raw.recordValue("date")?.stringValue
            ? nil : day.flatMap { DatePresentation.absolute(of: $0, compact: true) }
        let parts = [kind, otherDay].compactMap { $0 }
        return parts.isEmpty ? nil : .init(parts.joined(separator: " · "))
    }

    @ViewBuilder
    private func cell(_ line: EntityRow, _ column: Column) -> some View {
        let expense = EntityCatalog[.expense]
        switch column {
        case .quantity:
            value(PurchaseReceipt.quantity(in: line), missing: "Not recorded")
        case .category:
            let labels = PurchaseReceipt.categories(for: line)
            if labels.isEmpty {
                value(nil, missing: "Not recorded")
            } else {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    parts(line).categoryLabels
                }
                .font(.footnote)
            }
        case .project:
            if let field = expense.field("projectId") {
                EntityTableCell(
                    descriptor: expense, field: field, row: line,
                    fact: EntityRowPresentation.fact(field.key, descriptor: expense, row: line),
                    wraps: true)
            }
        case .cost:
            value(
                line.raw.recordValue("cost")?.doubleValue.map(\.usdColumn), missing: "Price unknown",
                emphasized: true)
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
    var expense: [PurchaseReceipt.Gap] = []
    let product: [PurchaseReceipt.Gap]
    @State private var expanded = false

    var body: some View {
        let gaps = expense + product
        if !gaps.isEmpty {
            DisclosureGroup(isExpanded: $expanded) {
                details("Expense", gaps: expense)
                details("Product", gaps: product)
            } label: {
                Label(PurchaseReceipt.gapSummary(gaps), icon: .info)
                    .frame(minHeight: CubbyTokens.touchTarget, alignment: .leading)
            }
            .font(.caption)
            .foregroundStyle(CubbyTokens.foregroundSecondary)
        }
    }

    @ViewBuilder
    private func details(_ title: String, gaps: [PurchaseReceipt.Gap]) -> some View {
        if !gaps.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(title).fontWeight(.semibold)
                ForEach(PurchaseReceipt.distinct(gaps.map(\.message)), id: \.self) { message in
                    Text(message)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.bottom, CubbyTokens.Space.sm)
        }
    }
}

#if DEBUG
    #Preview("iPhone receipt lines") {
        let product = EntityRow(
            id: "PRD-TEST1", title: "Recycled paper sketchbook", subtitle: nil, imageURL: nil,
            raw: [
                "dataQuality": [
                    "gaps": [
                        ["targetType": "product", "check": "product_brand", "message": "Brand is missing."],
                        [
                            "targetType": "product", "check": "product_external_id",
                            "message": "Identifier is missing.",
                        ],
                    ]
                ]
            ])
        let expense = EntityRow(
            id: "EXP-TEST1", title: "Recycled paper sketchbook with heavyweight sheets", subtitle: nil,
            imageURL: nil,
            raw: [
                "cost": 18.50, "printedQuantity": 2, "lineKind": "principal",
                "productId": "PRD-TEST1",
                "product": ["id": "PRD-TEST1", "name": "Recycled paper sketchbook"],
                "spendingCategoryAllocations": [
                    [
                        "spendingCategoryId": "SPC-TEST1", "spendingCategoryName": "Art supplies",
                        "amount": 18.50, "basis": "principal", "incomplete": false, "suggested": true,
                    ]
                ],
            ])
        let purchase = EntityRow(
            id: "PUR-TEST1", title: "Stationery shop", subtitle: nil, imageURL: nil,
            raw: ["statedTotal": 18.50, "expenseTotal": 18.50])
        NavigationStack {
            ScrollView {
                SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.sm) {
                    Text("Receipt lines").font(.headline)
                    PurchaseReceiptLine(
                        row: expense, columns: ["name", "cost", "lineKind"], contextFields: [],
                        product: product, showsFallbackImage: true)
                    Separator()
                    PurchaseReceiptTotals(row: purchase)
                }
                .padding(CubbyTokens.Space.md)
            }
            .background(CubbyTokens.canvas)
        }
    }
#endif

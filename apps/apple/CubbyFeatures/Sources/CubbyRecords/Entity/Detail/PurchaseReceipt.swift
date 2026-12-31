import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

enum PurchaseReceipt {
    static func orderedSections(_ sections: [RecordPageTabs.Drawn]) -> [RecordPageTabs.Drawn] {
        let order = [
            "expenses", "financial-settlement", "shipments", "shop-orders", "receiving", "inventory",
        ]
        return order.compactMap { id in sections.first { $0.id == id } }
            + sections.filter { !order.contains($0.id) }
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
            if suggested { parts.append("Suggested") }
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

    static func paymentStatus(in row: EntityRow) -> String? {
        let settlement = row.raw.recordValue("financialReconciliation")
        guard let status = settlement?["status"]?.stringValue else {
            return nil
        }
        switch status {
        case "pending":
            return (settlement?["outstandingTransactionCount"]?.doubleValue ?? 0) > 0
                ? "Awaiting bank posting" : "Pending bank match"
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

    package init(row: EntityRow) {
        self.row = row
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
            if let unpriced {
                Label(unpriced, icon: .info)
            }
        }
        .font(.footnote)
        .foregroundStyle(CubbyTokens.foregroundSecondary)
    }
}

struct PurchaseReceiptLine: View {
    let row: EntityRow
    let columns: [String]?
    let contextFields: Set<String>
    let product: EntityRow?
    var purchase: EntityRow? = nil
    let showsFallbackImage: Bool

    var body: some View {
        let reference = PurchaseReceipt.product(for: row)
        let categories = PurchaseReceipt.categories(for: row)
        let cost = row.raw.recordValue("cost")?.doubleValue
        let expenseGaps = PurchaseReceipt.gaps(in: row, entity: .expense)
        let productGaps =
            reference.map {
                PurchaseReceipt.productGaps(product: product, id: $0.id, expense: row, purchase: purchase)
            } ?? []
        let expense = EntityCatalog[.expense]
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            NavigationLink(value: Route.entityDetail(.expense, id: row.id)) {
                EntityRowView(
                    key: .expense, row: row, columns: columns,
                    contextFields: contextFields.union([
                        "spendingCategoryId", "productId", "printedQuantity", "productQuantity",
                        "productQuantityUnit",
                    ]),
                    showsFallbackImage: showsFallbackImage
                )
                .frame(minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("relation.row.expense.\(row.id)")

            if row.raw.recordValue("future")?.boolValue == true {
                Label("Planned expense · Excluded from total", icon: .info)
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
            }

            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                if let quantity = PurchaseReceipt.quantity(in: row) {
                    Label(quantity, icon: .number)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .accessibilityLabel("Quantity, \(quantity)")
                }
                if let field = expense.field("spendingCategoryId") {
                    ForEach(categories.stableKeyed { $0.name }) { entry in
                        let category = entry.value
                        categoryLabel(
                            category,
                            showAmount: categories.count > 1 || category.incomplete
                                || (category.amount != nil && category.amount != cost)
                        )
                        .frame(minHeight: CubbyTokens.touchTarget)
                        .modifier(
                            FieldExplanationPresenter(
                                field: field, subject: EntityRef(entity: .expense, id: row.id),
                                opensOnClick: true, displayed: FieldEnvelope.of(row.raw, field: field)))
                    }
                }
                if let reference {
                    productLink(reference)
                        .frame(minHeight: CubbyTokens.touchTarget)
                }
            }
            .font(.footnote)

            PurchaseReceiptGaps(expense: expenseGaps, product: productGaps)
        }
    }

    @ViewBuilder
    private func categoryLabel(_ category: PurchaseReceipt.Category, showAmount: Bool) -> some View {
        let label = category.label(showAmount: showAmount)
        if category.suggested {
            Label(label, icon: .info)
                .padding(.horizontal, CubbyTokens.Space.sm)
                .padding(.vertical, CubbyTokens.Space.xs)
                .background(CubbyTokens.proposalSurface, in: .rect(cornerRadius: CubbyTokens.Radius.chip))
                .overlay {
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip)
                        .strokeBorder(CubbyTokens.proposalBorder, lineWidth: CubbyTokens.hairlineWidth)
                }
        } else {
            Label(label, icon: .info)
                .foregroundStyle(CubbyTokens.interaction)
        }
    }

    private func compactProductReference(_ reference: RecordReference) -> RecordReference {
        var short = reference
        short.title = "Product"
        return short
    }

    @ViewBuilder
    private func productLink(_ reference: RecordReference) -> some View {
        if let title = reference.title ?? product?.title,
            title.caseInsensitiveCompare(row.title) == .orderedSame
        {
            let short = compactProductReference(reference)
            RecordReferenceLink(ref: short, showsMark: true, hasMenu: false)
                .accessibilityLabel("Product, \(title)")
        } else {
            RecordReferenceLink(ref: reference, showsMark: true, hasMenu: false)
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
                    SheetCardDivider(inset: 0)
                    PurchaseReceiptTotals(row: purchase)
                }
                .padding(CubbyTokens.Space.md)
            }
            .background(CubbyTokens.canvas)
        }
    }
#endif

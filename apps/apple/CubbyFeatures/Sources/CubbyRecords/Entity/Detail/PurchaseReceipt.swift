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

    static func gaps(in row: EntityRow, entity: EntityKey) -> [String] {
        let gaps = row.raw.recordValue("dataQuality")?["gaps"]?.arrayValue ?? []
        return gaps.compactMap { gap in
            guard gap["targetType"]?.stringValue == entity.rawValue else { return nil }
            return gap["message"]?.stringValue
        }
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
                Category(name: $0.spendingCategoryName ?? "Uncategorized", suggested: $0.suggested == true)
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
    }

    static func paymentStatus(in row: EntityRow) -> String? {
        guard let status = row.raw.recordValue("financialReconciliation")?["status"]?.stringValue else {
            return nil
        }
        switch status {
        case "pending": return "Pending bank match"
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

struct PurchaseReceiptTotals: View {
    let row: EntityRow

    var body: some View {
        let descriptor = EntityCatalog[.purchase]
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            ForEach(["statedTotal", "expenseTotal"], id: \.self) { key in
                if let fact = EntityRowPresentation.fact(key, descriptor: descriptor, row: row),
                    EntityRowPresentation.isVisibleListFactValue(fact.value)
                {
                    LabeledContent(key == "statedTotal" ? "Stated total" : "Expense lines") {
                        Text(fact.value).monospacedDigit()
                    }
                }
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
    let showsFallbackImage: Bool

    var body: some View {
        let reference = PurchaseReceipt.product(for: row)
        let categories = PurchaseReceipt.categories(for: row)
        let expenseGaps = PurchaseReceipt.gaps(in: row, entity: .expense)
        let productGaps = product.map { PurchaseReceipt.gaps(in: $0, entity: .product) } ?? []
        let expense = EntityCatalog[.expense]
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            NavigationLink(value: Route.entityDetail(.expense, id: row.id)) {
                EntityRowView(
                    key: .expense, row: row, columns: columns,
                    contextFields: contextFields.union(["spendingCategoryId", "productId", "printedQuantity"]
                    ),
                    showsFallbackImage: showsFallbackImage
                )
                .frame(minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("relation.row.expense.\(row.id)")

            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                if let quantity = EntityRowPresentation.fact(
                    "printedQuantity", descriptor: expense, row: row),
                    EntityRowPresentation.isVisibleListFactValue(quantity.value)
                {
                    Label(quantity.value, icon: .number)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .accessibilityLabel("Quantity, \(quantity.value)")
                }
                if let field = expense.field("spendingCategoryId") {
                    ForEach(categories.stableKeyed { $0.name }) { entry in
                        categoryLabel(entry.value)
                            .frame(minHeight: CubbyTokens.touchTarget)
                            .modifier(
                                FieldExplanationPresenter(
                                    field: field, subject: EntityRef(entity: .expense, id: row.id),
                                    opensOnClick: true, displayed: FieldEnvelope.of(row.raw, field: field)))
                    }
                }
            }
            .font(.footnote)

            if !expenseGaps.isEmpty {
                gapLine("Expense", messages: expenseGaps)
            }

            if let reference {
                RecordReferenceLink(ref: reference, showsMark: true, hasMenu: false)
                    .frame(minHeight: CubbyTokens.touchTarget, alignment: .leading)
            }
            if !productGaps.isEmpty {
                gapLine("Product", messages: productGaps)
            }
        }
    }

    @ViewBuilder
    private func categoryLabel(_ category: PurchaseReceipt.Category) -> some View {
        if category.suggested {
            Label("\(category.name) · Suggested", icon: .info)
                .padding(.horizontal, CubbyTokens.Space.sm)
                .padding(.vertical, CubbyTokens.Space.xs)
                .background(CubbyTokens.proposalSurface, in: .rect(cornerRadius: CubbyTokens.Radius.chip))
                .overlay {
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip)
                        .strokeBorder(CubbyTokens.proposalBorder, lineWidth: CubbyTokens.hairlineWidth)
                }
        } else {
            Label(category.name, icon: .info)
                .foregroundStyle(CubbyTokens.interaction)
        }
    }

    private func gapLine(_ label: String, messages: [String]) -> some View {
        Label("\(label) · \(messages.joined(separator: " · "))", icon: .info)
            .font(.caption)
            .foregroundStyle(CubbyTokens.foregroundSecondary)
            .fixedSize(horizontal: false, vertical: true)
    }
}

#if DEBUG
    #Preview("iPhone receipt lines") {
        let product = EntityRow(
            id: "PRD-TEST1", title: "Recycled paper sketchbook", subtitle: nil, imageURL: nil,
            raw: [
                "dataQuality": [
                    "gaps": [
                        ["targetType": "product", "message": "Missing brand"],
                        ["targetType": "product", "message": "Missing identifier"],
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

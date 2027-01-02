import CubbyKit
import CubbyTestSupport
import Foundation
import Testing

@testable import CubbyRecords

@MainActor
struct PurchaseReceiptTests {
    @Test
    func pendingEvidenceStaysSeparateFromPurchaseQuality() {
        let purchase = row([
            "dataQuality": ["status": "complete", "score": 100, "passed": 5, "missing": 0],
            "financialReconciliation": ["status": "pending", "transactionCount": 0],
            "effectiveDeliveryStatus": "pending",
        ])

        #expect(PurchaseReceipt.paymentStatus(in: purchase) == "No payment found")
        #expect(
            PurchaseReceipt.shippingStatus(in: purchase, shipments: nil, shopOrders: nil)
                == "Shipment pending")
        #expect(
            DetailQualityFoot.label(row: purchase, checkCount: nil, scopesToPurchase: true)
                == "Purchase quality 100/100 · 5 of 5 checks passed")
    }

    @Test("Things bought come before taxes, fees and discounts, each in list order")
    func receiptPutsItemsBeforeAdjustments() {
        let lines = [
            ("tax", "tax"), ("rice", "principal"), ("discount", "discount"), ("hooks", nil),
            ("soil", "unclassified"),
        ].map { name, kind in
            EntityRow(
                id: name, title: name, subtitle: nil, imageURL: nil,
                raw: ["lineKind": kind.map(JSONValue.string) ?? .null])
        }
        #expect(PurchaseReceipt.ordered(lines).map(\.id) == ["rice", "hooks", "soil", "tax", "discount"])
    }

    @Test
    func missingSettlementAndDeliveryEvidenceDoNotCreateAWait() {
        let purchase = row(["statedTotal": 42, "expenseTotal": 42])
        #expect(PurchaseReceipt.paymentStatus(in: purchase) == nil)
        #expect(PurchaseReceipt.shippingStatus(in: purchase, shipments: nil, shopOrders: nil) == nil)
    }

    @Test
    func relatedGapsBelongToTheRecordThatReportsThem() {
        let item = row([
            "dataQuality": [
                "gaps": [
                    ["targetType": "expense", "message": "Missing price"],
                    ["targetType": "product", "message": "Missing brand"],
                ]
            ]
        ])
        #expect(PurchaseReceipt.gaps(in: item, entity: .expense).map(\.message) == ["Missing price"])
        #expect(PurchaseReceipt.gaps(in: item, entity: .product).map(\.message) == ["Missing brand"])
        #expect(PurchaseReceipt.gaps(in: item, entity: .purchase).isEmpty)
    }

    @Test
    func tentativeListCategoryIsDistinctFromASourcedDefault() {
        typealias Fixture = FieldEnvelopeFixture
        func expense(provenance: JSONValue) -> EntityRow {
            row(
                Fixture.row(
                    ["spendingCategory": ["id": "SPC-TEST1", "name": "Art supplies"]],
                    fields: [
                        "spendingCategoryId": Fixture.envelope(
                            result: Fixture.live(Fixture.decision("SPC-TEST1", provenance: provenance)))
                    ]))
        }

        let proposal = expense(provenance: ["kind": "default"])
        let sourced = expense(provenance: [
            "kind": "default",
            "source": ["entityKind": "vendor", "entityId": "VND-TEST1", "name": "Stationery shop"],
        ])
        #expect(PurchaseReceipt.categories(for: proposal).first?.suggested == true)
        #expect(PurchaseReceipt.categories(for: sourced).first?.suggested == false)
    }

    @Test
    func splitAdjustmentKeepsAmountsWhenAnAllocationIsIncomplete() throws {
        let adjustment = try readRow(
            .expense,
            """
            {
              "id": "EXP-TEST1", "name": "Tax", "cost": 3.5,
              "spendingCategoryAllocations": [
                {"spendingCategoryId": "SPC-TEST1", "spendingCategoryName": "Art supplies",
                 "amount": 2.5, "basis": "positive", "incomplete": true, "suggested": true},
                {"spendingCategoryId": null, "spendingCategoryName": null,
                 "amount": 1, "basis": "unclassified", "incomplete": true}
              ]
            }
            """)
        let categories = PurchaseReceipt.categories(for: adjustment)
        #expect(
            categories == [
                .init(name: "Art supplies", suggested: true, amount: 2.5, incomplete: true),
                .init(name: "Uncategorized", suggested: false, amount: 1, incomplete: true),
            ])
        #expect(
            categories.first?.label(showAmount: true)
                == "Art supplies · $2.50 · Suggested · Allocation incomplete")
        #expect(
            categories.last?.label(showAmount: true)
                == "Uncategorized · $1.00 · Allocation incomplete")
    }

    @Test
    func partialPurchaseUsesTheOrderWideUnpricedCount() throws {
        let purchase = try readRow(
            .purchase,
            """
            {
              "id": "PUR-TEST1", "displayName": "Stationery order", "statedTotal": 40,
              "expenseCount": 7, "unpricedExpenseCount": 1, "expenseTotal": 32.5
            }
            """)
        #expect(PurchaseReceipt.unpricedLineNote(in: purchase) == "1 expense line unpriced")
        #expect(PurchaseReceipt.expenseTotalLabel(in: purchase) == "Priced lines subtotal")

        let unpriced = try readRow(
            .purchase,
            """
            {"id": "PUR-TEST2", "displayName": "Unpriced order", "expenseCount": 2,
             "unpricedExpenseCount": 2, "expenseTotal": 0}
            """)
        #expect(PurchaseReceipt.expenseTotalLabel(in: unpriced) == nil)
    }

    @Test
    func purchaseTotalUsesIncurredCountsAndPreservesKnownZero() throws {
        let purchase = try readRow(
            .purchase,
            """
            {"id": "PUR-TEST1", "displayName": "Mixed order", "expenseCount": 2,
             "unpricedExpenseCount": 1, "incurredExpenseCount": 1,
             "unpricedIncurredExpenseCount": 1, "expenseTotal": 0}
            """)
        #expect(PurchaseReceipt.unpricedLineNote(in: purchase) == "1 expense line unpriced")
        #expect(PurchaseReceipt.expenseTotalLabel(in: purchase) == nil)

        let planned = try readRow(
            .purchase,
            """
            {"id": "PUR-TEST2", "displayName": "Planned order", "expenseCount": 1,
             "unpricedExpenseCount": 0, "incurredExpenseCount": 0,
             "unpricedIncurredExpenseCount": 0, "expenseTotal": 0}
            """)
        #expect(PurchaseReceipt.unpricedLineNote(in: planned) == "No incurred expenses")
        #expect(PurchaseReceipt.expenseTotalLabel(in: planned) == nil)

        let zero = try readRow(
            .purchase,
            """
            {"id": "PUR-TEST3", "displayName": "Free order", "expenseCount": 2,
             "unpricedExpenseCount": 1, "incurredExpenseCount": 1,
             "unpricedIncurredExpenseCount": 0, "expenseTotal": 0}
            """)
        #expect(PurchaseReceipt.unpricedLineNote(in: zero) == nil)
        #expect(PurchaseReceipt.expenseTotalLabel(in: zero) == "Expense lines")
    }

    @Test
    func linkedExpenseShowsSignedQuantityAndItsMassUnit() throws {
        let linked = try readRow(
            .expense,
            """
            {
              "id": "EXP-TEST1", "name": "Rice return", "productId": "PRD-TEST1",
              "productQuantity": -1.5, "productQuantityUnit": "kg", "printedQuantity": null
            }
            """)
        let unlinked = try readRow(
            .expense,
            """
            {
              "id": "EXP-TEST2", "name": "Mugs", "productId": null,
              "productQuantity": null, "productQuantityUnit": null, "printedQuantity": 2
            }
            """)
        #expect(PurchaseReceipt.quantity(in: linked) == ValueFormat.displayQuantity(value: -1.5, unit: "kg"))
        #expect(PurchaseReceipt.quantity(in: unlinked) == "2")
    }

    @Test(arguments: ["pending", "unknown"])
    func noLinkedBankPaymentUsesExplicitWording(status: String) throws {
        let purchase = try readRow(
            .purchase,
            """
            {
              "id": "PUR-TEST1", "displayName": "Stationery order",
              "financialReconciliation": {
                "status": "\(status)", "transactionCount": 0, "postedTransactionCount": 0,
                "outstandingTransactionCount": 0, "postedTotal": 0, "projectedTotal": 0,
                "expectedRemainder": null, "postedRefundTotal": 0, "delta": null
              }
            }
            """)
        #expect(PurchaseReceipt.hasNoPaymentFound(in: purchase))
        #expect(PurchaseReceipt.paymentStatus(in: purchase) == "No payment found")
        #expect(PurchaseReceipt.matchedBankPayments(in: purchase) == nil)
    }

    @Test
    func bankTransactionCountAndPendingShipmentMatchWebNoPaymentRule() throws {
        let nonBankOnly = try readRow(
            .purchase,
            """
            {
              "id": "PUR-TEST1", "displayName": "Expected projection",
              "financialReconciliation": {
                "status": "pending", "transactionCount": 1, "bankTransactionCount": 0,
                "postedTransactionCount": 0, "outstandingTransactionCount": 0,
                "postedTotal": 0, "projectedTotal": 25, "expectedRemainder": 25,
                "postedRefundTotal": 0, "delta": null
              }
            }
            """)
        #expect(PurchaseReceipt.hasNoPaymentFound(in: nonBankOnly))
        #expect(PurchaseReceipt.paymentStatus(in: nonBankOnly) == "No payment found")

        let expectedOnlyOutstanding = try readRow(
            .purchase,
            """
            {
              "id": "PUR-TEST1B", "displayName": "Expected projection awaiting bank",
              "financialReconciliation": {
                "status": "pending", "transactionCount": 1, "bankTransactionCount": 0,
                "postedTransactionCount": 0, "outstandingTransactionCount": 1,
                "postedTotal": 0, "projectedTotal": 25, "expectedRemainder": 25,
                "postedRefundTotal": 0, "delta": null
              }
            }
            """)
        #expect(PurchaseReceipt.hasNoPaymentFound(in: expectedOnlyOutstanding))
        #expect(PurchaseReceipt.paymentStatus(in: expectedOnlyOutstanding) == "No payment found")

        let pendingShipment = try readRow(
            .purchase,
            """
            {
              "id": "PUR-TEST2", "displayName": "Awaiting shipment charge",
              "financialReconciliation": {
                "status": "pending", "transactionCount": 0, "bankTransactionCount": 0,
                "pendingShipmentAmount": 19.5, "postedTransactionCount": 0,
                "outstandingTransactionCount": 0, "postedTotal": 0, "projectedTotal": 0,
                "expectedRemainder": 19.5, "postedRefundTotal": 0, "delta": null
              }
            }
            """)
        #expect(!PurchaseReceipt.hasNoPaymentFound(in: pendingShipment))
        #expect(PurchaseReceipt.paymentStatus(in: pendingShipment) == "Payment unconfirmed")

        let partlyVerified = try readRow(
            .purchase,
            """
            {
              "id": "PUR-TEST3", "displayName": "Partially verified charge",
              "financialReconciliation": {
                "status": "mismatch", "transactionCount": 2, "bankTransactionCount": 2,
                "postedTransactionCount": 2, "outstandingTransactionCount": 0,
                "postedTotal": 40, "unverifiedPostedTotal": 12.5, "projectedTotal": 40,
                "expectedRemainder": 0, "postedRefundTotal": 0, "delta": 12.5
              }
            }
            """)
        #expect(PurchaseReceipt.matchedBankPayments(in: partlyVerified) == 27.5)
    }

    @Test
    func linkedPendingTransactionAwaitsPosting() throws {
        let purchase = try readRow(
            .purchase,
            """
            {
              "id": "PUR-TEST1", "displayName": "Stationery order", "expenseTotal": 32.5,
              "financialReconciliation": {
                "status": "pending", "transactionCount": 1, "postedTransactionCount": 0,
                "outstandingTransactionCount": 1, "postedTotal": 0, "projectedTotal": 32.5,
                "expectedRemainder": 32.5, "postedRefundTotal": 0, "delta": 0
              }
            }
            """)
        #expect(PurchaseReceipt.paymentStatus(in: purchase) == "Awaiting bank posting")
    }

    @Test
    func relatedGapFallbackMatchesProductAndCompactsPhotoChecks() {
        let expense = row([
            "dataQuality": [
                "relatedGaps": [
                    [
                        "targetType": "product", "targetId": "PRD-TEST1", "check": "product_external_id",
                        "message": "No identifier.",
                    ],
                    [
                        "targetType": "product", "targetId": "PRD-TEST2", "check": "product_brand",
                        "message": "No brand.",
                    ],
                ]
            ]
        ])
        let purchase = row([
            "dataQuality": [
                "relatedGaps": [
                    [
                        "targetType": "product", "targetId": "PRD-TEST1", "check": "product_image",
                        "message": "No attached photo.",
                    ],
                    [
                        "targetType": "product", "targetId": "PRD-TEST1", "check": "product_display_image",
                        "message": "No display photo.",
                    ],
                ]
            ]
        ])
        let gaps = PurchaseReceipt.productGaps(
            product: nil, id: "PRD-TEST1", expense: expense, purchase: purchase)
        #expect(gaps.map(\.message) == ["No identifier.", "No attached photo.", "No display photo."])
        #expect(PurchaseReceipt.gapSummary(gaps) == "Missing identifier and photo")

        let current = row(["dataQuality": ["gaps": []]])
        #expect(
            PurchaseReceipt.productGaps(
                product: current, id: "PRD-TEST1", expense: expense, purchase: purchase
            ).isEmpty)
    }

    private func readRow(_ entity: EntityKey, _ wire: String) throws -> EntityRow {
        let raw = try JSONDecoder().decode(JSONValue.self, from: Data(wire.utf8))
        return try #require(EntityCatalog[entity].row(from: raw))
    }

    private func row(_ raw: JSONValue) -> EntityRow {
        EntityRow(id: "TEST-0001", title: "Synthetic record", subtitle: nil, imageURL: nil, raw: raw)
    }
}

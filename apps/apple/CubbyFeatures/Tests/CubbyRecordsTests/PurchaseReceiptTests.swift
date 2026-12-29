import CubbyKit
import CubbyTestSupport
import Testing

@testable import CubbyRecords

@MainActor
struct PurchaseReceiptTests {
    @Test
    func pendingEvidenceStaysSeparateFromPurchaseQuality() {
        let purchase = row([
            "dataQuality": ["status": "complete", "score": 100, "passed": 5, "missing": 0],
            "financialReconciliation": ["status": "pending"],
            "effectiveDeliveryStatus": "pending",
        ])

        #expect(PurchaseReceipt.paymentStatus(in: purchase) == "Pending bank match")
        #expect(
            PurchaseReceipt.shippingStatus(in: purchase, shipments: nil, shopOrders: nil)
                == "Shipment pending")
        #expect(
            DetailQualityFoot.label(row: purchase, checkCount: nil, scopesToPurchase: true)
                == "Purchase quality 100/100 · 5 of 5 checks passed")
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
    func receiptLineKeepsEachCategoryAllocationAndItsTentativeState() {
        let adjustment = row([
            "spendingCategoryAllocations": [
                [
                    "spendingCategoryId": "SPC-TEST1", "spendingCategoryName": "Art supplies",
                    "amount": 2, "basis": "positive", "incomplete": false, "suggested": true,
                ],
                [
                    "spendingCategoryId": "SPC-TEST2", "spendingCategoryName": "Office supplies",
                    "amount": 1, "basis": "positive", "incomplete": false,
                ],
            ]
        ])
        #expect(
            PurchaseReceipt.categories(for: adjustment) == [
                .init(name: "Art supplies", suggested: true),
                .init(name: "Office supplies", suggested: false),
            ])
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

    private func row(_ raw: JSONValue) -> EntityRow {
        EntityRow(id: "TEST-0001", title: "Synthetic record", subtitle: nil, imageURL: nil, raw: raw)
    }
}

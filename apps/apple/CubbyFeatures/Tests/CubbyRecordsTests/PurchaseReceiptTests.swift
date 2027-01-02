import CubbyAPI
import CubbyKit
import Foundation
import Testing

@testable import CubbyRecords

@MainActor
struct PurchaseReceiptTests {
    private static let sampleReceiptJSON = """
        {
          "purchaseId": "PUR-TEST1",
          "items": [
            {
              "id": "EXP-ITEM1",
              "title": "Recycled paper sketchbook",
              "isAdjustment": false,
              "lineKind": "principal",
              "lineKindLabel": null,
              "cost": 18.5,
              "formattedCost": "$18.50",
              "quantityLabel": "2",
              "date": "2026-10-01",
              "otherDayLabel": null,
              "planned": false,
              "plannedNote": null,
              "product": {
                "id": "PRD-TEST1",
                "title": "Recycled paper sketchbook",
                "shortenedLabel": "Product"
              },
              "project": {
                "id": "PRJ-TEST1",
                "title": "Studio supplies"
              },
              "categories": [
                {
                  "name": "Art supplies",
                  "suggested": true,
                  "amount": 18.5,
                  "incomplete": false,
                  "label": "Art supplies · Suggested"
                }
              ],
              "expenseGaps": [],
              "productGaps": [
                {
                  "check": "product_brand",
                  "message": "Brand is missing.",
                  "missingFact": "brand"
                }
              ],
              "gapSummary": "Missing brand"
            }
          ],
          "adjustments": [
            {
              "id": "EXP-TAX1",
              "title": "Sales tax",
              "isAdjustment": true,
              "lineKind": "tax",
              "lineKindLabel": "Tax",
              "cost": 1.5,
              "formattedCost": "$1.50",
              "quantityLabel": null,
              "date": "2026-10-01",
              "otherDayLabel": null,
              "planned": false,
              "plannedNote": null,
              "product": null,
              "project": null,
              "categories": [],
              "expenseGaps": [],
              "productGaps": [],
              "gapSummary": null
            }
          ],
          "totals": {
            "statedTotal": 20.0,
            "formattedStatedTotal": "$20.00",
            "expenseTotal": 20.0,
            "formattedExpenseTotal": "$20.00",
            "expenseTotalLabel": "Expense lines",
            "unpricedLineNote": null,
            "varianceAmount": 0,
            "varianceLabel": null,
            "varianceTone": "positive",
            "reconciliationStatus": "match",
            "reconciliationSummary": "Expense lines match the stated total."
          },
          "payment": {
            "statusLabel": "Settled",
            "tone": "positive",
            "hasNoPaymentFound": false,
            "matchedBankPayments": 20.0,
            "formattedMatchedBankPayments": "$20.00"
          },
          "shipping": {
            "statusLabel": "Delivered",
            "tone": "positive"
          },
          "blocks": [
            {
              "kind": "stats",
              "title": "Receipt summary",
              "figures": [
                {"label": "Stated total", "value": 20, "format": "money"}
              ]
            }
          ]
        }
        """

    private static func decodeReceipt(_ json: String) throws -> PurchaseReceiptOut {
        try JSONDecoder().decode(PurchaseReceiptOut.self, from: Data(json.utf8))
    }

    @Test
    func modelConsumesServerReceiptItemsAdjustmentsTotalsPaymentShippingAndBlocks() async throws {
        let out = try Self.decodeReceipt(Self.sampleReceiptJSON)
        let model = PurchaseReceiptModel(purchaseID: "PUR-TEST1") { input in
            #expect(input.purchaseId == "PUR-TEST1")
            return out
        }

        await model.reload()

        #expect(model.hasLoaded)
        #expect(model.errorMessage == nil)
        #expect(model.orderedLines.map(\.id) == ["EXP-ITEM1", "EXP-TAX1"])
        #expect(model.orderedLines[0].isAdjustment == false)
        #expect(model.orderedLines[1].isAdjustment == true)
        #expect(model.orderedLines[0].product?.shortenedLabel == "Product")
        #expect(model.orderedLines[0].categories.first?.label == "Art supplies · Suggested")
        #expect(model.productGaps(for: "PRD-TEST1").map(\.message) == ["Brand is missing."])

        let receipt = try #require(model.receipt)
        #expect(receipt.totals.formattedStatedTotal == "$20.00")
        #expect(receipt.totals.expenseTotalLabel == "Expense lines")
        #expect(receipt.payment.statusLabel == "Settled")
        #expect(receipt.payment.formattedMatchedBankPayments == "$20.00")
        #expect(receipt.shipping.statusLabel == "Delivered")

        let presentation = try #require(model.reportPresentation)
        #expect(presentation.blocks.count == 1)
    }

    @Test
    func modelSurfacesErrorAndRecoversOnRetry() async throws {
        struct OfflineError: Error, LocalizedError {
            var errorDescription: String? { "Offline" }
        }
        actor Counter {
            var calls = 0
            func next() -> Int {
                calls += 1
                return calls
            }
        }
        let counter = Counter()
        let out = try Self.decodeReceipt(Self.sampleReceiptJSON)
        let model = PurchaseReceiptModel(purchaseID: "PUR-TEST1") { _ in
            if await counter.next() == 1 { throw OfflineError() }
            return out
        }

        await model.reload()
        #expect(model.errorMessage != nil)
        #expect(model.receipt == nil)

        await model.reload(replacing: false)
        #expect(model.errorMessage == nil)
        #expect(model.receipt != nil)
    }
}

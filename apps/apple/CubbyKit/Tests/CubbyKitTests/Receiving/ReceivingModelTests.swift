import CubbyAPISupport
import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitWorkflows

/// Receiving never changes stock by default: a Product the server reports as already counted opens
/// on "Nothing new arrived", and units are only written after "Additional units arrived" plus a typed
/// positive quantity and a location. Which Products are counted, the prefill, the unit, and the
/// move/add/create plan are the server's (`inventory.receivingContext`, tested in
/// `receiving-guidance.unit.test.ts`); these tests pin that the model renders them as given.
@Suite("receivingModel")
@MainActor
struct ReceivingModelTests {
    @MainActor
    final class FakeService: ReceivingService {
        struct Call: Equatable {
            let expenseID: String
            let productID: ProductCode
            let locationID: LocationCode
            let action: ReceivingAction
        }

        let snapshot: ReceivingSnapshot
        var failure: Error?
        private(set) var received: [Call] = []
        private(set) var attemptKeys: [String] = []
        var loseResponse = false
        private var applied: Set<String> = []

        init(snapshot: ReceivingSnapshot) { self.snapshot = snapshot }

        func receivingSnapshot(productID: ProductCode) async throws -> ReceivingSnapshot { snapshot }
        func receivingLocations() async throws -> [ReceivingLocation] {
            [
                ReceivingLocation(id: ReceivingModelTests.pantry, name: "Pantry", path: nil),
                ReceivingLocation(id: ReceivingModelTests.garage, name: "Garage", path: nil),
            ]
        }
        func receive(
            expenseID: String, productID: ProductCode, locationID: LocationCode, action: ReceivingAction,
            idempotencyKey: String
        ) async throws {
            attemptKeys.append(idempotencyKey)
            if let failure { throw failure }
            if applied.insert(idempotencyKey).inserted {
                received.append(
                    Call(expenseID: expenseID, productID: productID, locationID: locationID, action: action))
            }
            if loseResponse { throw URLError(.networkConnectionLost) }
        }
    }

    struct Refusal: Error, LocalizedError {
        var errorDescription: String? {
            "CONSTRAINT_VIOLATION: This Product is already stocked here; review and choose Add to count."
        }
    }

    struct LoadFailing: ReceivingService {
        func receivingSnapshot(productID: ProductCode) async throws -> ReceivingSnapshot { throw Refusal() }
        func receivingLocations() async throws -> [ReceivingLocation] { [] }
        func receive(
            expenseID: String, productID: ProductCode, locationID: LocationCode, action: ReceivingAction,
            idempotencyKey: String
        )
            async throws
        {}
    }

    nonisolated static let pantry = LocationCode("LOC-AAAA")
    nonisolated static let garage = LocationCode("LOC-BBBB")

    static func snapshot(
        stock: [ReceivingStock] = [], alreadyCounted: Bool = false,
        suggestedPlan: ReceivingPlan = .create, locationPlans: [LocationCode: ReceivingPlan] = [:]
    ) -> ReceivingSnapshot {
        ReceivingSnapshot(
            productID: ProductCode("PRD-4K7M"), productName: "Sample flour", stock: stock,
            alreadyCounted: alreadyCounted, defaultQuantity: alreadyCounted ? nil : 1,
            defaultUnit: "each", suggestedPlan: suggestedPlan, locationPlans: locationPlans)
    }

    static let pantryStock = ReceivingStock(
        id: InventoryEntryCode("INV-1111"), locationID: pantry, locationName: "Pantry", value: 2, unit: "each"
    )

    func loaded(_ snapshot: ReceivingSnapshot) async -> (ReceivingModel, FakeService) {
        let fake = FakeService(snapshot: snapshot)
        let model = ReceivingModel(expenseID: "EXP-1", productID: snapshot.productID, service: fake)
        await model.load()
        return (model, fake)
    }

    @Test func existingStockDefaultsToNothingNewAndBlocksReceiving() async {
        let (model, fake) = await loaded(Self.snapshot(stock: [Self.pantryStock], alreadyCounted: true))
        #expect(model.alreadyCounted)
        #expect(model.decision == .nothingNew)
        model.locationID = Self.garage
        model.quantityText = "1"
        #expect(!model.canReceive)
        await model.receive()
        #expect(fake.received.isEmpty)
    }

    @Test func serverVerdictDecidesCountedNotTheClient() async {
        let (model, _) = await loaded(Self.snapshot(stock: [Self.pantryStock]))
        #expect(!model.alreadyCounted)
        #expect(model.decision == .additionalUnits)
    }

    @Test func additionalUnitsNeedAnExplicitPositiveQuantityAndLocation() async {
        let (model, fake) = await loaded(Self.snapshot(stock: [Self.pantryStock], alreadyCounted: true))
        model.chooseAdditionalUnits()
        #expect(model.quantityText.isEmpty)
        model.locationID = Self.pantry
        #expect(!model.canReceive)
        for bad in ["0", "-1", "abc", "nan", "inf"] {
            model.quantityText = bad
            #expect(!model.canReceive, "\(bad) must not enable receiving")
        }
        model.quantityText = "2"
        model.locationID = nil
        #expect(!model.canReceive)
        model.locationID = Self.pantry
        #expect(model.canReceive)
        #expect(fake.received.isEmpty)
    }

    @Test func entryAtChosenLocationAddsInItsUnit() async {
        let stock = ReceivingStock(
            id: Self.pantryStock.id, locationID: Self.pantry, locationName: "Pantry",
            value: 2, unit: "bag")
        let modelSnapshot = Self.snapshot(
            stock: [stock], alreadyCounted: true,
            locationPlans: [Self.pantry: .add(entry: stock.id, unit: "bag")])
        let (model, fake) = await loaded(modelSnapshot)
        model.chooseAdditionalUnits()
        model.locationID = Self.pantry
        model.quantityText = "1.5"
        #expect(model.plan == .add(entry: stock.id, unit: "bag"))
        await model.receive()
        #expect(model.didReceive)
        #expect(
            fake.received == [
                .init(
                    expenseID: "EXP-1", productID: modelSnapshot.productID, locationID: Self.pantry,
                    action: .add(entry: stock.id, amount: ReceivingAmount(value: 1.5, unit: "bag")))
            ])
    }

    @Test func otherLocationCreatesWithTypedUnit() async {
        let (model, fake) = await loaded(
            Self.snapshot(
                stock: [Self.pantryStock], alreadyCounted: true,
                locationPlans: [Self.pantry: .add(entry: Self.pantryStock.id, unit: "each")]))
        model.chooseAdditionalUnits()
        model.locationID = Self.garage
        model.quantityText = "4"
        model.unit = "bag"
        #expect(model.plan == .create)
        await model.receive()
        #expect(
            fake.received == [
                .init(
                    expenseID: "EXP-1", productID: Self.snapshot().productID, locationID: Self.garage,
                    action: .create(amount: ReceivingAmount(value: 4, unit: "bag")))
            ])
    }

    @Test func uniqueItemAlreadyStockedMovesAndNeedsADifferentLocation() async {
        let move = ReceivingPlan.move(entry: Self.pantryStock.id, from: Self.pantry)
        let (model, fake) = await loaded(
            Self.snapshot(stock: [Self.pantryStock], alreadyCounted: true, suggestedPlan: move))
        model.chooseAdditionalUnits()
        #expect(model.plan == move)
        model.locationID = Self.pantry
        #expect(!model.canReceive)
        model.locationID = Self.garage
        #expect(model.canReceive)
        await model.receive()
        #expect(
            fake.received == [
                .init(
                    expenseID: "EXP-1", productID: Self.snapshot().productID, locationID: Self.garage,
                    action: .move(entry: Self.pantryStock.id))
            ])
    }

    @Test func freshProductDefaultsToOneUnitButStillNeedsLocation() async {
        let (model, _) = await loaded(Self.snapshot())
        #expect(model.decision == .additionalUnits)
        #expect(model.quantityText == "1")
        #expect(model.unit == "each")
        #expect(!model.canReceive)
        model.locationID = Self.garage
        #expect(model.canReceive)
    }

    @Test func serverRefusalIsShownVerbatimAndNothingIsMarkedReceived() async {
        let (model, service) = await loaded(Self.snapshot())
        service.failure = CubbyAPIError(
            status: 409, operationID: "inventory.receiveExpense",
            detail: .init(
                code: "CONSTRAINT_VIOLATION",
                message: "This Product is already stocked here; review and choose Add to count.",
                reason: nil, requestId: nil))
        model.locationID = Self.pantry
        await model.receive()
        #expect(!model.didReceive)
        #expect(
            model.refusal
                == "CONSTRAINT_VIOLATION: This Product is already stocked here; review and choose Add to count."
        )
        #expect(model.canReceive)
    }

    @Test func retryAfterALostReceiveResponseReusesTheAppliedAttempt() async {
        let (model, service) = await loaded(
            Self.snapshot(
                stock: [Self.pantryStock], alreadyCounted: true,
                locationPlans: [Self.pantry: .add(entry: Self.pantryStock.id, unit: "each")]))
        model.chooseAdditionalUnits()
        model.locationID = Self.pantry
        model.quantityText = "2"
        service.loseResponse = true
        await model.receive()
        #expect(!model.didReceive)
        model.quantityText = "3"
        #expect(!model.canReceive)
        model.quantityText = "2"
        service.loseResponse = false
        await model.receive()
        #expect(model.didReceive)
        #expect(!model.canReceive)
        await model.receive()
        #expect(service.received.count == 1)
        #expect(service.attemptKeys.count == 2)
        #expect(Set(service.attemptKeys).count == 1)
    }

    @Test func loadFailureSurfacesTheRawError() async {
        let model = ReceivingModel(
            expenseID: "EXP-1", productID: ProductCode("PRD-4K7M"), service: LoadFailing())
        await model.load()
        #expect(
            model.phase
                == .failed(
                    "CONSTRAINT_VIOLATION: This Product is already stocked here; review and choose Add to count."
                ))
    }
}

import CubbyAPI
import CubbyAPISupport
import CubbyKitCore
import Foundation
import Observation

/// One live stock row for the Product being received.
public struct ReceivingStock: Sendable, Hashable, Identifiable {
    public let id: InventoryEntryCode
    public let locationID: LocationCode
    public let locationName: String
    public let value: Double
    public let unit: String
}

/// What "receive" will do at a chosen location. The server picks it (`inventory.receivingContext`);
/// the client only looks it up.
public enum ReceivingPlan: Sendable, Hashable {
    /// A one-of-a-kind item relocates; `from` is the shelf it already occupies.
    case move(entry: InventoryEntryCode, from: LocationCode)
    case add(entry: InventoryEntryCode, unit: String)
    case create
}

/// The server's receiving context: stock and the defaults every client renders as-is.
public struct ReceivingSnapshot: Sendable, Hashable {
    public let productID: ProductCode
    public let productName: String
    public let stock: [ReceivingStock]
    public let alreadyCounted: Bool
    /// `nil` when the Product is already counted, so units are never added without typing.
    public let defaultQuantity: Double?
    public let defaultUnit: String
    /// The plan at a location that holds none of this Product's stock.
    public let suggestedPlan: ReceivingPlan
    /// The plan at each location that does hold stock; overrides `suggestedPlan` there.
    public let locationPlans: [LocationCode: ReceivingPlan]
}

public struct ReceivingLocation: Sendable, Hashable, Identifiable {
    public let id: LocationCode
    public let name: String
    public let path: String?
}

public struct ReceivingAmount: Sendable, Hashable {
    public let value: Double
    public let unit: String
}

/// The three reviewed outcomes of `inventory.receiveExpense`.
public enum ReceivingAction: Sendable, Hashable {
    case move(entry: InventoryEntryCode)
    case add(entry: InventoryEntryCode, amount: ReceivingAmount)
    case create(amount: ReceivingAmount)
}

/// What receiving needs from the server. `CubbyClient` conforms; tests stub it.
public protocol ReceivingService: Sendable {
    func receivingSnapshot(productID: ProductCode) async throws -> ReceivingSnapshot
    func receivingLocations() async throws -> [ReceivingLocation]
    func receive(
        expenseID: String, productID: ProductCode, locationID: LocationCode, action: ReceivingAction,
        idempotencyKey: String
    ) async throws
}

/// State behind the receive sheet. Receiving is always explicit (buying never stocks inventory):
/// a Product that is already counted opens on "Nothing new arrived", and units are written only
/// after "Additional units arrived", a typed positive quantity (or a move), and a location.
/// The server rechecks the choice against current stock; its refusal text is shown verbatim.
@MainActor
@Observable
public final class ReceivingModel: Identifiable {
    public let id = UUID()

    public enum Phase: Sendable, Hashable {
        case loading, loaded, failed(String)
    }

    public enum Decision: Sendable, Hashable {
        case nothingNew, additionalUnits
    }

    public typealias Plan = ReceivingPlan

    public let expenseID: String
    public let productID: ProductCode
    public private(set) var phase: Phase = .loading
    public private(set) var snapshot: ReceivingSnapshot?
    public private(set) var locations: [ReceivingLocation] = []
    public private(set) var decision: Decision = .additionalUnits
    public private(set) var isReceiving = false
    public private(set) var didReceive = false
    public private(set) var refusal: String?
    public var locationID: LocationCode?
    public var quantityText = ""
    public var unit = ""

    private struct Attempt {
        let location: LocationCode
        let action: ReceivingAction
        let key = UUID().uuidString
    }

    private let service: any ReceivingService
    private var unconfirmed: Attempt?

    public init(expenseID: String, productID: ProductCode, service: any ReceivingService) {
        self.expenseID = expenseID
        self.productID = productID
        self.service = service
    }

    public func load() async {
        phase = .loading
        do {
            async let loadedSnapshot = service.receivingSnapshot(productID: productID)
            async let loadedLocations = service.receivingLocations()
            let (snapshot, locations) = try await (loadedSnapshot, loadedLocations)
            self.snapshot = snapshot
            self.locations = locations
            decision = snapshot.alreadyCounted ? .nothingNew : .additionalUnits
            quantityText = snapshot.defaultQuantity.map(Self.quantityString) ?? ""
            unit = snapshot.defaultUnit
            phase = .loaded
        } catch {
            phase = .failed(error.userMessage)
        }
    }

    private static func quantityString(_ value: Double) -> String {
        Int(exactly: value).map { String($0) } ?? String(value)
    }

    public var alreadyCounted: Bool { snapshot?.alreadyCounted ?? false }
    public var ownUnits: Double { snapshot?.stock.reduce(0) { $0 + $1.value } ?? 0 }

    public func chooseAdditionalUnits() { decision = .additionalUnits }

    public var quantity: Double? {
        guard let value = Double(quantityText.trimmingCharacters(in: .whitespaces)), value.isFinite, value > 0
        else { return nil }
        return value
    }

    public var plan: Plan {
        guard let snapshot else { return .create }
        return locationID.flatMap { snapshot.locationPlans[$0] } ?? snapshot.suggestedPlan
    }

    public var canReceive: Bool {
        guard phase == .loaded, decision == .additionalUnits, !isReceiving, !didReceive,
            let locationID, let action = proposedAction
        else {
            return false
        }
        guard let unconfirmed else { return true }
        return unconfirmed.location == locationID && unconfirmed.action == action
    }

    private var proposedAction: ReceivingAction? {
        switch plan {
        case .move(let entry, let from):
            return from == locationID ? nil : .move(entry: entry)
        case .add(let entry, let entryUnit):
            guard let quantity else { return nil }
            return .add(entry: entry, amount: ReceivingAmount(value: quantity, unit: entryUnit))
        case .create:
            guard let quantity else { return nil }
            let trimmed = unit.trimmingCharacters(in: .whitespaces)
            return .create(
                amount: ReceivingAmount(
                    value: quantity, unit: trimmed.isEmpty ? (snapshot?.defaultUnit ?? "") : trimmed))
        }
    }

    public func receive() async {
        guard canReceive, let locationID, let action = proposedAction else { return }
        let attempt = unconfirmed ?? Attempt(location: locationID, action: action)
        unconfirmed = attempt
        isReceiving = true
        refusal = nil
        defer { isReceiving = false }
        do {
            try await service.receive(
                expenseID: expenseID, productID: productID, locationID: attempt.location,
                action: attempt.action, idempotencyKey: attempt.key)
            didReceive = true
            unconfirmed = nil
        } catch let error as CubbyAPIError
            where error.detail != nil && (400..<500).contains(error.status)
            && ![408, 425, 429].contains(error.status)
            && error.reason != "RUN_OPERATION_OUTCOME_UNCERTAIN"
            && error.detail?.code != "RUN_OPERATION_OUTCOME_UNCERTAIN"
        {
            unconfirmed = nil
            refusal = error.userMessage
        } catch {
            refusal =
                "\(error.userMessage)\nRetry with the same location and amount, or check inventory before starting a new receipt."
        }
    }
}

extension CubbyClient: ReceivingService {
    public func receivingSnapshot(productID: ProductCode) async throws -> ReceivingSnapshot {
        async let context = inventoryReceivingContext(.init(productId: productID))
        async let product = row(EntityCatalog[.product], id: productID.rawValue)
        let (loaded, productRow) = try await (context, product)
        return ReceivingSnapshot(
            productID: productID,
            productName: productRow?.title ?? productID.rawValue,
            stock: try loaded.stock.map { entry in
                guard let amountValue = FieldEnvelope(entry.fields.amount)?.effectiveValue,
                    let locationValue = FieldEnvelope(entry.fields.locationId)?.effectiveValue
                else {
                    throw UnsupportedNativeResponse(
                        context: "Inventory stock amount or location is unavailable",
                        raw: ["amount": entry.fields.amount, "locationId": entry.fields.locationId])
                }
                let amount = try amountValue.decoded(Amount.self)
                let locationID = try locationValue.decoded(LocationCode.self)
                return ReceivingStock(
                    id: entry.id, locationID: locationID, locationName: entry.locationName,
                    value: amount.value, unit: amount.unit)
            },
            alreadyCounted: loaded.alreadyCounted, defaultQuantity: loaded.defaultQuantity,
            defaultUnit: loaded.defaultUnit, suggestedPlan: try ReceivingPlan(loaded.suggestedPlan),
            locationPlans: Dictionary(
                try loaded.locationPlans.map { ($0.locationId, try ReceivingPlan($0.plan)) },
                uniquingKeysWith: { first, _ in first }))
    }

    public func receivingLocations() async throws -> [ReceivingLocation] {
        try await ListPage.collectAll { page, size in
            try await locationOptions(page: page, pageSize: size)
        }.map {
            ReceivingLocation(id: $0.id, name: $0.name, path: $0.parentName)
        }
    }

    public func receive(
        expenseID: String, productID: ProductCode, locationID: LocationCode, action: ReceivingAction,
        idempotencyKey: String
    ) async throws {
        let wire: InventoryReceiveExpenseInputAction
        switch action {
        case .move(let entry):
            wire = .move(.init(entryId: entry))
        case .add(let entry, let amount):
            wire = .add(
                .init(entryId: entry, amount: .init(value: amount.value, unit: amount.unit)))
        case .create(let amount):
            wire = .create(.init(amount: .init(value: amount.value, unit: amount.unit)))
        }
        try await receiveExpense(
            .init(expenseId: expenseID, expectedProductId: productID, locationId: locationID, action: wire),
            idempotencyKey: idempotencyKey)
    }
}

extension ReceivingPlan {
    init(_ wire: InventoryReceivingPlan) throws {
        switch wire {
        case .move(let move): self = .move(entry: move.entryId, from: move.fromLocationId)
        case .add(let add): self = .add(entry: add.entryId, unit: add.unit)
        case .create: self = .create
        case .unrecognized(let raw):
            throw UnsupportedNativeResponse(context: "inventory receiving plan", raw: raw)
        }
    }
}

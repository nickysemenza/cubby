import CubbyAPI
import CubbyAPISupport
import CubbyKitCore
import Foundation

extension CubbyClient {
    public func runSnapshot(runID: RunShortcode) async throws -> RunSnapshot {
        let snapshot = try await runWorkSnapshot(.init(runId: runID))
        return try RunSnapshot(JSONValue(encoding: snapshot))
    }

    /// An atomic view of one bin. The opaque token guards both row membership and ownership facts
    /// that a row timestamp cannot cover.
    public func inventorySnapshot(at location: LocationCode) async throws -> RecountSnapshot {
        let output = try await native_inventory_locationSnapshot(
            body: .init(locationId: location, placement: .stock)
        )
        return try RecountSnapshot(rows: output.items.map(RecountRow.init), token: output.snapshotToken)
    }

    /// Commits one bin's recount. Throws a `CubbyAPIError` with `isStaleInventory` when the bin
    /// changed since it was read.
    public func reconcile(_ body: ReconcileSessionPayload) async throws -> [RecountRow] {
        return try await native_inventory_reconcileSession(body: body).items.map(
            RecountRow.init)
    }

    public func locationTree() async throws -> LocationTree {
        let roots = try await native_location_makeTree()
        return LocationTree(
            roots: try roots.map { try JSONValue(encoding: $0).decoded(LocationTreeNode.self) })
    }
}

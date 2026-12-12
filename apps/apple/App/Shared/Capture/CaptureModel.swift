import CubbyAppCore
import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// Camera's location and sweep state: the chosen location, the locations to pick from, and the
/// `ScanSession` that writes a sweep. Created per client, so a base URL change gets a fresh one.
@Observable
final class CaptureModel {
    private enum ReadError: LocalizedError {
        case locationTypeUnavailable(String)
        var errorDescription: String? {
            switch self {
            case .locationTypeUnavailable(let name):
                "Location type for \(name) is unavailable. Refresh before reviewing missing bins."
            }
        }
    }

    struct LocationOption: Identifiable, Hashable {
        let id: LocationCode
        let name: String
        let path: String?
        let imageURL: URL?
    }

    let session: ScanSession
    private(set) var locations: [LocationOption] = []
    private(set) var loadingLocations = false
    var manualEntry = ""
    var locationError: String?
    private(set) var missingBins: [LocationTreeNode]?
    private(set) var checkingMissing = false
    private(set) var seenBins: Set<LocationCode> = []
    private(set) var missingError: String?
    private var tree: LocationTree?

    private let client: CubbyClient

    init(client: CubbyClient) {
        self.client = client
        self.session = ScanSession(service: client, locationDefaults: .standard)
    }

    var location: LocationOption? {
        guard let code = session.location else { return nil }
        if let option = locations.first(where: { $0.id == code }) { return option }
        return LocationOption(
            id: code, name: tree?[code]?.name ?? code.rawValue,
            path: tree?.parent(of: code)?.name, imageURL: tree?[code]?.coverImageURL)
    }

    func select(_ location: LocationOption?) {
        session.location = location?.id
        seenBins.removeAll()
        missingBins = nil
    }

    /// Selects by shortcode (deep links, intents). Unknown ids leave the selection alone.
    func select(id: LocationCode) {
        if let option = locations.first(where: { $0.id == id }) { select(option) }
    }

    func loadLocations() async {
        guard !loadingLocations else { return }
        loadingLocations = true
        defer { loadingLocations = false }
        do {
            let page = try await client.locationOptions(page: 1, pageSize: 200)
            locations = page.items.map {
                LocationOption(id: $0.id, name: $0.name, path: $0.parentName, imageURL: $0.imageURL)
            }
            let loadedTree = try await client.locationTree()
            tree = loadedTree
            session.restoreLocation { loadedTree[$0] != nil }
            locationError = nil
        } catch {
            locationError = error.userMessage
            Diagnostics.report(error, context: "capture.locations")
        }
    }

    /// Manual entry and the camera both land here. A location label switches the sweep target
    /// instead of being scanned as stock, which is what the web sweep's bin path does too.
    func submit(_ raw: String) {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return }
        if let label = CubbyLabel(value), label.key == .location {
            let code = LocationCode(label.code)
            if let anchor = session.location, tree?.parent(of: code)?.id == anchor {
                seenBins.insert(code)
                missingBins = nil
                return
            }
            select(LocationOption(id: LocationCode(label.code), name: label.code, path: nil, imageURL: nil))
            return
        }
        session.submit(value)
    }

    func submitManualEntry() {
        submit(manualEntry)
        manualEntry = ""
    }

    /// Absence is reviewed only after the person closes the sweep explicitly.
    func checkMissing() async {
        guard let anchor = session.location else { return }
        checkingMissing = true
        defer { checkingMissing = false }
        do {
            let fresh = try await client.locationTree()
            tree = fresh
            let children = fresh[anchor]?.childNodes ?? []
            missingBins = try children.filter { child in
                guard !seenBins.contains(child.id) else { return false }
                let raw = try JSONValue(encoding: child.fields.type)
                guard let type = FieldEnvelope(raw)?.effectiveValue?.stringValue,
                    LocationType.allCases.contains(where: { $0.rawValue == type })
                else { throw ReadError.locationTypeUnavailable(child.name) }
                return ["box", "bag", "planter"].contains(type)
            }
            missingError = nil
        } catch {
            Diagnostics.report(error, context: "capture.checkMissing")
            missingError = error.userMessage
        }
    }

    func moveMissing(_ id: LocationCode, to parent: LocationCode) async {
        guard let anchor = session.location, parent != anchor, id != parent else { return }
        do {
            _ = try await client.bulkUpdate(
                EntityCatalog[.location], ids: [id.rawValue],
                data: ["parentId": .string(parent.rawValue)])
            missingBins?.removeAll { $0.id == id }
            tree = try await client.locationTree()
            missingError = nil
        } catch {
            Diagnostics.report(error, context: "capture.moveMissing")
            missingError = error.userMessage
        }
    }

    func sendMissingToUnknown(_ id: LocationCode) async {
        do {
            let unknown = try await client.ensureGlobalUnknownLocation()
            await moveMissing(id, to: unknown)
        } catch {
            Diagnostics.report(error, context: "capture.sendMissingToUnknown")
            missingError = error.userMessage
        }
    }
}

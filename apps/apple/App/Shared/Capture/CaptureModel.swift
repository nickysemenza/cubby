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
    private var selectionGeneration = 0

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
        setLocation(location?.id)
    }

    private func setLocation(_ id: LocationCode?) {
        guard id != session.location else { return }
        session.location = id
        resetMissingReview()
    }

    private func resetMissingReview() {
        selectionGeneration += 1
        seenBins.removeAll()
        missingBins = nil
        missingError = nil
        checkingMissing = false
    }

    /// Selects by shortcode (deep links, intents). Unknown ids leave the selection alone.
    @discardableResult
    func select(id: LocationCode) -> Bool {
        guard tree?[id] != nil || locations.contains(where: { $0.id == id }) else { return false }
        setLocation(id)
        return true
    }

    func loadLocations() async {
        guard !loadingLocations else { return }
        loadingLocations = true
        defer { loadingLocations = false }
        do {
            let loadedTree = try await client.locationTree()
            try Task.checkCancellation()
            tree = loadedTree
            let previous = session.location
            session.restoreLocation { loadedTree[$0] != nil }
            if session.location != previous { resetMissingReview() }

            let options = try await ListPage<LocationChoice>.collectAll { [client] page, size in
                try await client.locationOptions(page: page, pageSize: size)
            }
            try Task.checkCancellation()
            locations = options.map {
                LocationOption(id: $0.id, name: $0.name, path: $0.parentName, imageURL: $0.imageURL)
            }
            locationError = nil
        } catch {
            guard !error.isCancellation else { return }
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
            if select(id: code) {
                locationError = nil
            } else {
                locationError =
                    "Couldn’t select location \(code.rawValue). Refresh locations and try again."
            }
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
        guard let anchor = session.location, !checkingMissing else { return }
        let generation = selectionGeneration
        missingBins = nil
        missingError = nil
        checkingMissing = true
        defer {
            if selectionGeneration == generation { checkingMissing = false }
        }
        do {
            let fresh = try await client.locationTree()
            guard !Task.isCancelled, selectionGeneration == generation else { return }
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
            guard !error.isCancellation, selectionGeneration == generation else { return }
            Diagnostics.report(error, context: "capture.checkMissing")
            missingError = error.userMessage
        }
    }

    func moveMissing(_ id: LocationCode, to parent: LocationCode) async {
        guard let anchor = session.location, parent != anchor, id != parent,
            missingBins?.contains(where: { $0.id == id }) == true
        else { return }
        let generation = selectionGeneration
        do {
            _ = try await client.bulkUpdate(
                EntityCatalog[.location], ids: [id.rawValue],
                data: ["parentId": .string(parent.rawValue)])
            guard generation == selectionGeneration else { return }
            missingBins?.removeAll { $0.id == id }
            let fresh = try await client.locationTree()
            guard generation == selectionGeneration else { return }
            tree = fresh
            missingError = nil
        } catch {
            Diagnostics.report(error, context: "capture.moveMissing")
            if generation == selectionGeneration { missingError = error.userMessage }
        }
    }

    func sendMissingToUnknown(_ id: LocationCode) async {
        guard missingBins?.contains(where: { $0.id == id }) == true else { return }
        let generation = selectionGeneration
        do {
            let unknown = try await client.ensureGlobalUnknownLocation()
            guard generation == selectionGeneration else { return }
            await moveMissing(id, to: unknown)
        } catch {
            Diagnostics.report(error, context: "capture.sendMissingToUnknown")
            if generation == selectionGeneration { missingError = error.userMessage }
        }
    }
}

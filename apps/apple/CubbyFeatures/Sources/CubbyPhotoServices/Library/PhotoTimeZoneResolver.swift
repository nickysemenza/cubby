import CoreLocation
import CubbyKit
import Foundation
import MapKit

/// Capture zones shared by the shelf and Assign. Only successful lookups are persisted.
actor PhotoTimeZoneResolver {
    static let shared = PhotoTimeZoneResolver(defaults: .standard)
    private static let cacheKey = "photoCaptureTimeZones.v1"
    // Nearby shots can share a lookup, while photos in another city usually get a new one.
    private static let cellScale = 5.0
    // A camera shot may borrow a location from another device used on the same outing.
    private static let borrowingWindow: TimeInterval = 12 * 60 * 60

    nonisolated struct Capture: Sendable {
        let id: String
        let date: Date?
        let coordinate: LibraryAssetMetadata.Location?

        init(id: String, date: Date?, location: CLLocation?) {
            self.id = id
            self.date = date
            self.coordinate = location.flatMap {
                guard CLLocationCoordinate2DIsValid($0.coordinate) else { return nil }
                return .init(latitude: $0.coordinate.latitude, longitude: $0.coordinate.longitude)
            }
        }
    }

    private let defaults: UserDefaults?
    private let lookup: @Sendable (LibraryAssetMetadata.Location) async -> TimeZone?
    private var cache: [String: String]
    private var inFlight: [String: Task<TimeZone?, Never>] = [:]
    // Each lane waits for its previous request, bounding MapKit traffic across all callers.
    private var lanes: [Task<TimeZone?, Never>?] = [nil, nil, nil]
    private var nextLane = 0

    init(
        defaults: UserDefaults? = nil,
        lookup: @escaping @Sendable (LibraryAssetMetadata.Location) async -> TimeZone? = geocode
    ) {
        self.defaults = defaults
        self.lookup = lookup
        cache = defaults?.dictionary(forKey: Self.cacheKey) as? [String: String] ?? [:]
    }

    nonisolated static func cell(_ coordinate: LibraryAssetMetadata.Location) -> String {
        let lat = Int(floor(coordinate.latitude * cellScale))
        let lng = Int(floor(coordinate.longitude * cellScale))
        return "\(lat),\(lng)"
    }

    func cachedZones() -> [String: TimeZone] {
        cache.compactMapValues(TimeZone.init(identifier:))
    }

    func zone(at coordinate: LibraryAssetMetadata.Location) async -> TimeZone? {
        guard !Task.isCancelled else { return nil }
        let cell = Self.cell(coordinate)
        if let id = cache[cell], let zone = TimeZone(identifier: id) { return zone }
        if let pending = inFlight[cell] { return await pending.value }

        let previous = lanes[nextLane]
        let lookUp = lookup
        let pending = Task {
            _ = await previous?.value
            return await lookUp(coordinate)
        }
        lanes[nextLane] = pending
        nextLane = (nextLane + 1) % lanes.count
        inFlight[cell] = pending
        let zone = await pending.value
        if let zone {
            cache[cell] = zone.identifier
            defaults?.set(cache, forKey: Self.cacheKey)
        }
        inFlight[cell] = nil
        return zone
    }

    /// Assign waits for every cell it needs and uses the household zone when a lookup fails.
    func resolve(_ captures: [Capture]) async -> [String: TimeZone] {
        var coordinates: [String: LibraryAssetMetadata.Location] = [:]
        for coordinate in captures.compactMap(\.coordinate) {
            let cell = Self.cell(coordinate)
            if coordinates[cell] == nil { coordinates[cell] = coordinate }
        }
        let zones = await withTaskGroup(of: (String, TimeZone?).self) { group in
            for (cell, coordinate) in coordinates {
                group.addTask { (cell, await self.zone(at: coordinate)) }
            }
            var zones: [String: TimeZone] = [:]
            for await (cell, zone) in group { zones[cell] = zone }
            return zones
        }
        let borrowed = Self.zoneCoordinates(for: captures)
        return captures.reduce(into: [:]) { result, capture in
            result[capture.id] =
                Self.captureZone(
                    for: capture, cell: borrowed[capture.id].map(Self.cell), zones: zones)
                ?? HouseholdDay.timeZone
        }
    }

    /// A missing zone means a located photo still needs a lookup.
    nonisolated static func captureZone(
        for capture: Capture, cell: String?, zones: [String: TimeZone]
    ) -> TimeZone? {
        cell.flatMap { zones[$0] } ?? (capture.coordinate == nil ? HouseholdDay.timeZone : nil)
    }

    /// The photo's own coordinate or the closest located photo within the borrowing window.
    nonisolated static func zoneCoordinates(
        for captures: [Capture]
    ) -> [String: LibraryAssetMetadata.Location] {
        let ordered = captures.sorted { ($0.date ?? .distantPast, $0.id) < ($1.date ?? .distantPast, $1.id) }
        let located = ordered.compactMap { capture -> (Date, LibraryAssetMetadata.Location)? in
            guard let date = capture.date, let coordinate = capture.coordinate else { return nil }
            return (date, coordinate)
        }
        var next = 0
        return ordered.reduce(into: [:]) { coordinates, capture in
            if let coordinate = capture.coordinate {
                coordinates[capture.id] = coordinate
                return
            }
            guard let date = capture.date else { return }
            while next < located.count, located[next].0 < date { next += 1 }
            let neighbors = [next - 1, next].filter { located.indices.contains($0) }
            guard
                let index = neighbors.min(by: {
                    abs(located[$0].0.timeIntervalSince(date)) < abs(located[$1].0.timeIntervalSince(date))
                }), abs(located[index].0.timeIntervalSince(date)) <= borrowingWindow
            else { return }
            coordinates[capture.id] = located[index].1
        }
    }

    @concurrent
    private static func geocode(_ coordinate: LibraryAssetMetadata.Location) async -> TimeZone? {
        let location = CLLocation(latitude: coordinate.latitude, longitude: coordinate.longitude)
        guard let request = MKReverseGeocodingRequest(location: location) else { return nil }
        return try? await request.mapItems.first?.timeZone
    }
}

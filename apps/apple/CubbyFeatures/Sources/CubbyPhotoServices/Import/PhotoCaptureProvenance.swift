import CoreLocation
import CubbyAppServices
import Foundation
import MapKit
import Observation

/// City and time zone reported independently by reverse geocoding. The capture-date caption
/// falls back to the device's zone when the placemark has no time zone.
package struct PhotoProvenanceLocality: Sendable, Equatable {
    package let city: String?
    package let timeZone: TimeZone?
}

/// Reverse-geocodes a photo's `CLLocation` for the capture-date provenance caption: "Set from the
/// photo · taken 10:33 AM in San Francisco". Each photo ID can have one lookup in flight.
/// Completed lookups, failures and missing locations are cached.
@MainActor
@Observable
package final class PhotoCaptureProvenance {
    private var cache: [String: PhotoProvenanceLocality] = [:]
    private var inFlight: Set<String> = []

    package init() {}

    /// The cached result for `id`, or nil while a lookup hasn't run (or finished) yet.
    package func result(for id: String) -> PhotoProvenanceLocality? {
        cache[id]
    }

    /// Resolves and caches the location for the photo. Returns immediately if this ID already
    /// has a result or a lookup in flight. Use `result(for:)` to observe the result.
    package func resolve(id: String, location: CLLocation?) async {
        guard cache[id] == nil, !inFlight.contains(id) else { return }
        guard let location else {
            cache[id] = PhotoProvenanceLocality(city: nil, timeZone: nil)
            return
        }
        inFlight.insert(id)
        defer { inFlight.remove(id) }
        do {
            guard let request = MKReverseGeocodingRequest(location: location) else {
                cache[id] = PhotoProvenanceLocality(city: nil, timeZone: nil)
                return
            }
            let mapItem = try await request.mapItems.first
            cache[id] = PhotoProvenanceLocality(
                city: mapItem?.addressRepresentations?.cityName,
                timeZone: mapItem?.timeZone)
        } catch is CancellationError {
            // A SwiftUI `.task(id:)` cancellation is not a failed lookup; leave it retryable.
            return
        } catch {
            Diagnostics.report(error, context: "photos.provenance.reverseGeocode")
            cache[id] = PhotoProvenanceLocality(city: nil, timeZone: nil)
        }
    }

    /// "Set from the photo · taken 10:33 AM[ in San Francisco]" — pure so a test can cover both
    /// forms without touching `CLGeocoder`, and `nonisolated` since it needs no `@MainActor`
    /// state. `timeZone` is the photo's own (from its placemark) when known, else the device's;
    /// the " in …" clause drops entirely without a city.
    package nonisolated static func caption(capturedAt: Date, timeZone: TimeZone?, city: String?) -> String {
        let formatter = DateFormatter()  // display-format-ok: photo's own zone
        formatter.dateStyle = .none
        formatter.timeStyle = .short
        formatter.timeZone = timeZone ?? .current
        let time = formatter.string(from: capturedAt)
        guard let city, !city.isEmpty else { return "Set from the photo · taken \(time)" }
        return "Set from the photo · taken \(time) in \(city)"
    }
}

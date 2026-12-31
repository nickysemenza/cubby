import CoreLocation
import CubbyKit
import Foundation
import MapKit

/// Maps is only a source of nearby places. The same matching rules apply to fixture results.
protocol PhotoMealPlaceSearching: Sendable {
    func search(_ term: String, near point: LibraryAssetMetadata.Location) async throws
        -> [PhotoMealRestaurantMatcher.Venue]
}

nonisolated package struct PhotoMealRestaurantMatcher: Sendable {
    typealias Point = LibraryAssetMetadata.Location
    typealias Context = MealPhotoShelfContextOutput
    package struct Charge: Hashable, Sendable {
        package let sourceTransactionRecordId: String
        package let statementDate: PlainDate
        package let amount: Double
        package let displayMerchant: String
        let searchTerms: [String]
        package var accountLabel: String?
        let ambiguousGroupKey: String?
        var matchedPlace: MealPhotoShelfContextOutputChargesItemMatchedPlace?

        static func fromContext(_ charge: MealPhotoShelfContextOutputChargesItem) -> Self {
            .init(
                sourceTransactionRecordId: charge.sourceTransactionRecordId,
                statementDate: charge.statementDate,
                amount: charge.amount, displayMerchant: charge.displayMerchant,
                searchTerms: charge.searchTerms,
                accountLabel: charge.accountLabel, ambiguousGroupKey: charge.ambiguousGroupKey,
                matchedPlace: charge.matchedPlace)
        }
    }

    struct SavedPlace: Sendable {
        let id: String
        let name: String
        let point: Point
    }

    package struct Venue: Hashable, Sendable {
        package let name: String
        let point: Point
        package var address: String? = nil
        var city: String? = nil

        var createBody: JSONValue {
            var body: [String: JSONValue] = [
                "name": .string(name), "latitude": .number(point.latitude),
                "longitude": .number(point.longitude),
            ]
            if let address { body["address"] = .string(address) }
            if let city { body["city"] = .string(city) }
            return .object(body)
        }

        var linkPlace: MealLinkRestaurantInputPlace {
            .poi(
                .init(
                    name: name, latitude: point.latitude, longitude: point.longitude,
                    address: address.map { .value($0) } ?? .absent,
                    city: city.map { .value($0) } ?? .absent))
        }
    }

    struct Pair: Equatable, Sendable {
        let venue: Venue
        let charge: Charge
        let placeID: String?
    }

    package struct Suggestion: Equatable, Sendable {
        var pairs: [Pair] = []
        package var recipes: [String] = []
        package var isHome = false

        package var venues: [Venue] { Self.unique(pairs.map(\.venue)) }
        package var charges: [Charge] { Self.unique(pairs.map(\.charge)) }
        package var automaticVenue: Venue? { canAutoPick ? venues.first : nil }
        package var automaticCharge: Charge? { canAutoPick ? charges.first : nil }
        package var requiresChoice: Bool { !pairs.isEmpty && !canAutoPick }

        private var canAutoPick: Bool {
            venues.count == 1 && charges.count == 1 && charges.first?.ambiguousGroupKey == nil
        }

        package func agrees(_ venue: Venue, with charge: Charge) -> Bool {
            pairs.contains { $0.venue == venue && $0.charge == charge }
        }

        func placeID(for venue: Venue, charge: Charge?) -> String? {
            let ids = Set(
                pairs.filter { $0.venue == venue && (charge == nil || $0.charge == charge) }
                    .compactMap(\.placeID))
            return ids.count == 1 ? ids.first : nil
        }

        static func unique<T: Hashable>(_ values: [T]) -> [T] {
            var seen: Set<T> = []
            return values.filter { seen.insert($0).inserted }
        }
    }

    let search: any PhotoMealPlaceSearching

    func suggest(
        day: String, slot: String?, points: [Point], context: Context, forNewMeal: Bool,
        savedPlaceID: String? = nil, savedPlace: SavedPlace? = nil,
        savedChargeID: String? = nil, savedCharge: Charge? = nil
    ) async -> Suggestion {
        guard let origin = points.first, points.allSatisfy(Self.isUsable) else { return .init() }
        let available = context.charges.map(Charge.fromContext)
        let candidates =
            if let savedCharge,
                !available.contains(where: {
                    $0.sourceTransactionRecordId == savedCharge.sourceTransactionRecordId
                })
            { available + [savedCharge] } else { available }
        let charges = candidates.filter {
            Self.includesCharge(on: $0.statementDate, for: day)
                && (savedChargeID == nil || savedChargeID == $0.sourceTransactionRecordId)
        }
        let terms = Suggestion.unique(charges.flatMap(\.searchTerms)).filter { !Self.normalized($0).isEmpty }
        var found: [String: [Venue]] = [:]
        // Bound parallel MapKit work and stop starting searches when the visible window changes.
        for start in stride(from: 0, to: terms.count, by: 3) {
            guard !Task.isCancelled else { return .init() }
            let batch = terms[start..<min(start + 3, terms.count)]
            await withTaskGroup(of: (String, [Venue]).self) { group in
                for term in batch {
                    group.addTask {
                        (term, (try? await search.search(term, near: origin)) ?? [])
                    }
                }
                for await (term, venues) in group { found[term] = venues }
            }
        }
        let radius = SharedConstants.mealRestaurantMatchRadiusMeters
        var pairs: [Pair] = []
        for charge in charges {
            for term in charge.searchTerms {
                for venue in found[term] ?? [] where Self.agrees(venue, with: term) {
                    guard Self.supports(venue, points: points) else { continue }
                    let savedMatch = savedPlace.flatMap { place in
                        Self.agrees(venue, with: place.name)
                            && Self.distance(venue.point, place.point) <= radius
                            ? place.id : nil
                    }
                    let placeID = savedMatch ?? Self.knownPlace(for: venue, charge: charge)
                    if let savedPlaceID, placeID != savedPlaceID { continue }
                    let pair = Pair(venue: venue, charge: charge, placeID: placeID)
                    if !pairs.contains(pair) { pairs.append(pair) }
                }
            }
        }
        guard pairs.isEmpty else { return .init(pairs: pairs) }
        guard forNewMeal, let home = context.home else { return .init() }
        let homePoint = Point(latitude: home.lat, longitude: home.lng)
        let homeRadius =
            home.radiusMeters > 0 ? home.radiusMeters : SharedConstants.mealHomeFallbackRadiusMeters
        guard points.allSatisfy({ Self.distance($0, homePoint) <= homeRadius }) else { return .init() }
        let recipes = context.recentRecipes.sorted {
            let left = slot != nil && $0.mealType?.rawValue == slot
            let right = slot != nil && $1.mealType?.rawValue == slot
            if left != right { return left }
            return $0.date.rawValue > $1.date.rawValue
        }
        return .init(recipes: Array(Suggestion.unique(recipes.map(\.name)).prefix(4)), isHome: true)
    }

    static func includesCharge(on statementDate: PlainDate, for day: String) -> Bool {
        // Both sides are calendar days. Advancing in UTC avoids DST and never shifts the
        // sitting's local day to the household time zone before comparison.
        let calendar = PhotoMealPlanner.calendar(in: .gmt)
        guard let date = PlainDate(rawValue: day).date(in: .gmt),
            let next = calendar.date(byAdding: .day, value: 1, to: date)
        else { return false }
        return statementDate.rawValue == day || statementDate == PlainDate(next, in: .gmt)
    }

    private static func knownPlace(for venue: Venue, charge: Charge) -> String? {
        guard let place = charge.matchedPlace,
            let lat = place.latitude, let lng = place.longitude,
            agrees(venue, with: place.name),
            distance(venue.point, .init(latitude: lat, longitude: lng))
                <= SharedConstants.mealRestaurantMatchRadiusMeters
        else { return nil }
        return place.placeId
    }

    private static func agrees(_ venue: Venue, with term: String) -> Bool {
        let name = normalized(venue.name)
        let query = normalized(term)
        guard !name.isEmpty && !query.isEmpty else { return false }
        if name == query { return true }
        let city = venue.city.map(normalized) ?? ""
        guard !city.isEmpty else { return false }
        return name == "\(query) \(city)" || query == "\(name) \(city)"
    }

    private static func normalized(_ value: String) -> String {
        value.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
            .replacingOccurrences(
                of: #"\s*(?:#|\b(?:branch|store|location)\s*#?)\s*\d+\s*$"#,
                with: "", options: .regularExpression
            )
            .replacingOccurrences(of: #"['’]"#, with: "", options: .regularExpression)
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    static func supports(_ venue: Venue, points: [Point]) -> Bool {
        !points.isEmpty
            && points.allSatisfy {
                isUsable($0) && distance($0, venue.point) <= SharedConstants.mealRestaurantMatchRadiusMeters
            }
    }

    private static func isUsable(_ point: Point) -> Bool {
        let accuracy = point.horizontalAccuracy ?? 0
        return CLLocationCoordinate2DIsValid(.init(latitude: point.latitude, longitude: point.longitude))
            && accuracy >= 0 && accuracy <= SharedConstants.mealRestaurantMaxGpsAccuracyMeters
    }

    private static func distance(_ lhs: Point, _ rhs: Point) -> Double {
        CLLocation(latitude: lhs.latitude, longitude: lhs.longitude)
            .distance(from: CLLocation(latitude: rhs.latitude, longitude: rhs.longitude))
    }
}

actor PhotoMealMapsSearch: PhotoMealPlaceSearching {
    typealias Venue = PhotoMealRestaurantMatcher.Venue
    typealias Point = PhotoMealRestaurantMatcher.Point

    private struct Key: Hashable {
        let term: String
        let area: String
    }

    private var cache: [Key: [Venue]] = [:]
    private var pending: [Key: Task<[Venue], any Error>] = [:]
    private var lanes: [Task<[Venue], any Error>?] = [nil, nil, nil]
    private var nextLane = 0

    func search(_ term: String, near point: Point) async throws -> [Venue] {
        // The request covers the cell and its match radius, including photos on an edge.
        let scale = 1_000.0
        let lat = Int(floor(point.latitude * scale))
        let lng = Int(floor(point.longitude * scale))
        try Task.checkCancellation()
        let key = Key(term: term.lowercased(), area: "\(lat),\(lng)")
        if let venues = cache[key] { return venues }
        if let work = pending[key] { return try await work.value }
        let previous = lanes[nextLane]
        let work = Task {
            _ = await previous?.result
            return try await Self.localSearch(term, near: point)
        }
        lanes[nextLane] = work
        nextLane = (nextLane + 1) % lanes.count
        pending[key] = work
        defer { pending[key] = nil }
        let venues = try await work.value
        if cache.count >= 256 { cache.removeAll(keepingCapacity: true) }
        cache[key] = venues
        return venues
    }

    @MainActor
    private static func localSearch(_ term: String, near point: Point) async throws -> [Venue] {
        let radius = SharedConstants.mealRestaurantMatchRadiusMeters
        let request = MKLocalSearch.Request()
        request.naturalLanguageQuery = term
        request.resultTypes = .pointOfInterest
        request.pointOfInterestFilter = .init(including: [
            .restaurant, .cafe, .bakery, .brewery, .winery, .foodMarket,
        ])
        request.region = .init(
            center: .init(latitude: point.latitude, longitude: point.longitude),
            latitudinalMeters: radius * 6, longitudinalMeters: radius * 6)
        let response: MKLocalSearch.Response
        do {
            response = try await MKLocalSearch(request: request).start()
        } catch let error as MKError where error.code == .placemarkNotFound {
            return []
        }
        try Task.checkCancellation()
        return response.mapItems.compactMap { place in
            guard let name = place.name else { return nil }
            let coordinate = place.location.coordinate
            return Venue(
                name: name, point: .init(latitude: coordinate.latitude, longitude: coordinate.longitude),
                address: place.address?.shortAddress, city: place.addressRepresentations?.cityName)
        }
    }
}

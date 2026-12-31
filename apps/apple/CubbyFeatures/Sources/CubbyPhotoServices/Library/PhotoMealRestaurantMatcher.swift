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
        /// A grocery or food market, which fits a meal less often than a restaurant does.
        var isMarket = false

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
        /// What the meal is already called.
        var mealName: String?

        package var venues: [Venue] { Self.unique(pairs.map(\.venue)) }
        package var charges: [Charge] { Self.unique(pairs.map(\.charge)) }
        package var automaticVenue: Venue? { best?.venue }
        package var automaticCharge: Charge? { best?.charge }
        package var requiresChoice: Bool { !pairs.isEmpty && best == nil }

        /// The one pair to pick without asking. The meal's own name decides first, then a
        /// restaurant beats a market visited around the same time. Every pair stays selectable.
        private var best: Pair? {
            let named = mealName.map { name in
                pairs.filter { PhotoMealRestaurantMatcher.isNamed(name, after: $0.venue.name) }
            }
            let restaurants = pairs.filter { !$0.venue.isMarket }
            let likely = [named ?? [], restaurants].first { !$0.isEmpty } ?? pairs
            guard Self.unique(likely.map(\.venue)).count == 1,
                Self.unique(likely.map(\.charge)).count == 1,
                let pair = likely.first, pair.charge.ambiguousGroupKey == nil
            else { return nil }
            return pair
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
        mealName: String? = nil,
        savedPlaceID: String? = nil, savedPlace: SavedPlace? = nil,
        savedChargeID: String? = nil, savedCharge: Charge? = nil
    ) async throws -> Suggestion {
        guard let origin = points.first, points.allSatisfy(Self.isUsable) else { return .init() }
        var available = context.charges.map(Charge.fromContext)
        if let savedCharge,
            !available.contains(where: {
                $0.sourceTransactionRecordId == savedCharge.sourceTransactionRecordId
            })
        {
            available.append(savedCharge)
        }
        let charges = available.filter {
            Self.includesCharge(on: $0.statementDate, for: day)
                && (savedChargeID == nil || savedChargeID == $0.sourceTransactionRecordId)
        }
        let atHome =
            context.home.map { home in
                let point = Point(latitude: home.lat, longitude: home.lng)
                let radius =
                    home.radiusMeters > 0 ? home.radiusMeters : SharedConstants.mealHomeFallbackRadiusMeters
                return points.allSatisfy { Self.distance($0, point) <= radius }
            } ?? false
        var pairs: [Pair] = []
        var needMaps: [Charge] = []
        for charge in charges {
            if let place = charge.matchedPlace, let lat = place.latitude, let lng = place.longitude {
                let venue = Venue(name: place.name, point: .init(latitude: lat, longitude: lng))
                if Self.supports(venue, points: points) {
                    if (savedPlaceID == nil || savedPlaceID == place.placeId),
                        charge.searchTerms.contains(where: { Self.agrees(venue.name, $0) })
                    {
                        pairs.append(.init(venue: venue, charge: charge, placeID: place.placeId))
                    }
                    continue
                }
            }
            if !atHome { needMaps.append(charge) }
        }
        let terms = Suggestion.unique(needMaps.flatMap(\.searchTerms)).filter { !Self.normalized($0).isEmpty }
        var found: [String: [Venue]] = [:]
        for start in stride(from: 0, to: terms.count, by: 3) {
            try Task.checkCancellation()
            let batch = terms[start..<min(start + 3, terms.count)]
            try await withThrowingTaskGroup(of: (String, [Venue]).self) { group in
                for term in batch {
                    group.addTask { (term, try await search.search(term, near: origin)) }
                }
                for try await (term, venues) in group { found[term] = venues }
            }
        }
        let radius = SharedConstants.mealRestaurantMatchRadiusMeters
        for charge in needMaps {
            for term in charge.searchTerms {
                for venue in found[term] ?? [] where Self.agrees(venue.name, term) {
                    guard Self.supports(venue, points: points) else { continue }
                    let placeID = savedPlace.flatMap { place in
                        Self.agrees(venue.name, place.name)
                            && Self.distance(venue.point, place.point) <= radius
                            ? place.id : nil
                    }
                    if savedPlaceID != nil && savedPlaceID != placeID { continue }
                    let pair = Pair(venue: venue, charge: charge, placeID: placeID)
                    if !pairs.contains(pair) { pairs.append(pair) }
                }
            }
        }
        guard pairs.isEmpty else { return .init(pairs: pairs, mealName: mealName) }
        guard forNewMeal, atHome else { return .init() }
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
            let last = calendar.date(
                byAdding: .day, value: SharedConstants.mealChargeMaxDaysAfter, to: date)
        else { return false }
        return (day...PlainDate(last, in: .gmt).rawValue).contains(statementDate.rawValue)
    }

    private static let genericWords: Set<Substring> = [
        "the", "a", "and", "of", "restaurant", "cafe", "coffee", "bar", "grill", "kitchen", "bakery",
        "market", "co", "company", "inc", "llc", "group", "family", "house", "food", "foods", "pizza",
        "burger", "burgers", "diner", "brewing", "sf",
    ]

    static func agrees(_ venueName: String, _ term: String) -> Bool {
        let name = normalized(venueName)
        let query = normalized(term)
        guard !name.isEmpty, !query.isEmpty else { return false }
        let left = name.split(separator: " ").filter { !genericWords.contains($0) }
        let right = query.split(separator: " ").filter { !genericWords.contains($0) }
        guard !left.isEmpty, !right.isEmpty else { return name == query }
        return zip(left.prefix(2), right.prefix(2)).allSatisfy { lhs, rhs in
            lhs == rhs || (lhs.count >= 4 && rhs.count >= 4 && (lhs.hasPrefix(rhs) || rhs.hasPrefix(lhs)))
        }
    }

    /// Whether a meal called "Juniper" or "Dinner at Juniper" is named after `venueName`.
    static func isNamed(_ mealName: String, after venueName: String) -> Bool {
        let venue = normalized(venueName).split(separator: " ").drop { $0 == "the" }
        let name = normalized(mealName).split(separator: " ")
        let place = name.lastIndex(of: "at").map { name[($0 + 1)...] } ?? name[...]
        let words = place.drop { $0 == "the" }
        // `agrees` ignores words like "pizza" and "market", so the first word has to match too:
        // "Pizza night" isn't named after a night market.
        guard let first = words.first, first == venue.first, !mealWords.contains(first) else {
            return false
        }
        return agrees(venueName, words.joined(separator: " "))
    }

    private static let mealWords: Set<Substring> = [
        "breakfast", "brunch", "lunch", "dinner", "snack", "dessert", "meal",
    ]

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

    private let lookup: @Sendable (String, Point) async throws -> [Venue]
    private var cache: [Key: [Venue]] = [:]

    init(lookup: @escaping @Sendable (String, Point) async throws -> [Venue] = localSearch) {
        self.lookup = lookup
    }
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
            return try await lookup(term, point)
        }
        lanes[nextLane] = work
        nextLane = (nextLane + 1) % lanes.count
        pending[key] = work
        defer { pending[key] = nil }
        let venues = try await work.value
        if cache.count >= 4_096 { cache.removeAll(keepingCapacity: true) }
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
            .restaurant, .cafe, .bakery, .brewery, .winery, .foodMarket, .nightlife,
        ])
        request.region = .init(
            center: .init(latitude: point.latitude, longitude: point.longitude),
            latitudinalMeters: radius * 6, longitudinalMeters: radius * 6)
        for delay in [Duration.seconds(1), .seconds(2)] {
            do {
                return try await mapVenues(for: request)
            } catch let error as MKError where error.code == .loadingThrottled {
                try await Task.sleep(for: delay)
            }
        }
        return try await mapVenues(for: request)
    }

    @MainActor
    private static func mapVenues(for request: MKLocalSearch.Request) async throws -> [Venue] {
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
                address: place.address?.shortAddress, city: place.addressRepresentations?.cityName,
                isMarket: place.pointOfInterestCategory == .foodMarket)
        }
    }
}

import CoreLocation
import CubbyKit
import Foundation

/// Places food photos on recorded or new meals by local capture time and place.
nonisolated package enum PhotoMealPlanner {
    typealias Coordinate = LibraryAssetMetadata.Location

    package struct Photo: Sendable {
        package let id: String
        package let capturedAt: Date?
        let timeZone: TimeZone
        let coordinate: Coordinate?
        let foodConfidence: Double

        var calendar: Calendar { PhotoMealPlanner.calendar(in: timeZone) }
        /// Sure enough to be food to start a new meal, rather than only join a recorded one.
        package let canStartMeal: Bool

        package init(
            id: String, capturedAt: Date?, canStartMeal: Bool,
            timeZone: TimeZone = HouseholdDay.timeZone, coordinate: LibraryAssetMetadata.Location? = nil,
            foodConfidence: Double = 1
        ) {
            self.id = id
            self.capturedAt = capturedAt
            self.canStartMeal = canStartMeal
            self.timeZone = timeZone
            self.coordinate = coordinate
            self.foodConfidence = foodConfidence
        }
    }

    package struct Meal: Sendable {
        package let id: String
        package let day: String
        package let slot: String?

        package init(id: String, day: String, slot: String?) {
            self.id = id
            self.day = day
            self.slot = slot
        }
    }

    package enum Placement: Hashable, Sendable {
        case existing(mealID: String, matchesSlot: Bool)
        /// The meal fits the local time, but a different sitting had stronger evidence.
        case apart(mealID: String)
        /// `sitting` is the first photo of the ones eaten together: two sittings on one day are two
        /// meals, even in the same slot.
        case new(day: String, slot: String, sitting: String)
        /// Several meals fit equally well, so the member picks.
        case choose(mealIDs: [String])
        /// No capture date, so no meal can be found or dated.
        case undated
    }

    /// Photos this far apart can still be one sitting, so a meal that runs past a slot's cutoff
    /// starts one new meal, not two.
    static let sittingGap: TimeInterval = 60 * 60
    /// A recorded meal can last through several courses.
    private static let recordedSittingGap: TimeInterval = 2 * 60 * 60
    /// Allows GPS drift and movement around a venue.
    private static let samePlaceMeters: Double = 300

    static func calendar(in timeZone: TimeZone) -> Calendar {
        var calendar = HouseholdDay.calendar
        calendar.timeZone = timeZone
        return calendar
    }

    private typealias Capture = (photo: Photo, date: Date)

    /// Photos missing from the result have no place yet. Pass `isComplete: false` while any meal
    /// in the window may be missing: a new meal is only proposed once none was found.
    package static func plan(
        photos: [Photo], meals: [Meal], isComplete: Bool
    ) -> [String: Placement] {
        var placements: [String: Placement] = [:]
        var unmatched: [Capture] = []
        var matched: [String: [Capture]] = [:]
        for photo in photos {
            guard let date = photo.capturedAt else {
                placements[photo.id] = .undated
                continue
            }
            let fits = fits(for: date, meals: meals, calendar: photo.calendar)
            guard let best = fits.map(\.gap).min() else {
                unmatched.append((photo, date))
                continue
            }
            let closest = fits.filter { $0.gap == best }.map(\.id).sorted()
            if closest.count == 1, let mealID = closest.first {
                placements[photo.id] = .existing(mealID: mealID, matchesSlot: best == 0)
                matched[mealID, default: []].append((photo, date))
            } else {
                placements[photo.id] = .choose(mealIDs: closest)
            }
        }
        for (mealID, photos) in matched {
            let groups = sittings(photos, gap: recordedSittingGap, withinOneDay: false)
            let winner = groups.enumerated().max { lhs, rhs in
                let left = lhs.element.reduce(0) { $0 + $1.photo.foodConfidence }
                let right = rhs.element.reduce(0) { $0 + $1.photo.foodConfidence }
                return left == right ? lhs.offset > rhs.offset : left < right
            }?.offset
            for (index, group) in groups.enumerated() where index != winner {
                for entry in group { placements[entry.photo.id] = .apart(mealID: mealID) }
            }
        }
        guard isComplete else { return placements }

        for sitting in sittings(unmatched, gap: sittingGap, withinOneDay: true) {
            guard sitting.contains(where: \.photo.canStartMeal), let first = sitting.first else { continue }
            let hour = first.photo.calendar.component(.hour, from: first.date)
            // After midnight could be last night's dinner or today's early start; don't guess.
            guard hour >= PhotoMealTiming.dayStartHour else { continue }
            let placement = Placement.new(
                day: PlainDate(first.date, in: first.photo.timeZone).rawValue,
                slot: MealSlotPresentation.defaultForLogging(hour: hour), sitting: first.photo.id)
            for entry in sitting { placements[entry.photo.id] = placement }
        }
        return placements
    }

    private static func fits(
        for date: Date, meals: [Meal], calendar: Calendar
    ) -> [(id: String, gap: Int)] {
        let minute = PhotoMealTiming.minute(of: date, calendar: calendar)
        let today = PlainDate(date, in: calendar.timeZone).rawValue
        guard minute < PhotoMealTiming.dayStartHour * 60 else {
            return meals.filter { $0.day == today }.compactMap { meal in
                PhotoMealTiming.gap(fromMinute: minute, toSlot: meal.slot).map { (meal.id, $0) }
            }
        }
        guard let yesterday = calendar.date(byAdding: .day, value: -1, to: date) else { return [] }
        let lastNight = PlainDate(yesterday, in: calendar.timeZone).rawValue
        return meals.filter { $0.day == lastNight }.compactMap { meal in
            // Dinner that ran past midnight is still dinner, just never an exact fit.
            let gap = PhotoMealTiming.gap(fromMinute: minute + 24 * 60, toSlot: meal.slot)
            return (gap ?? (meal.slot == "dinner" ? PhotoMealTiming.nearMinutes : nil)).map { (meal.id, $0) }
        }
    }

    private static func sittings(
        _ photos: [Capture], gap: TimeInterval, withinOneDay: Bool
    ) -> [[Capture]] {
        var groups: [(entries: [Capture], last: Capture, coordinate: Coordinate?)] = []
        for entry in photos.sorted(by: { ($0.date, $0.photo.id) < ($1.date, $1.photo.id) }) {
            let compatible = groups.indices.filter { index in
                let group = groups[index]
                return entry.date.timeIntervalSince(group.last.date) <= gap
                    && (!withinOneDay || sameLocalDay(group.last, entry))
                    && !differentPlace(entry.photo.coordinate, group.coordinate)
            }
            guard
                let nearest = compatible.max(by: {
                    (groups[$0].last.date, groups[$0].last.photo.id) < (
                        groups[$1].last.date, groups[$1].last.photo.id
                    )
                })
            else {
                groups.append(([entry], entry, entry.photo.coordinate))
                continue
            }
            groups[nearest].entries.append(entry)
            groups[nearest].last = entry
            // An unlocated photo can extend the time chain but cannot erase its place.
            if let coordinate = entry.photo.coordinate { groups[nearest].coordinate = coordinate }
        }
        return groups.map(\.entries)
    }

    private static func sameLocalDay(_ lhs: Capture, _ rhs: Capture) -> Bool {
        PlainDate(lhs.date, in: lhs.photo.timeZone) == PlainDate(rhs.date, in: rhs.photo.timeZone)
    }

    static func canShareNewSitting(_ lhs: Photo, _ rhs: Photo) -> Bool {
        guard let first = lhs.capturedAt, let second = rhs.capturedAt else { return false }
        return abs(first.timeIntervalSince(second)) <= sittingGap
            && sameLocalDay((lhs, first), (rhs, second))
            && !differentPlace(lhs.coordinate, rhs.coordinate)
    }

    private static func differentPlace(_ lhs: Coordinate?, _ rhs: Coordinate?) -> Bool {
        guard let lhs, let rhs else { return false }
        return distance(lhs, rhs) > samePlaceMeters
    }

    static func distance(_ lhs: Coordinate, _ rhs: Coordinate) -> Double {
        CLLocation(latitude: lhs.latitude, longitude: lhs.longitude)
            .distance(from: CLLocation(latitude: rhs.latitude, longitude: rhs.longitude))
    }

    static func separation(of photo: Photo, from picked: [Photo], checksPlace: Bool) -> PhotoMealDetail.Reason
    {
        guard let date = photo.capturedAt else { return .unchecked }
        let gaps = picked.compactMap { other in
            other.capturedAt.map { (photo: other, seconds: date.timeIntervalSince($0)) }
        }
        if checksPlace, let coordinate = photo.coordinate {
            let nearbyPlaces = gaps.filter { abs($0.seconds) <= recordedSittingGap }.compactMap {
                $0.photo.coordinate
            }
            if !nearbyPlaces.isEmpty, nearbyPlaces.allSatisfy({ differentPlace(coordinate, $0) }),
                let meters = nearbyPlaces.map({ distance(coordinate, $0) }).min()
            {
                return .elsewhere(meters: Int(meters.rounded()))
            }
        }
        let nearest = gaps.map(\.seconds).min { abs($0) < abs($1) } ?? 0
        return .apart(minutes: Int((nearest / 60).rounded()))
    }
}

/// How sure Vision is that a photo shows food, from the Meal type's own classifier labels.
nonisolated package enum PhotoFoodGuess {
    /// Enough to join a meal recorded at that time.
    private static let joinConfidence = 0.2

    /// Types whose labels also describe a plate of food (a bowl is a "container", a salad is a
    /// "vegetable"), so a high score for one doesn't argue against a meal.
    private static let foodLike: Set<EntityKey> = [.meal, .recipe, .ingredient, .product]

    /// The food confidence, or `nil` when the photo doesn't look like food or looks more like
    /// something else (a receipt, a garden).
    package static func confidence(in classifications: [PhotoClassification]) -> Double? {
        func best(_ policies: some Sequence<PhotoRoutingPolicy>) -> Double {
            let labels = Set(policies.flatMap(\.classifierLabels).map { $0.lowercased() })
            return classifications.filter { labels.contains($0.identifier.lowercased()) }
                .map(\.confidence).max() ?? 0
        }
        guard let meal = PhotoImportCatalog.routingPolicies[.meal] else { return nil }
        let food = best([meal])
        let rival = best(PhotoImportCatalog.routingPolicies.filter { !foodLike.contains($0.key) }.values)
        return food >= joinConfidence && food >= rival ? food : nil
    }

    /// Whether `confidence(in:)` could depend on this label, so a stored subset that keeps every
    /// such label gives the same answer as the full list.
    static func reads(_ classification: PhotoClassification) -> Bool {
        classification.confidence >= joinConfidence
            && routedLabels.contains(classification.identifier.lowercased())
    }

    private static let routedLabels = Set(
        PhotoImportCatalog.routingPolicies.values.flatMap(\.classifierLabels).map { $0.lowercased() })

    /// The bar every other type suggestion already uses.
    package static func canStartMeal(_ confidence: Double) -> Bool {
        confidence >= PhotoEvidenceScorer.classifierMinimumConfidence
    }
}

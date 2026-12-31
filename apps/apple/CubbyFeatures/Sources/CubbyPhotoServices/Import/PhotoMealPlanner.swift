import CubbyKit
import Foundation

/// Places food photos on meals by capture time alone: which recorded meal each photo belongs
/// to, or the new meal it should start. Pure, so every calendar rule here is testable without a
/// manifest. Days and hours are the household's, like the meals themselves.
nonisolated package enum PhotoMealPlanner {
    package struct Photo: Sendable {
        package let id: String
        package let capturedAt: Date?
        /// Sure enough to be food to start a new meal, rather than only join a recorded one.
        package let canStartMeal: Bool

        package init(id: String, capturedAt: Date?, canStartMeal: Bool) {
            self.id = id
            self.capturedAt = capturedAt
            self.canStartMeal = canStartMeal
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

    /// Photos missing from the result have no place yet. Pass `isComplete: false` while any meal
    /// in the window may be missing: a new meal is only proposed once none was found.
    package static func plan(
        photos: [Photo], meals: [Meal], isComplete: Bool, calendar: Calendar = HouseholdDay.calendar
    ) -> [String: Placement] {
        var placements: [String: Placement] = [:]
        var unmatched: [(photo: Photo, date: Date)] = []
        for photo in photos {
            guard let date = photo.capturedAt else {
                placements[photo.id] = .undated
                continue
            }
            let fits = fits(for: date, meals: meals, calendar: calendar)
            guard let best = fits.map(\.gap).min() else {
                unmatched.append((photo, date))
                continue
            }
            let closest = fits.filter { $0.gap == best }.map(\.id).sorted()
            placements[photo.id] =
                closest.count == 1
                ? .existing(mealID: closest[0], matchesSlot: best == 0) : .choose(mealIDs: closest)
        }
        guard isComplete else { return placements }

        for sitting in sittings(unmatched, calendar: calendar) {
            guard sitting.contains(where: \.photo.canStartMeal), let first = sitting.first else { continue }
            let hour = calendar.component(.hour, from: first.date)
            // After midnight could be last night's dinner or today's early start; don't guess.
            guard hour >= PhotoMealTiming.dayStartHour else { continue }
            let placement = Placement.new(
                day: PlainDate(first.date, in: calendar.timeZone).rawValue,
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
        _ photos: [(photo: Photo, date: Date)], calendar: Calendar
    ) -> [[(photo: Photo, date: Date)]] {
        photos.sorted { ($0.date, $0.photo.id) < ($1.date, $1.photo.id) }
            .reduce(into: []) { sittings, entry in
                if let last = sittings.last?.last, entry.date.timeIntervalSince(last.date) <= sittingGap,
                    calendar.isDate(entry.date, inSameDayAs: last.date)
                {
                    sittings[sittings.count - 1].append(entry)
                } else {
                    sittings.append([entry])
                }
            }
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

import CubbyKit
import Foundation

/// One sitting on a month's shelf: the photos taken together, and the meal they fit.
nonisolated package struct PhotoMealCard: Identifiable, Equatable, Sendable {
    package enum Destination: Equatable, Sendable {
        /// A recorded meal nobody has photographed.
        case recorded(mealID: String, title: String)
        /// No meal is recorded then.
        case new
    }

    package let destination: Destination
    package let day: String
    package let slot: String?
    /// Oldest first.
    package let photos: [PhotoGridAssetItem]
    /// Where the photos were taken, which `day` and `slot` are read in.
    package var timeZone: TimeZone = HouseholdDay.timeZone

    /// The same meal with the photos the member chose.
    package func choosing(_ photos: [PhotoGridAssetItem]) -> PhotoMealCard {
        PhotoMealCard(destination: destination, day: day, slot: slot, photos: photos, timeZone: timeZone)
    }

    package var id: String {
        switch destination {
        case .recorded(let mealID, _): mealID
        case .new: "new:\(photos.first?.id ?? day)"
        }
    }

    package var isNew: Bool { destination == .new }

    package var slotLabel: String? { slot.flatMap { MealSlotPresentation.byID[$0]?.label } }

    package var title: String {
        switch destination {
        case .recorded(_, let title): title
        case .new: "New \((slotLabel ?? "Meal").lowercased())"
        }
    }
}

/// Which photos of one month fit a meal without a photo, or a meal nobody recorded.
/// `PhotoMealPlanner` owns the timing; this only turns its placements into cards.
nonisolated package enum PhotoMealShelf {
    package struct Meal: Equatable, Sendable {
        package let id: String
        package let title: String
        package let day: String
        package let slot: String?
        package let hasPhotos: Bool

        package init(id: String, title: String, day: String, slot: String?, hasPhotos: Bool) {
            self.id = id
            self.title = title
            self.day = day
            self.slot = slot
            self.hasPhotos = hasPhotos
        }
    }

    package struct Photo: Sendable {
        package let item: PhotoGridAssetItem
        package let foodConfidence: Double

        package init(item: PhotoGridAssetItem, foodConfidence: Double) {
            self.item = item
            self.foodConfidence = foodConfidence
        }
    }

    /// Recorded meals first, then new ones, each newest first. Every meal of the photos' days must
    /// be in `meals`, photographed or not, or a second shot of one would start a new meal.
    package static func cards(
        photos: [Photo], meals: [Meal], calendar: Calendar = HouseholdDay.calendar
    ) -> [PhotoMealCard] {
        let placements = PhotoMealPlanner.plan(
            photos: photos.map {
                .init(
                    id: $0.item.id, capturedAt: $0.item.creationDate,
                    canStartMeal: PhotoFoodGuess.canStartMeal($0.foodConfidence))
            },
            meals: meals.map { .init(id: $0.id, day: $0.day, slot: $0.slot) }, isComplete: true,
            calendar: calendar)
        let byID = Dictionary(meals.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })

        struct Key: Hashable {
            let mealID: String?
            let day: String
            let slot: String?
            let sitting: String?
        }
        var groups: [Key: [PhotoGridAssetItem]] = [:]
        for photo in photos {
            switch placements[photo.item.id] {
            case .existing(let mealID, _):
                guard let meal = byID[mealID], !meal.hasPhotos else { continue }
                let key = Key(mealID: mealID, day: meal.day, slot: meal.slot, sitting: nil)
                groups[key, default: []].append(photo.item)
            case .new(let day, let slot, let sitting):
                let key = Key(mealID: nil, day: day, slot: slot, sitting: sitting)
                groups[key, default: []].append(photo.item)
            case .choose, .undated, nil:
                continue
            }
        }
        func taken(_ item: PhotoGridAssetItem) -> Date { item.creationDate ?? .distantPast }
        return groups.map { key, items in
            PhotoMealCard(
                destination: key.mealID.flatMap { byID[$0] }
                    .map { .recorded(mealID: $0.id, title: $0.title) } ?? .new,
                day: key.day, slot: key.slot,
                photos: items.sorted { (taken($0), $0.id) < (taken($1), $1.id) })
        }.sorted { lhs, rhs in
            if lhs.isNew != rhs.isNew { return rhs.isNew }
            let (left, right) = (lhs.photos.first.map(taken), rhs.photos.first.map(taken))
            return left == right ? lhs.id < rhs.id : (left ?? .distantPast) > (right ?? .distantPast)
        }
    }
}

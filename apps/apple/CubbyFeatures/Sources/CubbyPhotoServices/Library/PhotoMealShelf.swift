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
        let timeZone: TimeZone?
        let coordinate: PhotoMealPlanner.Coordinate?

        package init(
            item: PhotoGridAssetItem, foodConfidence: Double, timeZone: TimeZone? = HouseholdDay.timeZone,
            coordinate: LibraryAssetMetadata.Location? = nil
        ) {
            self.item = item
            self.foodConfidence = foodConfidence
            self.timeZone = timeZone
            self.coordinate = coordinate
        }

        var planningPhoto: PhotoMealPlanner.Photo? {
            timeZone.map {
                .init(
                    id: item.id, capturedAt: item.creationDate,
                    canStartMeal: PhotoFoodGuess.canStartMeal(foodConfidence), timeZone: $0,
                    coordinate: coordinate, foodConfidence: foodConfidence)
            }
        }
    }

    struct Reading: Sendable {
        let item: PhotoGridAssetItem
        let capture: PhotoTimeZoneResolver.Capture
        let isScreenshot: Bool
    }

    struct Evidence: Sendable {
        let reading: Reading
        let labels: [PhotoLabelScore]
        let confidence: Double?
        let photo: Photo?
        let excluded: PhotoMealDetail.Reason?

        init(
            reading: Reading, labels: [PhotoLabelScore]?, membership: PhotoMatchMembership,
            handedOff: Set<String>, timeZone: TimeZone?
        ) {
            self.reading = reading
            self.labels = labels ?? []
            confidence = labels.flatMap {
                PhotoFoodGuess.confidence(
                    in: $0.map { .init(identifier: $0.identifier, confidence: $0.confidence) })
            }
            let id = reading.item.id
            var isScreenshot = reading.isScreenshot
            #if DEBUG && targetEnvironment(simulator)
                // addmedia cannot set the PhotoKit screenshot subtype.
                isScreenshot =
                    isScreenshot || self.labels.contains { $0.identifier == "cubby_demo_screenshot" }
            #endif
            if isScreenshot {
                excluded = .screenshot
            } else if handedOff.contains(id) || membership.candidates[id]?.isEmpty == false {
                excluded = .inCubby
            } else if membership.candidates[id] == nil || labels == nil {
                excluded = .unchecked
            } else if confidence == nil {
                excluded = .notFood
            } else {
                excluded = nil
            }
            if excluded == nil, let confidence {
                photo = .init(
                    item: reading.item, foodConfidence: confidence, timeZone: timeZone,
                    coordinate: reading.capture.coordinate)
            } else {
                photo = nil
            }
        }

        func entry(reason: PhotoMealDetail.Reason) -> PhotoMealDetail.Entry {
            .init(item: reading.item, reason: reason, food: confidence, labels: labels)
        }
    }

    struct Assessment: Sendable {
        let cards: [PhotoMealCard]
        let placements: [String: PhotoMealPlanner.Placement]
        let mealTitles: [String: String]
        let photos: [String: PhotoMealPlanner.Photo]

        func reason(for evidence: Evidence, beside card: PhotoMealCard) -> PhotoMealDetail.Reason {
            if let excluded = evidence.excluded { return excluded }
            let id = evidence.reading.item.id
            guard let photo = photos[id] else { return .unchecked }
            let picked = cards.first(where: { $0.id == card.id })?.photos ?? card.photos
            let pickedPhotos = picked.compactMap { photos[$0.id] }
            switch placements[id] {
            case .apart(let mealID):
                if case .recorded(let pickedMealID, _) = card.destination, pickedMealID == mealID {
                    return PhotoMealPlanner.separation(of: photo, from: pickedPhotos, checksPlace: true)
                }
                return .otherMeal(title: mealTitles[mealID] ?? "Meal")
            case .existing(let mealID, _):
                return .otherMeal(title: mealTitles[mealID] ?? "Meal")
            case .choose(let mealIDs):
                let titles = mealIDs.compactMap { mealTitles[$0] }
                return .otherMeal(title: titles.joined(separator: " / "))
            case .new:
                if let other = cards.first(where: { $0.photos.contains { $0.id == id } }) {
                    return .otherMeal(title: other.title)
                }
            case .undated, nil:
                if !photo.canStartMeal { return .doubtful }
            }
            return PhotoMealPlanner.separation(of: photo, from: pickedPhotos, checksPlace: false)
        }
    }

    /// Recorded meals first, then new ones, each newest first. Every meal of the photos' days must
    /// be in `meals`, photographed or not, or a second shot of one would start a new meal.
    package static func cards(photos: [Photo], meals: [Meal]) -> [PhotoMealCard] {
        assess(photos: photos, meals: meals).cards
    }

    static func assess(photos: [Photo], meals: [Meal]) -> Assessment {
        let eligible = photos.compactMap(\.planningPhoto)
        let plannedPhotos = Dictionary(eligible.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let placements = PhotoMealPlanner.plan(
            photos: eligible, meals: meals.map { .init(id: $0.id, day: $0.day, slot: $0.slot) },
            isComplete: true)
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
            case .apart, .choose, .undated, nil:
                continue
            }
        }
        func taken(_ item: PhotoGridAssetItem) -> Date { item.creationDate ?? .distantPast }
        let cards = groups.map { key, items in
            let ordered = items.sorted { (taken($0), $0.id) < (taken($1), $1.id) }
            return PhotoMealCard(
                destination: key.mealID.flatMap { byID[$0] }
                    .map { .recorded(mealID: $0.id, title: $0.title) } ?? .new,
                day: key.day, slot: key.slot,
                photos: ordered,
                timeZone: ordered.first.flatMap { plannedPhotos[$0.id]?.timeZone } ?? HouseholdDay.timeZone)
        }.sorted { lhs, rhs in
            if lhs.isNew != rhs.isNew { return rhs.isNew }
            let (left, right) = (lhs.photos.first.map(taken), rhs.photos.first.map(taken))
            return left == right ? lhs.id < rhs.id : (left ?? .distantPast) > (right ?? .distantPast)
        }
        return Assessment(
            cards: cards, placements: placements, mealTitles: byID.mapValues(\.title), photos: plannedPhotos)
    }
}

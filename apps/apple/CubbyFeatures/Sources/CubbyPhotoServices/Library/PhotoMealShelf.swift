import CubbyKit
import Foundation

/// One sitting on a month's shelf: the photos taken together, and the meal they fit.
nonisolated package struct PhotoMealCard: Identifiable, Equatable, Sendable {
    package enum Destination: Equatable, Sendable {
        /// A recorded meal nobody has photographed.
        case recorded(mealID: String, title: String)
        /// This meal already has photos, so only its restaurant and charge can change.
        case linked(mealID: String, title: String, storedName: String?, placeID: String?, chargeID: String?)
        /// No meal is recorded then.
        case new
    }

    package let destination: Destination
    package let day: String
    package let slot: String?
    /// Oldest first.
    package private(set) var photos: [PhotoGridAssetItem]
    /// Where the photos were taken, which `day` and `slot` are read in.
    package var timeZone: TimeZone = HouseholdDay.timeZone

    package var restaurant = PhotoMealRestaurantMatcher.Suggestion()
    package var venue: PhotoMealRestaurantMatcher.Venue?
    package var charge: PhotoMealRestaurantMatcher.Charge?
    package var recipeName: String?

    /// The same meal with the photos the member chose.
    package func choosing(_ photos: [PhotoGridAssetItem]) -> PhotoMealCard {
        var card = self
        card.photos = photos
        return card
    }

    package var id: String {
        switch destination {
        case .recorded(let mealID, _), .linked(let mealID, _, _, _, _): mealID
        case .new: "new:\(photos.first?.id ?? day)"
        }
    }

    package var isNew: Bool { destination == .new }

    package var slotLabel: String? { slot.flatMap { MealSlotPresentation.byID[$0]?.label } }

    package var isLinked: Bool {
        if case .linked = destination { return true }
        return false
    }

    package var draftKey: String { "shelf:\(day):\(slot ?? "any"):\(photos.first?.id ?? day)" }

    private var baseTitle: String {
        switch destination {
        case .recorded(_, let title): title
        case .linked(_, let title, let storedName, _, _):
            storedName ?? restaurant.automaticVenue?.name
                ?? (restaurant.venues.count == 1 ? restaurant.venues.first?.name : nil) ?? title
        case .new: "New \((slotLabel ?? "Meal").lowercased())"
        }
    }
    package var title: String {
        switch destination {
        case .linked: baseTitle
        // Linking keeps a name the member already gave the meal.
        case .recorded: [baseTitle, venue?.name].compactMap(\.self).joined(separator: " · ")
        case .new: venue?.name ?? homeTitle ?? baseTitle
        }
    }

    /// The name the meal already has, before any suggestion.
    var givenName: String? {
        switch destination {
        case .recorded(_, let title): title
        case .linked(_, _, let storedName, _, _): storedName
        case .new: nil
        }
    }

    package var homeTitle: String? {
        restaurant.isHome ? "\(slotLabel ?? "Meal") at home" : nil
    }

    func suggesting(_ suggestion: PhotoMealRestaurantMatcher.Suggestion) -> Self {
        var card = self
        card.restaurant = suggestion
        card.venue = suggestion.automaticVenue
        card.charge = suggestion.automaticCharge
        return card
    }

    /// One of the pair is picked and the other still needs a choice.
    package var needsOtherPick: Bool {
        guard case .recorded = destination else { return false }
        return (venue == nil) != (charge == nil)
    }

    /// A recorded meal saves its restaurant and charge as a pair, so picking one brings its only
    /// match along and clearing one clears both. A new meal can keep either.
    package mutating func toggle(_ option: PhotoMealRestaurantMatcher.Venue) {
        venue = option == venue ? nil : option
        guard let venue else {
            if !isNew { charge = nil }
            return
        }
        if let charge, restaurant.agrees(venue, with: charge) { return }
        let matches = restaurant.charges.filter { restaurant.agrees(venue, with: $0) }
        charge = matches.count == 1 && matches[0].ambiguousGroupKey == nil ? matches[0] : nil
    }

    package mutating func toggle(_ option: PhotoMealRestaurantMatcher.Charge) {
        charge = option == charge ? nil : option
        guard let charge else {
            if !isNew { venue = nil }
            return
        }
        if let venue, restaurant.agrees(venue, with: charge) { return }
        let matches = restaurant.venues.filter { restaurant.agrees($0, with: charge) }
        venue = matches.count == 1 ? matches[0] : nil
    }

    /// What saving does to a meal that already has photos.
    package var linkActionTitle: String? {
        guard case .linked(_, _, let storedName, _, let chargeID) = destination else { return nil }
        if storedName == nil { return "Name this meal" }
        return chargeID == nil ? "Link charge" : "Link restaurant"
    }

    package var hasSavedCharge: Bool {
        if case .linked(_, _, _, _, let chargeID) = destination { return chargeID != nil }
        return false
    }

    package var canLink: Bool {
        let saved: (place: String?, charge: String?)
        if case .linked(_, _, _, let place, let charge) = destination {
            saved = (place, charge)
        } else {
            saved = (nil, nil)
        }
        return (venue != nil || saved.place != nil) && (charge != nil || saved.charge != nil)
    }

    package func linkInput(
        mealID: String, afterReading current: JSONValue? = nil, actionID: UUID = UUID()
    ) -> MealLinkRestaurantInput? {
        guard canLink else { return nil }
        var placeID = venue.flatMap { restaurant.placeID(for: $0, charge: charge) }
        var chargeID = charge?.sourceTransactionRecordId
        var name = venue?.name
        if case .linked(_, _, let storedName, let savedPlace, let savedCharge) = destination {
            placeID = savedPlace ?? placeID
            chargeID = savedCharge ?? chargeID
            if storedName != nil { name = nil }
        }
        // An attach reads the destination again. A link already on that row takes precedence
        // over evidence from the shelf, and a partial match can be reviewed on a later card.
        if let currentPlace = current?.recordValue("placeId")?.stringValue, currentPlace != placeID {
            return nil
        }
        if let currentCharge = current?.recordValue("sourceTransactionRecordId")?.stringValue,
            currentCharge != chargeID
        {
            return nil
        }
        guard let chargeID,
            let place = placeID.map({ MealLinkRestaurantInputPlace.existing(.init(placeId: $0)) })
                ?? venue?.linkPlace
        else { return nil }
        return .init(
            idempotencyKey: actionID.uuidString,
            mealId: mealID, sourceTransactionRecordId: chargeID, place: place,
            setName: name.map { .value($0) } ?? .absent)
    }

    func createFields() -> [String: JSONValue] {
        var fields: [String: JSONValue] = [:]
        if let name = venue?.name ?? recipeName ?? homeTitle { fields["name"] = .string(name) }
        if let venue {
            fields["mealKind"] = .string("eating_out")
            if let placeID = restaurant.placeID(for: venue, charge: charge) {
                fields["placeId"] = .string(placeID)
            } else {
                fields["restaurantPlace"] = venue.createBody
            }
        }
        if let charge { fields["sourceTransactionRecordId"] = .string(charge.sourceTransactionRecordId) }
        return fields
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

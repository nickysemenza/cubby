import CubbyAppServices
import CubbyKit
import Foundation
import Observation
import Photos

/// The Photos tab's month shelves: for each month near the screen, the food photos that fit a
/// meal without a photo. Reads the grid's own results (photo labels, match checks) plus that
/// month's meals, so scrolling to any year fills its shelf.
@Observable
package final class PhotoMealShelfModel {
    /// What each month shows now. Trails `computed` for months above the screen; see `publish`.
    package private(set) var cards: [Date: [PhotoMealCard]] = [:]
    /// The months with a shelf. Changes far less often than `cards`, so the grid keys off this.
    package private(set) var months: Set<Date> = []
    /// Cards whose photos are being handed to an upload.
    package private(set) var adding: Set<String> = []

    /// The first photo on screen: its month, and whether that month's first photo is showing.
    package struct Top: Equatable, Sendable {
        package let month: Date
        package let showsStart: Bool

        package init(month: Date, showsStart: Bool) {
            self.month = month
            self.showsStart = showsStart
        }
    }

    private struct MonthResult {
        var cards: [PhotoMealCard]
        let assessment: PhotoMealShelf.Assessment
    }

    private typealias RestaurantInput = PhotoMealRestaurantResults.Input

    @ObservationIgnored private let restaurantMatcher = PhotoMealRestaurantMatcher(
        search: PhotoMealMapsSearch())
    @ObservationIgnored private var restaurantTask: Task<Void, Never>?
    @ObservationIgnored private var restaurantDirty = false
    /// Searches again after a failed or incomplete pass, waiting longer each time.
    @ObservationIgnored private var restaurantRetry: Task<Void, Never>?
    @ObservationIgnored private var retryDelay = PhotoMealShelfModel.firstRetryDelay
    private static let firstRetryDelay = Duration.seconds(10)
    private static let longestRetryDelay = Duration.seconds(300)
    @ObservationIgnored private var attemptedContext: Set<Date> = []
    /// Months whose last read failed; they keep any earlier context until the retry.
    @ObservationIgnored private var failedContext: Set<Date> = []
    @ObservationIgnored private var contexts: [Date: MealPhotoShelfContextOutput] = [:]
    @ObservationIgnored private var restaurantResults = PhotoMealRestaurantResults()
    @ObservationIgnored private var linkedHandOffs: [String: String] = [:]
    @ObservationIgnored private var linkedPlaceDetails: [String: PhotoMealRestaurantMatcher.SavedPlace] = [:]
    @ObservationIgnored private var linkedChargeDetails: [String: PhotoMealRestaurantMatcher.Charge] = [:]

    @ObservationIgnored private var computed: [Date: MonthResult] = [:]
    @ObservationIgnored private var shownAssessments: [Date: PhotoMealShelf.Assessment] = [:]
    @ObservationIgnored private let zoneResolver: PhotoTimeZoneResolver
    @ObservationIgnored private var resolvingCells: Set<String> = []
    @ObservationIgnored private var failedCells: Set<String> = []
    @ObservationIgnored private var meals: [Date: [PhotoMealShelf.Meal]] = [:]
    /// Photos already on their way to a record, which the match index doesn't know yet.
    @ObservationIgnored private var handedOff: Set<String> = []
    @ObservationIgnored private var visible: [Date] = []
    @ObservationIgnored private var top: Top?
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var isStale = false
    @ObservationIgnored private var isStopped = false
    @ObservationIgnored private weak var library: PhotoLibraryStore?
    @ObservationIgnored private weak var matches: PhotoMatchStore?
    @ObservationIgnored private var client: CubbyClient?

    package convenience init() { self.init(zoneResolver: .shared) }

    init(zoneResolver: PhotoTimeZoneResolver) {
        self.zoneResolver = zoneResolver
    }

    package func bind(library: PhotoLibraryStore, matches: PhotoMatchStore, client: CubbyClient) {
        self.library = library
        self.matches = matches
        self.client = client
    }

    // MARK: Inputs

    package func show(_ months: [Date]) {
        if visible != months {
            visible = months
            restaurantTask?.cancel()
            restaurantTask = nil
        }
        refresh()
        scheduleRestaurants()
    }

    package func setTop(_ top: Top?) {
        guard self.top != top else { return }
        self.top = top
        publish()
    }

    /// Photos, labels, match results or meals changed.
    package func refresh(rereadingMeals: Bool = false) {
        if rereadingMeals {
            meals = [:]
            refreshRestaurants()
        }
        failedCells.removeAll()
        isStopped = false
        scheduleCompute()
    }

    private func scheduleCompute() {
        guard !isStopped, client != nil, !visible.isEmpty else { return }
        isStale = true
        guard task == nil else { return }
        // A running library scan changes something every moment, so work at a steady pace instead
        // of waiting for it to go quiet.
        task = Task { [weak self] in
            while let self, isStale {
                do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
                isStale = false
                await compute()
                if Task.isCancelled { return }
            }
            self?.task = nil
        }
    }

    package func stop() {
        isStopped = true
        task?.cancel()
        task = nil
        restaurantTask?.cancel()
        restaurantTask = nil
        restaurantRetry?.cancel()
        restaurantRetry = nil
    }

    /// Reads charges and places again. Cards keep their current suggestions until the new
    /// answers arrive.
    package func refreshRestaurants() {
        restaurantTask?.cancel()
        restaurantTask = nil
        restaurantRetry?.cancel()
        restaurantRetry = nil
        retryDelay = Self.firstRetryDelay
        attemptedContext.removeAll()
        restaurantResults.markStale()
        linkedPlaceDetails.removeAll()
        linkedChargeDetails.removeAll()
        scheduleRestaurants()
    }

    // MARK: Adding

    package func beginAdding(_ card: PhotoMealCard) -> Bool { adding.insert(card.id).inserted }
    package func endAdding(_ card: PhotoMealCard) { adding.remove(card.id) }

    package func handOffLink(_ card: PhotoMealCard) {
        linkedHandOffs[card.id] = card.day
        publish()
    }

    package func returnLink(_ id: String) {
        linkedHandOffs[id] = nil
        publish()
    }

    package func handOff(_ photoIDs: some Sequence<String>) {
        handedOff.formUnion(photoIDs)
        for month in computed.keys {
            computed[month]?.cards.removeAll { card in card.photos.contains { handedOff.contains($0.id) } }
        }
        publish()
    }

    /// The photos came back uncommitted (Undo, a failed upload).
    package func giveBack(_ photoIDs: some Sequence<String>) {
        handedOff.subtract(photoIDs)
        refresh()
    }

    /// Whether still no meal is recorded at `card`'s time, read again so a meal logged since the
    /// shelf loaded isn't created twice.
    package func isStillNew(_ card: PhotoMealCard) async throws -> Bool {
        guard let client, let selected = card.photos.first, let first = selected.creationDate else {
            return false
        }
        let published = assessment(for: card, at: first)
        let original = published?.cards.first { Self.containsSelection(card, in: $0) } ?? card
        let knownPhotos = published?.photos ?? [:]
        let photos = original.photos.map { item in
            let known = knownPhotos[item.id]
            return PhotoMealShelf.Photo(
                item: item, foodConfidence: known?.foodConfidence ?? 1,
                timeZone: known?.timeZone ?? original.timeZone,
                coordinate: reading(item).capture.coordinate ?? known?.coordinate)
        }
        let meals = try await Self.loadMeals(for: photos.compactMap { $0.item.creationDate }, client: client)
        let cards = await Self.assess(photos, meals: meals).cards
        return cards.contains {
            $0.isNew && $0.day == card.day && $0.slot == card.slot
                && $0.photos.contains { $0.id == selected.id }
        }
    }

    /// Photos freshly included during review can invalidate the restaurant evidence.
    package func checkingRestaurant(in card: PhotoMealCard) -> PhotoMealCard {
        guard card.venue != nil || card.charge != nil else { return card }
        let points = card.photos.compactMap { point(for: $0.id) }
        var checked = card
        if let venue = card.venue, !PhotoMealRestaurantMatcher.supports(venue, points: points) {
            checked.venue = nil
            checked.charge = nil
        } else if let charge = card.charge,
            !card.restaurant.venues.contains(where: {
                card.restaurant.agrees($0, with: charge)
                    && PhotoMealRestaurantMatcher.supports($0, points: points)
            })
        {
            checked.charge = nil
        }
        return checked
    }

    /// Every photo around `card`'s time and why it was picked or left out.
    package func detail(for card: PhotoMealCard) async -> PhotoMealDetail {
        guard let window = PhotoMealDetail.window(for: card) else {
            return PhotoMealDetail.build(for: card, evidence: [:], assessment: nil)
        }
        let sections = library?.months.map { PhotoMonthSectionSnapshot(id: $0.id, items: $0.items) } ?? []
        let items = await Self.items(in: window, from: sections)
        let snapshot = card.photos.first?.creationDate.flatMap { assessment(for: card, at: $0) }
        let knownZones = snapshot?.photos.mapValues(\.timeZone) ?? [:]
        let evidence = await Self.evidence(
            for: items.map(reading), labels: matches?.classifiedLabels(for: items.lazy.map(\.id)) ?? [:],
            membership: matches?.membershipSnapshot ?? .empty, handedOff: handedOff, zones: knownZones)
        return await Self.detail(for: card, evidence: evidence, assessment: snapshot)
    }

    private func assessment(for card: PhotoMealCard, at date: Date) -> PhotoMealShelf.Assessment? {
        if let month = cards.first(where: { $0.value.contains { Self.containsSelection(card, in: $0) } })?.key
        {
            return shownAssessments[month]
        }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        return calendar.dateInterval(of: .month, for: date).flatMap { shownAssessments[$0.start] }
    }

    private static func containsSelection(_ card: PhotoMealCard, in original: PhotoMealCard) -> Bool {
        original.destination == card.destination && original.day == card.day && original.slot == card.slot
            && card.photos.allSatisfy { item in original.photos.contains { $0.id == item.id } }
    }

    // MARK: Computing

    private func compute() async {
        guard let library, let matches, let client else { return }
        let all = library.months
        var wanted: [Date] = []
        for id in visible {
            guard let position = all.firstIndex(where: { $0.id == id }) else { continue }
            // One month either way, so a shelf is in place before its month scrolls in.
            for neighbor in max(0, position - 1)...min(all.count - 1, position + 1)
            where all[neighbor].id != .distantPast && !wanted.contains(all[neighbor].id) {
                wanted.append(all[neighbor].id)
            }
        }
        let sections = all.map { PhotoMonthSectionSnapshot(id: $0.id, items: $0.items) }
        for id in wanted {
            // A refresh empties the photo index and fills it again; keep the shelf until it is back.
            guard let month = all.first(where: { $0.id == id }),
                month.items.allSatisfy({ library.asset(for: $0.id) != nil })
            else { continue }
            let items = await Self.mealContext(for: id, sections: sections)
            let readings = items.map(reading)
            let cachedZones = await zoneResolver.cachedZones()
            let preparation = await Self.prepare(
                readings, labels: matches.classifiedLabels(for: items.lazy.map(\.id)),
                membership: matches.membershipSnapshot, excluding: handedOff,
                cachedZones: cachedZones)
            guard !Task.isCancelled else { return }
            resolveZones(preparation.pending)
            if !preparation.food.isEmpty, meals[id] == nil {
                do {
                    let loaded = try await Self.loadMeals(
                        for: items.compactMap(\.creationDate), client: client)
                    guard !Task.isCancelled else { return }
                    meals[id] = loaded
                } catch {
                    guard !Task.isCancelled, !error.isCancellation else { return }
                    // Without every meal, "nothing recorded then" would be a guess: no shelf.
                    Diagnostics.report(error, context: "photos.shelf.meals")
                    continue
                }
            }
            let result = await Self.assess(preparation.food, meals: meals[id] ?? [])
            guard !Task.isCancelled else { return }
            let monthIDs = Set(month.items.map(\.id))
            let cards = result.cards.filter { $0.photos.first.map { monthIDs.contains($0.id) } == true }
            computed[id] = .init(cards: Self.open(cards, without: handedOff), assessment: result)
            publish()
        }
        scheduleRestaurants()
    }

    // MARK: Restaurant context (independent of the photo shelf)

    private func scheduleRestaurants() {
        guard !isStopped, client != nil, !visible.isEmpty else { return }
        restaurantDirty = true
        guard restaurantTask == nil else { return }
        restaurantTask = Task { [weak self] in
            var finished = true
            while let self, restaurantDirty {
                restaurantDirty = false
                finished = await enrichVisibleMonths()
                guard !Task.isCancelled else { return }
            }
            self?.restaurantTask = nil
            if finished {
                self?.retryDelay = Self.firstRetryDelay
            } else {
                self?.retryRestaurants()
            }
        }
    }

    private func retryRestaurants() {
        guard restaurantRetry == nil, !isStopped else { return }
        let delay = retryDelay
        retryDelay = min(delay * 2, Self.longestRetryDelay)
        restaurantRetry = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self else { return }
            restaurantRetry = nil
            attemptedContext.subtract(failedContext)
            failedContext.removeAll()
            scheduleRestaurants()
        }
    }

    /// Returns false when a request failed or photos weren't readable yet.
    private func enrichVisibleMonths() async -> Bool {
        guard let client else { return true }
        var finished = true
        for month in visible where month != .distantPast {
            guard !Task.isCancelled else { return false }
            guard let window = Self.restaurantWindow(for: month) else { continue }
            if !attemptedContext.contains(month) {
                // No telemetry here: the response or error can contain private charge evidence.
                let context = try? await client.mealPhotoShelfContext(window.request)
                guard !Task.isCancelled else { return false }
                attemptedContext.insert(month)
                if let context {
                    contexts[month] = context
                    failedContext.remove(month)
                    let missing = Set(context.linkedMealsNeedingInfo.map(\.mealId))
                    linkedHandOffs = linkedHandOffs.filter { id, day in
                        !window.days.contains(day) || missing.contains(id)
                    }
                } else {
                    failedContext.insert(month)
                }
            }
            if failedContext.contains(month) { finished = false }
            guard let context = contexts[month], let base = computed[month]?.cards else { continue }
            let inputs =
                base.map {
                    RestaurantInput(card: $0, points: $0.photos.compactMap { point(for: $0.id) })
                } + linkedInputs(context, days: window.days, month: month)
            let availableCharges = Set(context.charges.map(\.sourceTransactionRecordId))
            restaurantResults.keep(inputs, in: month)
            for input in inputs {
                guard !Task.isCancelled else { return false }
                var card = input.card
                if restaurantResults.isCurrent(input, in: month) { continue }
                // A library refresh empties the photo index for a moment. No answer about where
                // the photos were taken is not the same as photos without a location.
                guard card.photos.allSatisfy({ library?.asset(for: $0.id) != nil }) else {
                    finished = false
                    continue
                }
                if card.isLinked, let point = input.points.first,
                    let zone = await zoneResolver.zone(at: point)
                {
                    card.timeZone = zone
                }
                let savedPlace: String?
                let savedCharge: String?
                if case .linked(_, _, _, let place, let charge) = card.destination {
                    (savedPlace, savedCharge) = (place, charge)
                } else {
                    (savedPlace, savedCharge) = (nil, nil)
                }
                let suggestion: PhotoMealRestaurantMatcher.Suggestion?
                do {
                    let place: PhotoMealRestaurantMatcher.SavedPlace? =
                        if !input.points.isEmpty, let savedPlace {
                            try await linkedPlace(savedPlace, client: client)
                        } else { nil }
                    let charge: PhotoMealRestaurantMatcher.Charge? =
                        if !input.points.isEmpty, let savedCharge, !availableCharges.contains(savedCharge) {
                            try await linkedCharge(savedCharge, client: client)
                        } else { nil }
                    suggestion = try await restaurantMatcher.suggest(
                        day: card.day, slot: card.slot, points: input.points, context: context,
                        forNewMeal: card.isNew, mealName: card.givenName, savedPlaceID: savedPlace,
                        savedPlace: place, savedChargeID: savedCharge, savedCharge: charge)
                } catch {
                    // No telemetry here either, for the same reason.
                    suggestion = nil
                }
                guard !Task.isCancelled else { return false }
                guard let suggestion else {
                    restaurantResults.searchFailed(
                        for: input, in: month, availableCharges: availableCharges)
                    finished = false
                    continue
                }
                let decoration =
                    card.isLinked && suggestion.venues.isEmpty ? nil : card.suggesting(suggestion)
                restaurantResults.record(decoration, for: input, in: month)
                publish()
            }
            publish()
        }
        return finished
    }

    private static func restaurantWindow(for month: Date) -> (
        request: MealPhotoShelfContextInput, days: Range<String>
    )? {
        let calendar = PhotoMealPlanner.calendar(in: .current)
        guard let interval = calendar.dateInterval(of: .month, for: month),
            let start = calendar.date(byAdding: .day, value: -1, to: interval.start)
        else { return nil }
        // A sitting's time zone can put the first/last grid photos one calendar day
        // outside the displayed month. The endpoint also adds the next statement day.
        return (
            .init(from: PlainDate(start), to: PlainDate(interval.end)),
            PlainDate(interval.start).rawValue..<PlainDate(interval.end).rawValue
        )
    }

    private func linkedPlace(
        _ id: String, client: CubbyClient
    ) async throws -> PhotoMealRestaurantMatcher.SavedPlace? {
        if let detail = linkedPlaceDetails[id] { return detail }
        let row = try await client.row(EntityCatalog[.place], id: id)
        try Task.checkCancellation()
        guard let row,
            let lat = row.raw.recordValue("latitude")?.doubleValue,
            let lng = row.raw.recordValue("longitude")?.doubleValue
        else { return nil }
        let detail = PhotoMealRestaurantMatcher.SavedPlace(
            id: id, name: row.title, point: .init(latitude: lat, longitude: lng))
        linkedPlaceDetails[id] = detail
        return detail
    }

    private func linkedCharge(
        _ id: String, client: CubbyClient
    ) async throws -> PhotoMealRestaurantMatcher.Charge? {
        if let detail = linkedChargeDetails[id] { return detail }
        // The context can exclude charges already linked to a meal. Read only the saved charge.
        let row = try await client.row(EntityCatalog[.sourceTransactionRecord], id: id)
        try Task.checkCancellation()
        guard let row,
            let day = row.raw.recordValue("statementDate")?.stringValue,
            let amount = row.raw.recordValue("amount")?.doubleValue, amount != 0,
            let merchant = row.raw.recordValue("merchant")?.stringValue
                ?? row.raw.recordValue("rawDescription")?.stringValue
        else { return nil }
        let detail = PhotoMealRestaurantMatcher.Charge(
            sourceTransactionRecordId: id, statementDate: .init(rawValue: day), amount: abs(amount),
            displayMerchant: merchant, searchTerms: [merchant], ambiguousGroupKey: nil)
        linkedChargeDetails[id] = detail
        return detail
    }

    static func strongStoredImageID(
        for photoID: String, in membership: PhotoMatchMembership?
    ) -> ImageCode? {
        membership?.candidates[photoID]?.first(where: {
            $0.confidence == .strong && !$0.id.rawValue.hasPrefix("draft:")
        })?.id
    }

    private func linkedInputs(
        _ context: MealPhotoShelfContextOutput, days: Range<String>, month: Date
    ) -> [RestaurantInput] {
        let membership = matches?.membershipSnapshot
        let items = library?.months.first(where: { $0.id == month })?.items ?? []
        let associated = items.compactMap { item in
            Self.strongStoredImageID(for: item.id, in: membership).map { ($0, item) }
        }
        let photosByImage = Dictionary(grouping: associated, by: \.0)
        return context.linkedMealsNeedingInfo.compactMap { meal in
            guard days.contains(meal.date.rawValue) else { return nil }
            let photos = meal.imageIds.compactMap { photosByImage[$0]?.first?.1 }.sorted {
                ($0.creationDate ?? .distantPast, $0.id) < ($1.creationDate ?? .distantPast, $1.id)
            }
            var points = photos.compactMap { point(for: $0.id) }
            if let saved = meal.captureLocation {
                points.append(
                    .init(
                        latitude: saved.lat, longitude: saved.lng,
                        horizontalAccuracy: saved.horizontalAccuracy))
            }
            let storedName = meal.storedName?.trimmingCharacters(in: .whitespacesAndNewlines)
            let card = PhotoMealCard(
                destination: .linked(
                    mealID: meal.mealId, title: meal.displayName,
                    storedName: storedName == "" ? nil : storedName,
                    placeID: meal.placeId, chargeID: meal.sourceTransactionRecordId),
                day: meal.date.rawValue, slot: meal.mealType?.rawValue, photos: photos)
            return RestaurantInput(card: card, points: points)
        }
    }

    private func point(for photoID: String) -> LibraryAssetMetadata.Location? {
        guard let location = library?.asset(for: photoID)?.location else { return nil }
        return .init(
            latitude: location.coordinate.latitude, longitude: location.coordinate.longitude,
            horizontalAccuracy: location.horizontalAccuracy >= 0 ? location.horizontalAccuracy : nil)
    }

    private func reading(_ item: PhotoGridAssetItem) -> PhotoMealShelf.Reading {
        let asset = library?.asset(for: item.id)
        return .init(
            item: item, capture: .init(id: item.id, date: item.creationDate, location: asset?.location),
            isScreenshot: asset?.mediaSubtypes.contains(.photoScreenshot) == true)
    }

    private func resolveZones(_ coordinates: [String: PhotoMealPlanner.Coordinate]) {
        for (cell, coordinate) in coordinates
        where !resolvingCells.contains(cell) && !failedCells.contains(cell) {
            resolvingCells.insert(cell)
            Task { [weak self, zoneResolver] in
                let zone = await zoneResolver.zone(at: coordinate)
                guard let self else { return }
                resolvingCells.remove(cell)
                if zone == nil {
                    failedCells.insert(cell)
                } else {
                    scheduleCompute()
                }
            }
        }
    }

    /// A shelf appearing or leaving above the screen would shove the photos being looked at, so
    /// that month waits until its start is on screen.
    private func publish() {
        var next = cards
        for (month, result) in computed {
            let enriched = restaurantResults.cards(in: month)
            let byID = Dictionary(enriched.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            let base = result.cards.map { card in
                guard let decoration = byID[card.id], decoration.photos == card.photos,
                    decoration.day == card.day, decoration.slot == card.slot
                else { return card }
                return decoration
            }
            let linked = enriched.filter { $0.isLinked && linkedHandOffs[$0.id] == nil }
            let updated = base + linked
            let appearsOrLeaves = (next[month] ?? []).isEmpty != updated.isEmpty
            let isAbove = top.map { month > $0.month || (month == $0.month && !$0.showsStart) } ?? false
            if appearsOrLeaves && isAbove { continue }
            next[month] = updated
            shownAssessments[month] = result.assessment
        }
        if next != cards { cards = next }
        let shown = Set(next.lazy.filter { !$0.value.isEmpty }.map(\.key))
        if shown != months { months = shown }
        matches?.markMealFits(Set(next.values.joined().filter { !$0.isLinked }.flatMap(\.photos).map(\.id)))
    }

    private static func open(_ cards: [PhotoMealCard], without handedOff: Set<String>) -> [PhotoMealCard] {
        cards.filter { card in !card.photos.contains { handedOff.contains($0.id) } }
    }

    @concurrent
    nonisolated private static func mealContext(
        for month: Date, sections: [PhotoMonthSectionSnapshot]
    ) async -> [PhotoGridAssetItem] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        guard let interval = calendar.dateInterval(of: .month, for: month) else { return [] }
        // A single local meal can straddle the grid's month boundary, even across time zones.
        let edge: TimeInterval = 48 * 60 * 60
        let window = interval.start.addingTimeInterval(-edge)...interval.end.addingTimeInterval(edge)
        return await items(in: window, from: sections)
    }

    @concurrent
    nonisolated private static func items(
        in window: ClosedRange<Date>, from sections: [PhotoMonthSectionSnapshot]
    ) async -> [PhotoGridAssetItem] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        guard let first = calendar.dateInterval(of: .month, for: window.lowerBound),
            let last = calendar.dateInterval(of: .month, for: window.upperBound)
        else { return [] }
        return sections.lazy.filter { $0.id >= first.start && $0.id < last.end }
            .flatMap(\.items).filter { $0.creationDate.map(window.contains) == true }
    }

    @concurrent
    nonisolated static func prepare(
        _ readings: [PhotoMealShelf.Reading], labels: [String: [PhotoLabelScore]],
        membership: PhotoMatchMembership, excluding handedOff: Set<String>, cachedZones: [String: TimeZone]
    ) async -> (food: [PhotoMealShelf.Photo], pending: [String: PhotoMealPlanner.Coordinate]) {
        let coordinates = PhotoTimeZoneResolver.zoneCoordinates(for: readings.map(\.capture))
        var food: [PhotoMealShelf.Photo] = []
        var pending: [String: PhotoMealPlanner.Coordinate] = [:]
        for reading in readings {
            let id = reading.item.id
            let coordinate = coordinates[id]
            let cell = coordinate.map(PhotoTimeZoneResolver.cell)
            let cached = cell.flatMap { cachedZones[$0] }
            let zone = PhotoTimeZoneResolver.captureZone(for: reading.capture, cell: cell, zones: cachedZones)
            let evidence = PhotoMealShelf.Evidence(
                reading: reading, labels: labels[id], membership: membership, handedOff: handedOff,
                timeZone: zone)
            guard let photo = evidence.photo else { continue }
            if cached == nil, let cell, let coordinate { pending[cell] = coordinate }
            if zone != nil { food.append(photo) }
        }
        return (food, pending)
    }

    @concurrent
    nonisolated private static func evidence(
        for readings: [PhotoMealShelf.Reading], labels: [String: [PhotoLabelScore]],
        membership: PhotoMatchMembership, handedOff: Set<String>, zones: [String: TimeZone]
    ) async -> [String: PhotoMealShelf.Evidence] {
        readings.reduce(into: [:]) { evidence, reading in
            let id = reading.item.id
            evidence[id] = .init(
                reading: reading, labels: labels[id], membership: membership, handedOff: handedOff,
                timeZone: zones[id] ?? (reading.capture.coordinate == nil ? HouseholdDay.timeZone : nil))
        }
    }

    @concurrent
    nonisolated private static func detail(
        for card: PhotoMealCard, evidence: [String: PhotoMealShelf.Evidence],
        assessment: PhotoMealShelf.Assessment?
    ) async -> PhotoMealDetail {
        PhotoMealDetail.build(for: card, evidence: evidence, assessment: assessment)
    }

    @concurrent
    nonisolated private static func assess(
        _ photos: [PhotoMealShelf.Photo], meals: [PhotoMealShelf.Meal]
    ) async -> PhotoMealShelf.Assessment {
        PhotoMealShelf.assess(photos: photos, meals: meals)
    }

    nonisolated private static func loadMeals(
        for dates: [Date], client: CubbyClient
    ) async throws -> [PhotoMealShelf.Meal] {
        var meals: [PhotoMealShelf.Meal] = []
        for run in PhotoImportManifest.captureRuns(dates) {
            let rows = try await PhotoImportManifest.meals(
                from: run.lowerBound, through: run.upperBound, EntityCatalog[.meal], client: client)
            meals += rows.compactMap { row in
                row.raw.recordValue("date")?.stringValue.map { date in
                    PhotoMealShelf.Meal(
                        id: row.id, title: row.title, day: String(date.prefix(10)),
                        slot: row.raw.recordValue("mealType")?.stringValue,
                        hasPhotos: !row.photographs.isEmpty)
                }
            }
        }
        return meals
    }
}

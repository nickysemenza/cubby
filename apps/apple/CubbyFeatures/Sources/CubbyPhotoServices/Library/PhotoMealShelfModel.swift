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

    @ObservationIgnored private var computed: [Date: [PhotoMealCard]] = [:]
    @ObservationIgnored private var meals: [Date: [PhotoMealShelf.Meal]] = [:]
    /// Photos already on their way to a record, which the match index doesn't know yet.
    @ObservationIgnored private var handedOff: Set<String> = []
    @ObservationIgnored private var visible: [Date] = []
    @ObservationIgnored private var top: Top?
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var isStale = false
    @ObservationIgnored private weak var library: PhotoLibraryStore?
    @ObservationIgnored private weak var matches: PhotoMatchStore?
    @ObservationIgnored private var client: CubbyClient?

    package init() {}

    package func bind(library: PhotoLibraryStore, matches: PhotoMatchStore, client: CubbyClient) {
        self.library = library
        self.matches = matches
        self.client = client
    }

    // MARK: Inputs

    package func show(_ months: [Date]) {
        visible = months
        refresh()
    }

    package func setTop(_ top: Top?) {
        guard self.top != top else { return }
        self.top = top
        publish()
    }

    /// Photos, labels, match results or meals changed.
    package func refresh(rereadingMeals: Bool = false) {
        if rereadingMeals { meals = [:] }
        guard client != nil, !visible.isEmpty else { return }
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
        task?.cancel()
        task = nil
    }

    // MARK: Adding

    package func beginAdding(_ card: PhotoMealCard) -> Bool { adding.insert(card.id).inserted }
    package func endAdding(_ card: PhotoMealCard) { adding.remove(card.id) }

    package func handOff(_ photoIDs: some Sequence<String>) {
        handedOff.formUnion(photoIDs)
        for (month, cards) in computed { computed[month] = Self.open(cards, without: handedOff) }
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
        guard let client, let first = card.photos.first?.creationDate else { return false }
        let meals = try await Self.loadMeals(for: [first], client: client)
        return PhotoMealShelf.cards(
            photos: card.photos.map { .init(item: $0, foodConfidence: 1) }, meals: meals
        ).contains { $0.isNew }
    }

    /// Every photo around `card`'s time and why it was picked or left out.
    package func detail(for card: PhotoMealCard) async -> PhotoMealDetail {
        PhotoMealDetail(
            picked: card.photos.map { .init(item: $0, reason: .picked(meters: nil), food: nil, labels: []) },
            leftOut: [])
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
        for id in wanted {
            // A refresh empties the photo index and fills it again; keep the shelf until it is back.
            guard let month = all.first(where: { $0.id == id }),
                month.items.allSatisfy({ library.asset(for: $0.id) != nil })
            else { continue }
            let food = await Self.foodPhotos(
                month.items, labels: matches.topLabels(for: month.items.lazy.map(\.id)),
                membership: matches.membershipSnapshot, excluding: handedOff
            ).filter {
                // A screenshot of a recipe is food to the classifier, but nobody ate it.
                library.asset(for: $0.item.id)?.mediaSubtypes.contains(.photoScreenshot) == false
            }
            guard !Task.isCancelled else { return }
            if !food.isEmpty, meals[id] == nil {
                do {
                    let loaded = try await Self.loadMeals(
                        for: month.items.compactMap(\.creationDate), client: client)
                    guard !Task.isCancelled else { return }
                    meals[id] = loaded
                } catch {
                    guard !Task.isCancelled, !error.isCancellation else { return }
                    // Without every meal, "nothing recorded then" would be a guess: no shelf.
                    Diagnostics.report(error, context: "photos.shelf.meals")
                    continue
                }
            }
            let cards = food.isEmpty ? [] : await Self.cards(food, meals: meals[id] ?? [])
            guard !Task.isCancelled else { return }
            computed[id] = Self.open(cards, without: handedOff)
            publish()
        }
    }

    /// A shelf appearing or leaving above the screen would shove the photos being looked at, so
    /// that month waits until its start is on screen.
    private func publish() {
        var next = cards
        for (month, cards) in computed {
            let appearsOrLeaves = (next[month] ?? []).isEmpty != cards.isEmpty
            let isAbove = top.map { month > $0.month || (month == $0.month && !$0.showsStart) } ?? false
            if appearsOrLeaves && isAbove { continue }
            next[month] = cards
        }
        if next != cards { cards = next }
        let shown = Set(next.lazy.filter { !$0.value.isEmpty }.map(\.key))
        if shown != months { months = shown }
        matches?.markMealFits(Set(next.values.joined().flatMap(\.photos).map(\.id)))
    }

    private static func open(_ cards: [PhotoMealCard], without handedOff: Set<String>) -> [PhotoMealCard] {
        cards.filter { card in !card.photos.contains { handedOff.contains($0.id) } }
    }

    /// Photos that look like food and were checked against Cubby with no match.
    @concurrent
    nonisolated private static func foodPhotos(
        _ items: [PhotoGridAssetItem], labels: [String: [PhotoLabelScore]],
        membership: PhotoMatchMembership, excluding handedOff: Set<String>
    ) async -> [PhotoMealShelf.Photo] {
        items.compactMap { item in
            guard !handedOff.contains(item.id), membership.candidates[item.id]?.isEmpty == true,
                let labels = labels[item.id],
                let confidence = PhotoFoodGuess.confidence(
                    in: labels.map { .init(identifier: $0.identifier, confidence: $0.confidence) })
            else { return nil }
            return PhotoMealShelf.Photo(item: item, foodConfidence: confidence)
        }
    }

    @concurrent
    nonisolated private static func cards(
        _ photos: [PhotoMealShelf.Photo], meals: [PhotoMealShelf.Meal]
    ) async -> [PhotoMealCard] {
        PhotoMealShelf.cards(photos: photos, meals: meals)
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

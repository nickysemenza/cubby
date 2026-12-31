import CubbyKit
import Foundation

/// The last restaurant answer for each card. An answer stays until a newer search replaces it,
/// so coming back to the app or losing the network never blanks a card that was already named.
nonisolated struct PhotoMealRestaurantResults {
    struct Input: Equatable {
        let card: PhotoMealCard
        let points: [LibraryAssetMetadata.Location]

        /// The same photos, taken at the same place, for the same meal.
        fileprivate func isSameSitting(as other: Input) -> Bool {
            card.destination == other.card.destination && card.photos == other.card.photos
                && card.day == other.card.day && card.slot == other.card.slot && points == other.points
        }
    }

    private struct Entry {
        let input: Input
        let card: PhotoMealCard?
        var isCurrent = true
    }

    private var months: [Date: [Entry]] = [:]

    func cards(in month: Date) -> [PhotoMealCard] { months[month]?.compactMap(\.card) ?? [] }

    func isCurrent(_ input: Input, in month: Date) -> Bool {
        months[month]?.contains { $0.isCurrent && $0.input == input } == true
    }

    /// Search again for everything, showing the earlier answers meanwhile.
    mutating func markStale() {
        for month in months.keys {
            months[month] = months[month]?.map { entry in
                var entry = entry
                entry.isCurrent = false
                return entry
            }
        }
    }

    mutating func record(_ card: PhotoMealCard?, for input: Input, in month: Date) {
        replace(.init(input: input, card: card), in: month)
    }

    /// The search didn't finish. Keep the earlier answer if it is about the same photos and its
    /// charges can still be used.
    mutating func searchFailed(for input: Input, in month: Date, availableCharges: Set<String>) {
        guard let entry = months[month]?.first(where: { $0.input.card.id == input.card.id }) else { return }
        var charges = availableCharges
        if case .linked(_, _, _, _, let saved?) = input.card.destination { charges.insert(saved) }
        let isUsable =
            entry.input.isSameSitting(as: input)
            && entry.card?.restaurant.charges.allSatisfy { charges.contains($0.sourceTransactionRecordId) }
                ?? true
        if !isUsable { months[month]?.removeAll { $0.input.card.id == input.card.id } }
    }

    /// Drops cards that are gone and puts the rest in shelf order.
    mutating func keep(_ inputs: [Input], in month: Date) {
        let entries = Dictionary(
            (months[month] ?? []).map { ($0.input.card.id, $0) }, uniquingKeysWith: { first, _ in first })
        months[month] = inputs.compactMap { entries[$0.card.id] }
    }

    private mutating func replace(_ entry: Entry, in month: Date) {
        var entries = months[month] ?? []
        if let index = entries.firstIndex(where: { $0.input.card.id == entry.input.card.id }) {
            entries[index] = entry
        } else {
            entries.append(entry)
        }
        months[month] = entries
    }
}

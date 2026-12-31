import CubbyKit
import Foundation

/// What stands behind one shelf card: each photo it picked and each one it left out around then,
/// with the reason, so a wrong photo can be understood and corrected.
nonisolated package struct PhotoMealDetail: Equatable, Sendable {
    package enum Reason: Equatable, Sendable {
        /// Fits the meal. The distance is to the middle of the picked photos, `nil` without GPS.
        case picked(meters: Int?)
        /// Food at the right time, taken somewhere else.
        case elsewhere(meters: Int)
        /// Food in the same place, too long before (negative) or after the picked photos.
        case apart(minutes: Int)
        /// Fits another card or recorded meal better.
        case otherMeal(title: String)
        /// Maybe food, but not surely enough.
        case doubtful
        case notFood
        case screenshot
        case inCubby
        /// Vision or the match check hasn't read it yet.
        case unchecked
    }

    package struct Entry: Identifiable, Equatable, Sendable {
        package let item: PhotoGridAssetItem
        package let reason: Reason
        /// Vision's confidence that it shows food, when it sees any.
        package let food: Double?
        /// What Vision sees, best first.
        package let labels: [PhotoLabelScore]

        package var id: String { item.id }

        package init(
            item: PhotoGridAssetItem, reason: Reason, food: Double?, labels: [PhotoLabelScore]
        ) {
            self.item = item
            self.reason = reason
            self.food = food
            self.labels = labels
        }
    }

    /// Oldest first.
    package let picked: [Entry]
    /// Oldest first.
    package let leftOut: [Entry]

    package init(picked: [Entry], leftOut: [Entry]) {
        self.picked = picked
        self.leftOut = leftOut
    }

    /// Include surrounding library photos even when the sitting crosses a grid month boundary.
    static func window(for card: PhotoMealCard) -> ClosedRange<Date>? {
        let context: TimeInterval = 3 * 60 * 60
        let dates = card.photos.compactMap(\.creationDate)
        guard let first = dates.min(), let last = dates.max() else { return nil }
        return first.addingTimeInterval(-context)...last.addingTimeInterval(context)
    }

    static func build(
        for card: PhotoMealCard, evidence: [String: PhotoMealShelf.Evidence],
        assessment: PhotoMealShelf.Assessment?
    ) -> PhotoMealDetail {
        let pickedIDs = Set(card.photos.map(\.id))
        let coordinates = card.photos.compactMap { evidence[$0.id]?.reading.capture.coordinate }
        let middle = center(of: coordinates)
        let picked = card.photos.map { item -> Entry in
            let info = evidence[item.id]
            let meters = middle.flatMap { middle in
                info?.reading.capture.coordinate.map { Int(PhotoMealPlanner.distance($0, middle).rounded()) }
            }
            return info?.entry(reason: .picked(meters: meters))
                ?? .init(item: item, reason: .picked(meters: meters), food: nil, labels: [])
        }
        let window = window(for: card)
        let leftOut = evidence.values.filter {
            !pickedIDs.contains($0.reading.item.id)
                && ($0.reading.item.creationDate.map { window?.contains($0) == true } ?? false)
        }.sorted {
            ($0.reading.item.creationDate ?? .distantPast, $0.reading.item.id)
                < ($1.reading.item.creationDate ?? .distantPast, $1.reading.item.id)
        }.map { info in
            info.entry(reason: assessment?.reason(for: info, beside: card) ?? info.excluded ?? .unchecked)
        }
        return .init(picked: picked, leftOut: leftOut)
    }

    private static func center(of coordinates: [PhotoMealPlanner.Coordinate]) -> PhotoMealPlanner.Coordinate?
    {
        guard !coordinates.isEmpty else { return nil }
        let radians = Double.pi / 180
        let sums = coordinates.reduce(into: (latitude: 0.0, x: 0.0, y: 0.0)) { sums, point in
            sums.latitude += point.latitude
            sums.x += cos(point.longitude * radians)
            sums.y += sin(point.longitude * radians)
        }
        return .init(
            latitude: sums.latitude / Double(coordinates.count), longitude: atan2(sums.y, sums.x) / radians)
    }
}

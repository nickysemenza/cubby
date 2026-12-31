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
        /// Food in the same place, too long before or after the picked photos.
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
}

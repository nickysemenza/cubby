import CubbyKitCore
import Foundation
import Testing

@testable import CubbyDesignSystem

@Suite("EntityCornerBadge")
struct EntityCornerBadgeTests {
    @Test func showsBadgeOverRecordSpecificImagery() {
        #expect(
            EntityCornerBadge.shouldShow(
                entity: .purchase, hasCover: true, imageFailed: false, hasEmoji: false, hasPeople: false
            )
        )
        #expect(
            EntityCornerBadge.shouldShow(
                entity: .project, hasCover: false, imageFailed: false, hasEmoji: true, hasPeople: false
            )
        )
        #expect(
            EntityCornerBadge.shouldShow(
                entity: .ledgerParty, hasCover: false, imageFailed: false, hasEmoji: false, hasPeople: true
            )
        )
        #expect(
            EntityCornerBadge.shouldShow(
                entity: .productCategory, hasCover: false, imageFailed: false, hasEmoji: false,
                hasPeople: false, symbol: .food
            )
        )
    }

    @Test func omitsBadgeWhenFallingBackToBareEntityIcon() {
        #expect(
            !EntityCornerBadge.shouldShow(
                entity: .email, hasCover: false, imageFailed: false, hasEmoji: false, hasPeople: false
            )
        )
        #expect(
            !EntityCornerBadge.shouldShow(
                entity: .purchase, hasCover: false, imageFailed: false, hasEmoji: false,
                hasPeople: false, symbol: entitySymbol(for: .purchase)
            )
        )
        #expect(
            !EntityCornerBadge.shouldShow(
                entity: .purchase, hasCover: true, imageFailed: true, hasEmoji: false,
                hasPeople: false, symbol: entitySymbol(for: .purchase)
            )
        )
        #expect(
            EntityCornerBadge.shouldShow(
                entity: .ledgerParty, hasCover: true, imageFailed: true, hasEmoji: false, hasPeople: true
            )
        )
    }
}

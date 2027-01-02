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

    @Test func scalesBadgeGeometryAcrossMarkSizes() {
        #expect(EntityCornerBadge.badgeSize(for: 16) == 12)
        #expect(EntityCornerBadge.iconSize(for: 16) == 8)
        #expect(EntityCornerBadge.offset(for: 16) == 2)

        #expect(EntityCornerBadge.badgeSize(for: 28) == 14)
        #expect(EntityCornerBadge.iconSize(for: 28) == 10)
        #expect(EntityCornerBadge.offset(for: 28) == 4)

        #expect(EntityCornerBadge.badgeSize(for: 36) == 18)
        #expect(EntityCornerBadge.iconSize(for: 36) == 12)
        #expect(EntityCornerBadge.offset(for: 36) == 4)
    }
}

import CubbyKit
import Foundation
import Testing

@testable import Cubby
@testable import CubbyAppCore
@testable import CubbyRecordWorkflows
@testable import CubbyRecords

@Suite("DetailHeroMedia")
struct DetailHeroMediaTests {
    @Test func disabledCoverModeHidesHeroAndKeepsBorrowedGalleryOwnerNavigation() throws {
        let descriptor = EntityCatalog[.product]
        let raw: JSONValue = [
            "id": "PRD-2345",
            "name": "Synthetic Kettle",
            "displayCover": [
                "image": nil,
                "count": 1,
                "coverMode": "none",
            ],
            "displayImages": [
                [
                    "id": "IMG-9X2K",
                    "url": "https://images.example/borrowed-kettle.jpg",
                    "sourceClass": "subject-evidence",
                    "ownerRef": [
                        "entityKind": "location",
                        "entityId": "LOC-7Q3M",
                    ],
                    "ownerLabel": "Kitchen Counter",
                    "observedAt": "2026-10-01",
                ]
            ],
        ]
        let row = try #require(descriptor.row(from: raw))

        #expect(DetailHeroMedia.heroPhoto(descriptor: descriptor, row: row) == nil)

        let gallery = DetailHeroMedia.gallery(descriptor: descriptor, row: row)
        #expect(gallery.count == 1)
        let photo = try #require(gallery.first)
        #expect(!photo.isCover)
        #expect(photo.isBorrowed)
        #expect(photo.ownerEntity == .location)
        #expect(photo.ownerID == "LOC-7Q3M")
        #expect(photo.ownerLabel == "Kitchen Counter")
        #expect(photo.ownerRoute == .entityDetail(.location, id: "LOC-7Q3M"))
    }
}

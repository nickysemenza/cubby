import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

@Suite("EntityDisplayMedia")
struct EntityDisplayMediaTests {
    @Test func disabledCoverModeNeverRevivesGalleryCoverAndPreservesBorrowedOwnerRef() throws {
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
                    "representations": [
                        "original": "https://images.example/borrowed-kettle.jpg",
                        "transparent": "https://images.example/borrowed-kettle-cutout.png",
                        "preferred": "https://images.example/borrowed-kettle-cutout.png",
                        "preferredKind": "transparent",
                    ],
                    "sourceClass": "subject-evidence",
                    "ownerRef": [
                        "entityKind": "location",
                        "entityId": "LOC-7Q3M",
                    ],
                    "ownerLabel": "Kitchen Counter",
                    "observedAt": "2026-10-01",
                    "captureDeviceLabel": "iPhone 16 Pro",
                ]
            ],
        ]

        let row = try #require(EntityCatalog[.product].row(from: raw))
        #expect(row.imageURL == nil)

        let media = row.displayMedia
        #expect(media.coverMode == .none)
        #expect(media.isCoverDisabled)
        #expect(media.heroImage == nil)
        #expect(media.gallery.count == 1)

        let item = try #require(media.gallery.first)
        #expect(!media.isCover(item))
        #expect(item.owner == EntityRef(entityKind: .location, entityId: "LOC-7Q3M"))
        #expect(item.resolvedOwnerLabel == "Kitchen Counter")
        #expect(!item.isOwn(forSubjectID: row.id))
    }

    @Test func pinnedCoverMarksOnlyMatchingGalleryItemAndRespectsUseOriginal() throws {
        let raw: JSONValue = [
            "id": "PRD-5555",
            "name": "Synthetic Grinder",
            "displayCover": [
                "image": [
                    "id": "IMG-2B2B",
                    "url": "https://images.example/grinder-2.jpg",
                    "representations": [
                        "original": "https://images.example/grinder-2.jpg",
                        "transparent": "https://images.example/grinder-2-cutout.png",
                        "preferred": "https://images.example/grinder-2.jpg",
                        "preferredKind": "original",
                    ],
                    "sourceClass": "own",
                    "pinned": true,
                ],
                "count": 2,
                "coverMode": "pinned",
            ],
            "displayImages": [
                [
                    "id": "IMG-1A1A",
                    "url": "https://images.example/grinder-1.jpg",
                    "sourceClass": "own",
                ],
                [
                    "id": "IMG-2B2B",
                    "url": "https://images.example/grinder-2.jpg",
                    "representations": [
                        "original": "https://images.example/grinder-2.jpg",
                        "transparent": "https://images.example/grinder-2-cutout.png",
                        "preferred": "https://images.example/grinder-2.jpg",
                        "preferredKind": "original",
                    ],
                    "sourceClass": "own",
                    "pinned": true,
                ],
            ],
        ]

        let row = try #require(EntityCatalog[.product].row(from: raw))
        #expect(row.imageURL == URL(string: "https://images.example/grinder-2.jpg"))

        let media = row.displayMedia
        #expect(media.coverMode == .pinned)
        #expect(media.heroImage?.id == ImageCode("IMG-2B2B"))
        try #require(media.gallery.count == 2)
        #expect(!media.isCover(media.gallery[0]))
        #expect(media.isCover(media.gallery[1]))
        #expect(media.gallery[1].prefersOriginalOverCutout)
        #expect(
            media.gallery[1].resolvedURL(surface: .hero, entityKind: .product)
                == URL(string: "https://images.example/grinder-2.jpg"))
    }

    @Test func containFitMatchesSharedSchemaEntityPolicy() {
        let containEntities: [EntityKey] = [
            .product,
            .ingredient,
            .device,
            .cookbook,
            .inventory,
            .vendor,
            .purchase,
            .expense,
            .shopOrder,
            .shipment,
            .financialTransaction,
            .sourceTransactionRecord,
        ]
        for kind in containEntities {
            #expect(DisplayMediaRepresentation.prefersContainFit(entityKind: kind))
        }
        #expect(!DisplayMediaRepresentation.prefersContainFit(entityKind: .location))
        #expect(!DisplayMediaRepresentation.prefersContainFit(entityKind: .meal))
        #expect(DisplayMediaRepresentation.prefersContainFit(entityKind: .location, purpose: "label"))
        #expect(DisplayMediaRepresentation.prefersContainFit(entityKind: .location, source: "screenshot"))
    }
}

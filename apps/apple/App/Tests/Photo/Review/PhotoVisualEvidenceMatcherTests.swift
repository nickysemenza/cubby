import CubbyKit
import Foundation
import Testing

@testable import Cubby
@testable import CubbyAppCore
@testable import CubbyPhotoServices

struct PhotoVisualEvidenceMatcherTests {
    private func field(_ value: JSONValue) -> JSONValue {
        [
            "current": ["assignment": .null, "controls": ["kind": "readonly", "reason": "computed"]],
            "result": [
                "kind": "live",
                "decision": [
                    "outcome": ["kind": "value", "value": value], "provenance": ["kind": "computed"],
                ],
            ],
        ]
    }

    @Test func choosesOnlyAClearBoundedVisualWinner() throws {
        let winner = try #require(
            PhotoVisualEvidenceMatcher.clearWinner([
                ("planting-new-garden-entry:PLT-CJK7", 0.41),
                ("planting-new-garden-entry:PLT-OTHER", 0.72),
            ]))

        #expect(winner.0 == "planting-new-garden-entry:PLT-CJK7")
        #expect(winner.1 == 0.41)
    }

    @Test func similarityIsContinuousBetweenTheDistanceBounds() {
        #expect(PhotoVisualEvidenceMatcher.similarity(distance: 0.2) == 1)
        #expect(PhotoVisualEvidenceMatcher.similarity(distance: 0.4) == 1)
        #expect(abs(PhotoVisualEvidenceMatcher.similarity(distance: 0.7) - 0.5) < 0.0001)
        #expect(PhotoVisualEvidenceMatcher.similarity(distance: 1.0) == 0)
        #expect(PhotoVisualEvidenceMatcher.similarity(distance: .infinity) == 0)
    }

    /// `newest` sorts by the attachment's own timestamp; attachments without one follow in
    /// declared order, never `Set` order.
    @Test func newestOrderingUsesAttachmentTimestampsThenDeclaredOrder() {
        let attachments: [JSONValue] = [
            ["fields": ["url": field("https://gallery.example/undated-a.jpg")]],
            [
                "createdAt": "2026-01-01T00:00:00Z",
                "fields": ["url": field("https://gallery.example/old.jpg")],
            ],
            [
                "createdAt": "2026-03-01T00:00:00Z",
                "fields": ["url": field("https://gallery.example/new.jpg")],
            ],
            ["fields": ["url": field("https://gallery.example/undated-b.jpg")]],
        ]

        #expect(
            PhotoVisualEvidenceMatcher.ordered(attachments, by: .newest).map(\.lastPathComponent) == [
                "new.jpg", "old.jpg", "undated-a.jpg", "undated-b.jpg",
            ])
        #expect(
            PhotoVisualEvidenceMatcher.ordered(attachments, by: .declared).map(\.lastPathComponent) == [
                "undated-a.jpg", "old.jpg", "new.jpg", "undated-b.jpg",
            ])
    }

    @Test func abstainsWhenVisualCandidatesAreTooCloseOrTooFar() {
        #expect(
            PhotoVisualEvidenceMatcher.clearWinner([
                ("PLT-A", 0.41),
                ("PLT-B", 0.49),
            ]) == nil)
        #expect(PhotoVisualEvidenceMatcher.clearWinner([("PLT-A", 0.8)]) == nil)
    }

    @Test func ownImageEvidenceKeepsItemAndCoverPhotosButNotLabelsOrPackaging() {
        let row = EntityRow(
            id: "PRD-1", title: "Jar", subtitle: nil, imageURL: nil,
            raw: [
                "attachments": [
                    [
                        "role": "attachment", "purpose": "item", "status": "UPLOADED",
                        "fields": ["url": field("https://gallery.example/item.jpg")],
                    ],
                    [
                        "role": "attachment", "purpose": "packaging", "status": "UPLOADED",
                        "fields": ["url": field("https://gallery.example/dustbag.jpg")],
                    ],
                    [
                        "role": "attachment", "purpose": "label", "status": "UPLOADED",
                        "fields": ["url": field("https://gallery.example/label.jpg")],
                    ],
                    [
                        "role": "cover", "status": "UPLOADED",
                        "fields": ["url": field("https://cover.example/c.jpg")],
                    ],
                    [
                        "role": "attachment", "status": "PENDING",
                        "fields": ["url": field("https://p.example/x.jpg")],
                    ],
                ]
            ])

        #expect(
            PhotoVisualEvidenceMatcher.ownImageURLs(in: row) == [
                URL(string: "https://gallery.example/item.jpg")!,
                URL(string: "https://cover.example/c.jpg")!,
            ])
    }

    @Test func visualEvidenceUsesOnlyUploadedDirectAttachments() throws {
        let row = EntityRow(
            id: "MEA-1", title: "Dinner", subtitle: nil,
            imageURL: URL(string: "https://borrowed.example/recipe.jpg"),
            raw: [
                "displayImages": [["url": "https://borrowed.example/recipe.jpg"]],
                "attachments": [
                    [
                        "role": "cover", "status": "UPLOADED",
                        "fields": ["url": field("https://cover.example/should-not-match.jpg")],
                    ],
                    [
                        "role": "attachment", "status": "PENDING",
                        "fields": ["url": field("https://pending.example/should-not-match.jpg")],
                    ],
                    [
                        "role": "attachment", "status": "UPLOADED",
                        "fields": ["url": field("https://gallery.example/direct.jpg")],
                    ],
                ],
            ])

        #expect(
            PhotoVisualEvidenceMatcher.directGalleryURLs(in: row)
                == [URL(string: "https://gallery.example/direct.jpg")!])
    }
    @Test func unavailableAndEmptyImageResultsNeverReviveStaleURLs() {
        let missing: JSONValue = ["result": ["kind": "missing"]]
        let empty: JSONValue = [
            "result": ["kind": "live", "decision": ["outcome": ["kind": "empty", "reason": "unset"]]]
        ]
        let row = EntityRow(
            id: "PRD-1", title: "Synthetic jar", subtitle: nil, imageURL: nil,
            raw: [
                "attachments": [
                    [
                        "role": "attachment", "status": "UPLOADED",
                        "url": "https://stale.example/missing.jpg", "fields": ["url": missing],
                    ],
                    [
                        "role": "cover", "status": "UPLOADED", "url": "https://stale.example/empty.jpg",
                        "fields": ["url": empty],
                    ],
                ]
            ])
        #expect(PhotoVisualEvidenceMatcher.ownImageURLs(in: row).isEmpty)
        #expect(PhotoVisualEvidenceMatcher.directGalleryURLs(in: row).isEmpty)
    }

}

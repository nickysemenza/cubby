import CubbyKit
import Testing

@testable import Cubby
@testable import CubbyAppCore
@testable import CubbyPhotoServices

@MainActor
@Suite("Photo destination options")
struct PhotoDestinationOptionTests {
    @Test func rowsHaveManifestIdentityAndRouteSpecificTitles() throws {
        let createRoute = try #require(
            PhotoImportCatalog.ingressRoutes.first { $0.id == "recipe-new-meal" })
        let selfRoute = try #require(
            PhotoImportCatalog.ingressRoutes.first { $0.id == "meal-self" })
        let descriptor = EntityCatalog[.meal]
        let create = PhotoDestinationOption(route: createRoute, descriptor: descriptor)
        let existing = PhotoDestinationOption(route: selfRoute, descriptor: descriptor)

        #expect(create.id != existing.id)
        #expect(create.menuTitle == "New Meal from Recipe")
        #expect(
            create.menuTitle(
                for: EntityRow(
                    id: "RCP-ABCD", title: "Soup", subtitle: nil, imageURL: nil,
                    raw: .object([:]))) == "Create Meal for RCP-ABCD")
        #expect(existing.title == "Meals")
    }

    /// A `createSelf` option is never one of the route-picker's menu rows (see
    /// `PhotoImportManifest.destinationOptions`), but the "New <entity>" row still reuses
    /// `menuTitle` for its label, so the exhaustive `.createSelf` case must read naturally there.
    @Test func createSelfOptionHasANewRecordMenuTitle() throws {
        let route = try #require(PhotoImportCatalog.ingressRoutes.first { $0.id == "task-new" })
        let option = PhotoDestinationOption(route: route, descriptor: EntityCatalog[.task])

        #expect(option.menuTitle == "New Task")
    }

    @Test func everyMoveMenuRouteHasADistinctTitle() {
        let manifest = makeManifest(items: [])
        let titles = manifest.destinationOptions.map(\.menuTitle)

        #expect(Set(titles).count == titles.count)
    }

    @Test func existingRelatedRouteFindsItsManifestDeclaredCreateAlternative() throws {
        let manifest = makeManifest(items: [])
        let existing = try #require(
            manifest.destinationOptions.first { $0.id == "planting-garden-entry" })

        #expect(manifest.createAlternative(for: existing)?.id == "planting-new-garden-entry")
    }

    @Test func sourceTypesExplainTheManifestPrimaryOutcome() throws {
        let manifest = makeManifest(items: [])
        let planting = try #require(manifest.sourceTypeOptions.first { $0.source == .planting })
        let gardenEntry = try #require(
            manifest.sourceTypeOptions.first { $0.source == .gardenEntry })

        let entry = EntityCatalog[.gardenEntry].singular
        #expect(planting.outcomeDescription == "Choose an existing or new \(entry)")
        #expect(gardenEntry.outcomeDescription == "Attaches to an existing \(entry)")
    }

    @Test func selectingPlantingCarriesItsRecordIntoTheRoutePickerDestination() throws {
        let manifest = makeManifest(items: [])
        let planting = try #require(manifest.sourceTypeOptions.first { $0.source == .planting })
        let curryLeaf = EntityRow(
            id: "PLT-CJK7", title: "curry leaf", subtitle: nil, imageURL: nil,
            raw: .object(["id": .string("PLT-CJK7")]))

        #expect(
            PhotoImportNavigationDestination.sourceSelection(
                type: planting, row: curryLeaf)
                == .routePicker(source: .planting, row: curryLeaf))
    }
}

@Suite("Attach picker matching")
struct PhotoAttachMatchTests {
    private let target = "TSK-AAAA"
    private let macUpload = ImageCode("IMG-MACC")
    private let otherImage = ImageCode("IMG-OTHR")

    @Test func macUploadUsesTheLiveAttachmentAndExactBytes() throws {
        let hash = try PerceptualHash64(hex: "cafecafecafecafe")
        let index = try HashIndex(entries: [
            ImageHashEntry(id: macUpload, perceptualHash: hash, width: 1000, height: 500)
        ])
        let candidates = index.candidates(for: HashQuery(perceptualHash: hash, aspectRatio: 2))
        #expect(candidates.map(\.id) == [macUpload])
        let attachments: [ImageCode: PhotoAttachMatch.Identity] = [macUpload: .init(sha256: "file-digest")]

        let sameFile = PhotoAttachMatch.resolve(
            sha256: "file-digest", cloudKey: nil, candidates: candidates, attachments: attachments,
            indexedOwners: [:], target: target, details: [:])
        #expect(sameFile.onTarget == .sameBytes)
        #expect(sameFile.isAlreadyAttached)

        let reencoded = PhotoAttachMatch.resolve(
            sha256: "reencoded-digest", cloudKey: nil, candidates: candidates, attachments: attachments,
            indexedOwners: [:], target: target, details: [:])
        #expect(reencoded.onTarget == .likely)
        #expect(!reencoded.isAlreadyAttached)
    }

    @Test func theCurrentAttachmentCanMatchBeforeTheHashIndexHasIt() {
        let match = PhotoAttachMatch.resolve(
            sha256: "same-file", cloudKey: nil, candidates: [],
            attachments: [macUpload: .init(sha256: "same-file")],
            indexedOwners: [:], target: target, details: [:])
        #expect(match.onTarget == .sameBytes)
        #expect(match.isAlreadyAttached)
    }

    @Test func anotherRecordsExactMatchDoesNotHideThisRecordsPossibleMatch() {
        let candidates = [
            DedupCandidate(id: otherImage, basis: .content, confidence: .strong, distance: 0),
            DedupCandidate(id: macUpload, basis: .source, confidence: .possible, distance: 5),
        ]
        for order in [candidates, Array(candidates.reversed())] {
            let match = PhotoAttachMatch.resolve(
                sha256: "other-digest", cloudKey: nil, candidates: order,
                attachments: [macUpload: .init()], indexedOwners: [otherImage.rawValue: ["TSK-BBBB"]],
                target: target, details: [otherImage: .init(sha256: "other-digest")])
            #expect(match.onTarget == .possible)
            #expect(match.elsewhere == .sameBytes)
            #expect(!match.isAlreadyAttached)
        }
    }

    @Test func importCloudIdentityAndMissingMetadataNeverImplyIdenticalBytes() {
        let cloud = PhotoAttachMatch.resolve(
            sha256: nil, cloudKey: "cloud-key", candidates: [], attachments: [macUpload: .init()],
            indexedOwners: [:], target: target, details: [macUpload: .init(importedCloudKeys: ["cloud-key"])])
        #expect(cloud.onTarget == .samePhotosAsset)
        #expect(!cloud.isAlreadyAttached)

        let candidate = DedupCandidate(id: macUpload, basis: .source, confidence: .strong, distance: 0)
        let offline = PhotoAttachMatch.resolve(
            sha256: nil, cloudKey: nil, candidates: [candidate], attachments: nil,
            indexedOwners: [macUpload.rawValue: [target]], target: target, details: [:])
        #expect(offline.onTarget == .likely)
        #expect(!offline.isAlreadyAttached)
    }

    @Test func currentEmptyAttachmentListOverridesAnOldIndexOwner() {
        let match = PhotoAttachMatch.resolve(
            sha256: "file-digest", cloudKey: nil, candidates: [], attachments: [:],
            indexedOwners: [macUpload.rawValue: [target]], target: target,
            details: [macUpload: .init(sha256: "file-digest")])
        #expect(match.onTarget == nil)
        #expect(match.withoutOwner == .sameBytes)
        #expect(!match.isAlreadyAttached)
    }
}

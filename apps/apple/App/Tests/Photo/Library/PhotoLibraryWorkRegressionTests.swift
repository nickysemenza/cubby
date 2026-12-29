import CubbyKit
import Foundation
import Testing

@testable import CubbyPhotoServices

@MainActor
@Suite("Photo library work regressions", .timeLimit(.minutes(1)))
struct PhotoLibraryWorkRegressionTests {
    @Test func classificationReplansWhenTheLibraryPublishesDuringAnActivePass() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let day = Date(timeIntervalSince1970: 1_700_000_000)
        let first = PhotoSweepScheduler.Candidate(localIdentifier: "first", creationDate: day, monthID: day)
        let later = PhotoSweepScheduler.Candidate(localIdentifier: "later", creationDate: day, monthID: day)
        var candidates = [first]
        var started: [String] = []
        var libraryPublished: () -> Void = {}
        let sweep = PhotoClassificationSweep(
            analysisStore: store, window: .all, thermal: NominalThermal(), power: NormalPower(),
            candidateProvider: { candidates },
            classify: { candidate in
                started.append(candidate.localIdentifier)
                if candidate.localIdentifier == first.localIdentifier {
                    candidates.append(later)
                    libraryPublished()
                }
                return PhotoClassificationSweep.Outcome(categories: ["home"], topLabels: [], classifyMs: 1)
            })
        libraryPublished = { [weak sweep] in sweep?.reconcile() }

        sweep.setActive(true)
        await sweep.idle()

        #expect(started == ["first", "later"])
        let classified = try await store.classifiedLocalIdentifiers(
            classifyVersion: PhotoClassificationSweep.classifyVersion)
        #expect(classified == ["first", "later"])
    }

    @Test func sightingDoesNotSendWhenAnEditInvalidatesTheMatchDuringCloudLookup() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let candidate = LibraryMetadataSync.Candidate(
            localIdentifier: "fixture", imageID: ImageCode("IMG-0001"), hashDistance: 0, aspectGate: false)
        var isCurrent = true
        var sends = 0
        let sync = LibraryMetadataSync(
            analysisStore: store, host: "photos.example.invalid", installationID: "fixture-installation",
            isSignedIn: true, thermal: NominalThermal(), power: NormalPower(),
            candidateProvider: { [candidate] },
            factsProvider: { SightingFacts(localIdentifier: $0) },
            cloudIdentifierProvider: { _ in
                isCurrent = false
                return nil
            },
            isCurrentCandidate: { _ in isCurrent },
            deviceShortcodeProvider: { "DEV-0001" },
            sendPage: { _ in sends += 1 })

        sync.reconcile()
        await sync.idle()

        #expect(!isCurrent)
        #expect(sends == 0)
        let acknowledged = try await store.librarySightingsSent(
            host: "photos.example.invalid", version: LibraryMetadataSync.version)
        #expect(acknowledged.isEmpty)
    }
}

private struct NominalThermal: PhotoThermalSource {
    let thermalState = ProcessInfo.ThermalState.nominal
}

private struct NormalPower: PhotoPowerSource {
    let isLowPowerModeEnabled = false
}

private struct SightingFacts: LibraryAssetFacts {
    let localIdentifier: String
    let originalFilename: String? = nil
    let creationDate: Date? = nil
    let addedDate: Date? = nil
    let modificationDate: Date? = nil
    let location: LibraryAssetMetadata.Location? = nil
    let sourceType = ImageSightingSourceType.userLibrary
    let mediaSubtypes: [String] = []
    let hasAdjustments = false
    let isFavorite = false
    let pixelWidth = 100
    let pixelHeight = 100
    let burstIdentifier: String? = nil
    let camera: LibraryAssetMetadata.Camera? = nil
    let captureTimeZoneOffsetMinutes: Int? = nil
}

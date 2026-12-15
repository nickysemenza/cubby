import CubbyKit
import Foundation
import Synchronization
import Testing

@testable import Cubby
@testable import CubbyAppCore
@testable import CubbyPhotoServices

private struct TestFacts: LibraryAssetFacts {
    var localIdentifier: String
    var originalFilename: String? = "IMG_0001.HEIC"
    var creationDate: Date? = Date(timeIntervalSince1970: 1_700_000_000)
    var addedDate: Date? = Date(timeIntervalSince1970: 1_700_000_100)
    var modificationDate: Date? = Date(timeIntervalSince1970: 1_700_000_200)
    var location: LibraryAssetMetadata.Location?
    var sourceType: ImageSightingSourceType = .userLibrary
    var mediaSubtypes: [String] = []
    var hasAdjustments: Bool = false
    var isFavorite: Bool = false
    var pixelWidth: Int = 3024
    var pixelHeight: Int = 4032
    var burstIdentifier: String?
    var camera: LibraryAssetMetadata.Camera?
    var captureTimeZoneOffsetMinutes: Int?
}

private struct StubThermalSource: PhotoThermalSource {
    let state: ProcessInfo.ThermalState
    var thermalState: ProcessInfo.ThermalState { state }
}

private struct StubPowerSource: PhotoPowerSource {
    let lowPower: Bool
    var isLowPowerModeEnabled: Bool { lowPower }
}

@MainActor
@Suite("LibraryMetadataSync", .timeLimit(.minutes(1)))
struct LibraryMetadataSyncTests {
    private func candidate(_ id: String, imageID: String = "IMG-0001") -> LibraryMetadataSync.Candidate {
        LibraryMetadataSync.Candidate(
            localIdentifier: id, imageID: ImageCode(imageID), hashDistance: 1, aspectGate: false)
    }

    private func makeSync(
        analysisStore: PhotoAnalysisStore,
        candidates: [LibraryMetadataSync.Candidate],
        isParticipating: Bool = true,
        isSignedIn: Bool = true,
        thermal: any PhotoThermalSource = StubThermalSource(state: .nominal),
        power: any PhotoPowerSource = StubPowerSource(lowPower: false),
        deviceShortcode: DeviceShortcode? = "DEV-0001",
        send: @escaping @MainActor (ImageSightingRecordItem) async throws -> Void
    ) -> LibraryMetadataSync {
        LibraryMetadataSync(
            analysisStore: analysisStore, host: "cubby.example", installationID: "installation-1",
            isParticipating: isParticipating, isSignedIn: isSignedIn, thermal: thermal, power: power,
            candidateProvider: { candidates },
            factsProvider: { localIdentifier in TestFacts(localIdentifier: localIdentifier) },
            deviceShortcodeProvider: { deviceShortcode },
            sendPage: { inputs in
                for input in inputs { try await send(input) }
            })
    }

    // MARK: - Gating

    @Test func shouldRunRequiresEveryGate() {
        #expect(
            LibraryMetadataSync.shouldRun(
                isSceneActive: true, isSignedIn: true, isParticipating: true, thermalState: .nominal,
                isLowPowerModeEnabled: false))
        #expect(
            !LibraryMetadataSync.shouldRun(
                isSceneActive: false, isSignedIn: true, isParticipating: true, thermalState: .nominal,
                isLowPowerModeEnabled: false))
        #expect(
            !LibraryMetadataSync.shouldRun(
                isSceneActive: true, isSignedIn: false, isParticipating: true, thermalState: .nominal,
                isLowPowerModeEnabled: false))
        #expect(
            !LibraryMetadataSync.shouldRun(
                isSceneActive: true, isSignedIn: true, isParticipating: false, thermalState: .nominal,
                isLowPowerModeEnabled: false))
        #expect(
            !LibraryMetadataSync.shouldRun(
                isSceneActive: true, isSignedIn: true, isParticipating: true, thermalState: .serious,
                isLowPowerModeEnabled: false))
        #expect(
            !LibraryMetadataSync.shouldRun(
                isSceneActive: true, isSignedIn: true, isParticipating: true, thermalState: .nominal,
                isLowPowerModeEnabled: true))
    }

    /// A BGProcessingTask runs with the scene inactive: only that gate is bypassed, never sign-in,
    /// the Automatic work switch, or the thermal/low-power gates.
    @Test func backgroundExecutionBypassesOnlySceneGate() {
        func run(
            scene: Bool = false, signedIn: Bool = true, participating: Bool = true,
            thermal: ProcessInfo.ThermalState = .nominal, lowPower: Bool = false
        ) -> Bool {
            LibraryMetadataSync.shouldRun(
                isSceneActive: scene, isSignedIn: signedIn, isParticipating: participating,
                thermalState: thermal, isLowPowerModeEnabled: lowPower, isBackgroundExecution: true)
        }
        #expect(run())
        #expect(!run(signedIn: false))
        #expect(!run(participating: false))
        #expect(!run(thermal: .serious))
        #expect(!run(lowPower: true))
    }

    @Test func backgroundRunSendsWhileSceneInactive() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let sent = Mutex<Int>(0)
        let sync = makeSync(
            analysisStore: store, candidates: [candidate("a"), candidate("b")],
            send: { _ in sent.withLock { $0 += 1 } })
        sync.setSceneActive(false)
        #expect(!sync.isRunning)
        await sync.runInBackground()
        #expect(sent.withLock { $0 } == 2)
        #expect(!sync.isRunning)
    }

    @Test func endingBackgroundRunStopsAnInFlightRunWithoutUserCancel() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let sends = Gate()
        let sync = makeSync(
            analysisStore: store, candidates: [candidate("a")],
            send: { _ in try await sends.pass() })
        sync.setSceneActive(false)
        let worker = Task.immediate { await sync.runInBackground() }
        #expect(sync.isRunning)
        sync.setBackgroundExecution(false)
        await worker.value
        #expect(!sync.isRunning)
    }

    /// Participation off means `reconcile()` never starts a run at all — no send is ever attempted,
    /// not merely throttled.
    @Test func participationOffNeverStartsARun() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let sent = Mutex<Int>(0)
        let sync = makeSync(
            analysisStore: store, candidates: [candidate("a"), candidate("b")],
            isParticipating: false,
            send: { _ in sent.withLock { $0 += 1 } })
        sync.reconcile()
        #expect(!sync.isRunning)
        #expect(sync.runTask == nil)
        #expect(sent.withLock { $0 } == 0)
    }

    /// Same for a signed-out install — sightings need a session to write with.
    @Test func signedOutNeverStartsARun() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let sent = Mutex<Int>(0)
        let sync = makeSync(
            analysisStore: store, candidates: [candidate("a")], isSignedIn: false,
            send: { _ in sent.withLock { $0 += 1 } })
        sync.reconcile()
        #expect(sync.runTask == nil)
        #expect(sent.withLock { $0 } == 0)
    }

    /// No `Device` shortcode yet (the row hasn't registered): the run exits without sending
    /// anything rather than sending a sighting with a garbage `deviceId`.
    @Test func noDeviceShortcodeYetSendsNothing() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let sent = Mutex<Int>(0)
        let sync = makeSync(
            analysisStore: store, candidates: [candidate("a")], deviceShortcode: nil,
            send: { _ in sent.withLock { $0 += 1 } })
        sync.reconcile()
        await sync.idle()
        #expect(sent.withLock { $0 } == 0)
    }

    // MARK: - Bounded bulk pages

    @Test func bulkPagesAreBoundedAndSerialized() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let candidates = (0..<120).map { candidate("asset-\($0)", imageID: "IMG-\($0)") }
        let inFlight = Mutex<Int>(0)
        let maxObserved = Mutex<Int>(0)
        let sizes = Mutex<[Int]>([])
        let pages = Gate()
        let sync = LibraryMetadataSync(
            analysisStore: store, host: "cubby.example", installationID: "installation-1",
            isParticipating: true, isSignedIn: true,
            thermal: StubThermalSource(state: .nominal), power: StubPowerSource(lowPower: false),
            candidateProvider: { candidates },
            factsProvider: { TestFacts(localIdentifier: $0) },
            deviceShortcodeProvider: { "DEV-0001" },
            sendPage: { page in
                sizes.withLock { $0.append(page.count) }
                let current = inFlight.withLock { count -> Int in
                    count += 1
                    return count
                }
                maxObserved.withLock { $0 = max($0, current) }
                await pages.hold()
                inFlight.withLock { $0 -= 1 }
            })
        sync.reconcile()
        for page in 1...3 {
            await pages.arrivals(page)
            #expect(inFlight.withLock { $0 } == 1)
            #expect(
                try await store.librarySightingsSent(
                    host: "cubby.example", version: LibraryMetadataSync.version
                ).count == (page - 1) * 50)
            pages.release()
        }
        await sync.idle()
        #expect(maxObserved.withLock { $0 } == 1)
        #expect(sizes.withLock { $0 } == [50, 50, 20])
        #expect(
            try await store.librarySightingsSent(
                host: "cubby.example", version: LibraryMetadataSync.version
            ).count == 120)
        sync.reconcile()
        await sync.idle()
        #expect(sizes.withLock { $0 } == [50, 50, 20])
    }

    @Test func failedPageIsUnmarkedAndRetried() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let candidates = (0..<2).map { candidate("asset-\($0)", imageID: "IMG-\($0)") }
        let attempts = Mutex<Int>(0)
        let sync = LibraryMetadataSync(
            analysisStore: store, host: "cubby.example", installationID: "installation-1",
            isParticipating: true, isSignedIn: true,
            thermal: StubThermalSource(state: .nominal), power: StubPowerSource(lowPower: false),
            candidateProvider: { candidates },
            factsProvider: { TestFacts(localIdentifier: $0) },
            deviceShortcodeProvider: { "DEV-0001" },
            sendPage: { page in
                #expect(page.count == 2)
                let attempt = attempts.withLock { value -> Int in
                    value += 1; return value
                }
                if attempt == 1 { throw NSError(domain: "synthetic", code: 1) }
            })
        sync.reconcile()
        await sync.idle()
        #expect(
            try await !store.librarySightingSent(
                host: "cubby.example", localIdentifier: "asset-0", imageId: "IMG-0",
                version: LibraryMetadataSync.version,
                modificationDate: Date(timeIntervalSince1970: 1_700_000_200)))
        sync.reconcile()
        await sync.idle()
        #expect(attempts.withLock { $0 } == 2)
        #expect(
            try await store.librarySightingSent(
                host: "cubby.example", localIdentifier: "asset-0", imageId: "IMG-0",
                version: LibraryMetadataSync.version,
                modificationDate: Date(timeIntervalSince1970: 1_700_000_200)))
    }

    // MARK: - Cancellation mid-run

    @Test func cancelStopsBeforeEveryCandidateSends() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let candidates = (0..<120).map { candidate("asset-\($0)", imageID: "IMG-\($0)") }
        let sentCount = Mutex<Int>(0)
        let pages = Gate()
        let sync = LibraryMetadataSync(
            analysisStore: store, host: "cubby.example", installationID: "installation-1",
            isParticipating: true, isSignedIn: true,
            thermal: StubThermalSource(state: .nominal), power: StubPowerSource(lowPower: false),
            candidateProvider: { candidates },
            factsProvider: { TestFacts(localIdentifier: $0) },
            deviceShortcodeProvider: { "DEV-0001" },
            sendPage: { page in
                sentCount.withLock { $0 += page.count }
                // A send in flight finishes even when its run is cancelled.
                await pages.hold()
            })
        sync.reconcile()
        await pages.arrivals(1)
        #expect(sentCount.withLock { $0 } == 50)
        let run = sync.runTask
        sync.cancel()
        #expect(!sync.isRunning)
        pages.open()
        await run?.waitUnlessCancelled()
        #expect(sentCount.withLock { $0 } == 50)
    }

    // MARK: - Send-once + resend on modificationDate change

    @Test func aSuccessfulSendMarksTheStoreSoALaterRunSkipsIt() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let sentInputs = Mutex<[ImageSightingRecordItem]>([])
        let sync = makeSync(
            analysisStore: store, candidates: [candidate("asset-1", imageID: "IMG-1")],
            send: { input in sentInputs.withLock { $0.append(input) } })
        sync.reconcile()
        await sync.idle()
        #expect(sentInputs.withLock { $0 }.count == 1)

        let alreadySent = try await store.librarySightingSent(
            host: "cubby.example", localIdentifier: "asset-1", imageId: "IMG-1",
            version: LibraryMetadataSync.version,
            modificationDate: Date(timeIntervalSince1970: 1_700_000_200))
        #expect(alreadySent)

        // A re-plan with the same candidate set must not resend it.
        sync.reconcile()
        await sync.idle()
        #expect(sentInputs.withLock { $0 }.count == 1)
    }

    // MARK: - Pre-filtering already-sent candidates (A1b)

    /// `totalCount` must reflect only the candidates this pass will actually attempt — a candidate
    /// already recorded for its current `modificationDate` is dropped before `totalCount` is set,
    /// not merely skipped while still counted, or a mostly-synced library reads "0 of N" forever.
    @Test func alreadySentCandidatesAreExcludedFromTheTotal() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        try await store.markLibrarySightingSent(
            host: "cubby.example", localIdentifier: "asset-a", imageId: "IMG-A",
            version: LibraryMetadataSync.version,
            modificationDate: Date(timeIntervalSince1970: 1_700_000_200), cloudIdentifier: nil)
        let sentInputs = Mutex<[ImageSightingRecordItem]>([])
        let sync = makeSync(
            analysisStore: store,
            candidates: [candidate("asset-a", imageID: "IMG-A"), candidate("asset-b", imageID: "IMG-B")],
            send: { input in sentInputs.withLock { $0.append(input) } })
        sync.reconcile()
        await sync.idle()
        #expect(
            sentInputs.withLock { $0 }.map { $0.localIdentifier.valueIfPresent.flatMap { $0 } ?? "" } == [
                "asset-b"
            ])
        #expect(sync.totalCount == 1)
    }

    // MARK: - Processed vs sent (A1c)

    /// A send failure still finishes the candidate — `processedCount` must reach `totalCount` even
    /// though `sentCount` stays at 0, or the progress bar stalls on every failure instead of
    /// advancing past it.
    @Test func sendFailuresStillAdvanceProgress() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let candidates = (0..<5).map { candidate("asset-\($0)", imageID: "IMG-\($0)") }
        let sync = makeSync(
            analysisStore: store, candidates: candidates,
            send: { _ in throw URLError(.badServerResponse) })
        sync.reconcile()
        await sync.idle()
        #expect(sync.totalCount == 5)
        #expect(sync.processedCount == sync.totalCount)
        #expect(sync.sentCount == 0)
    }

    // MARK: - Replan instead of restart (A1a/A3)

    /// `reconcile()` called mid-run must not cancel the run: the current pass finishes, then
    /// `run(token:)` re-plans exactly once. Every original candidate is sent, and a candidate
    /// appended during the first pass (mirroring `PhotosRootView`'s `matches.revision` observer
    /// firing again mid-scan) is picked up by the replanned pass — never dropped, never resent.
    @Test func reconcileDuringARunFinishesThePassThenReplansOnce() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let candidatesBox = Mutex<[LibraryMetadataSync.Candidate]>([
            candidate("asset-0", imageID: "IMG-0"), candidate("asset-1", imageID: "IMG-1"),
        ])
        let sentIdentifiers = Mutex<[String]>([])
        let pages = Gate()
        let sync = LibraryMetadataSync(
            analysisStore: store, host: "cubby.example", installationID: "installation-1",
            isParticipating: true, isSignedIn: true,
            thermal: StubThermalSource(state: .nominal), power: StubPowerSource(lowPower: false),
            candidateProvider: { candidatesBox.withLock { $0 } },
            factsProvider: { localIdentifier in TestFacts(localIdentifier: localIdentifier) },
            deviceShortcodeProvider: { "DEV-0001" },
            sendPage: { inputs in
                sentIdentifiers.withLock {
                    $0.append(
                        contentsOf: inputs.map { $0.localIdentifier.valueIfPresent.flatMap { $0 } ?? "" })
                }
                // Holds the first pass open while the test appends a candidate and calls
                // `reconcile()` with `runTask` still in flight.
                await pages.hold()
            })
        sync.reconcile()
        await pages.arrivals(1)
        candidatesBox.withLock { $0.append(candidate("asset-2", imageID: "IMG-2")) }
        sync.reconcile()
        pages.open()
        await sync.idle()
        let sent = sentIdentifiers.withLock { $0 }
        #expect(Set(sent) == Set(["asset-0", "asset-1", "asset-2"]))
        #expect(sent.count == 3)
    }

    // MARK: - Stable startedAt (A1d)

    @Test func startedAtIsStableAcrossReads() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let sends = Gate()
        let sync = makeSync(
            analysisStore: store, candidates: [candidate("asset-1", imageID: "IMG-1")],
            send: { _ in await sends.hold() })
        #expect(sync.startedAt == nil)
        sync.reconcile()
        let first = sync.startedAt
        #expect(first != nil)
        await sends.arrivals(1)
        // Re-reading mid-run must return the exact same instant, not a freshly computed `.now`.
        #expect(sync.startedAt == first)
        sends.open()
        await sync.idle()
        #expect(sync.startedAt == nil)
    }

    // MARK: - Sticky cancel (A1e)

    @Test func cancelIsStickyUntilAGateChanges() async throws {
        let store = try PhotoAnalysisStore.make(inMemory: true)
        let sentCount = Mutex<Int>(0)
        let sync = makeSync(
            analysisStore: store, candidates: [candidate("asset-1", imageID: "IMG-1")],
            send: { _ in sentCount.withLock { $0 += 1 } })
        sync.reconcile()
        let cancelled = sync.runTask
        sync.cancel()
        #expect(!sync.isRunning)
        await cancelled?.waitUnlessCancelled()

        // A gate change that is not participation or sign-in (a thermal/power notification calling
        // `reconcile()`, exactly as `observeSystemConditions` does) must not undo the cancel.
        sync.reconcile()
        #expect(!sync.isRunning)
        #expect(sync.runTask == nil)
        #expect(sentCount.withLock { $0 } == 0)

        // Only a participation/sign-in flip clears the sticky cancel.
        sync.setParticipating(true)
        await sync.idle()
        #expect(sentCount.withLock { $0 } == 1)
    }
}

import CoreGraphics
import CubbyKit
import Foundation
import Synchronization
import Testing

@testable import Cubby
@testable import CubbyAppCore
@testable import CubbyPhotoServices

@MainActor
@Suite("Progressive photo matching", .timeLimit(.minutes(1)), .serialized)
struct PhotoMatchStoreTests {
    @Test(arguments: PhotoImportCatalog.ingressRoutes.filter { $0.storage != nil && $0.relationPath.isEmpty })
    func everyDirectOwnerFamilyCanProduceStrongAndPossibleBadges(route: PhotoIngressRoute) throws {
        let owner = try #require(EntityCatalog[route.target].shortcodePrefix) + "2345"
        for confidence in [DedupCandidate.Confidence.strong, .possible] {
            let candidate = DedupCandidate(
                id: ImageCode("IMG-2345"), basis: .content,
                confidence: confidence, distance: 3)
            let state = PhotoGridCellState.derive(
                storedCandidates: [candidate], strongDirectOwnerShortcodes: [owner],
                possibleDirectOwnerShortcodes: [owner], hasKnownResult: true, isPending: false,
                indexIsComplete: true, serverError: nil)
            #expect(
                state.ownerBadgeText == (confidence == .possible ? "1?" : "1"))
        }
    }

    @Test func registeredCachedQueryIsCheckedOnceAndChangedQueryDropsStaleOwnership() async throws {
        let store = PhotoMatchStore()
        let client = try client(
            index: """
                {"algorithmRevision":1,"items":[{"id":"IMG-2345","perceptualHash":"0000000000000000","sourceFingerprint":null,"width":100,"height":100,"directOwnerShortcodes":["PRD-2345"]}],"repair":[]}
                """)
        await store.refresh(client: client)
        let query = HashQuery(perceptualHash: .init(value: 0), aspectRatio: 1)
        await store.registerBatch(["cached-asset": query])
        let box = store.cellStateBox(for: "cached-asset")
        #expect(box.state.ownerBadgeText == "1")
        let revision = store.revision
        await store.register(id: "cached-asset", query: query)
        #expect(store.revision == revision)
        #expect(box.state.matchState == .strong)
        await store.register(
            id: "cached-asset", query: .init(perceptualHash: .init(value: .max), aspectRatio: 1))
        #expect(box.state.ownerBadgeText == nil)
        #expect(box.state.matchState == .checking)
        store.reset()
    }

    // MARK: - Saved results

    private func index(_ items: [(id: String, hash: String)]) -> String {
        let rows = items.map {
            #"{"id":"\#($0.id)","perceptualHash":"\#($0.hash)","sourceFingerprint":null,"width":100,"height":100,"directOwnerShortcodes":[]}"#
        }
        return #"{"algorithmRevision":1,"items":[\#(rows.joined(separator: ","))],"repair":[]}"#
    }

    @Test func registerBatchReturnsWhatItPublishedAndSeedingSkipsMatching() async throws {
        let store = PhotoMatchStore()
        await store.refresh(client: try client(index: index([("IMG-2345", "0000000000000000")])))
        let near = HashQuery(perceptualHash: .init(value: 0), aspectRatio: 1)
        let published = await store.registerBatch(["scanned": near])
        #expect(published["scanned"]?.map(\.id) == [ImageCode("IMG-2345")])
        // A seeded result is installed as-is: this query matches nothing in the index, so seeing
        // the saved candidate proves no matching ran.
        let saved = DedupCandidate(
            id: ImageCode("IMG-2345"), basis: .content, confidence: .strong, distance: 1)
        let revision = store.revision
        store.seedServerMatches([
            "seeded": (HashQuery(perceptualHash: .init(value: .max), aspectRatio: 1), [saved])
        ])
        #expect(store.revision == revision + 1)
        #expect(store.hasKnownResult(for: "seeded"))
        #expect(store.storedCandidates(for: "seeded") == [saved])
        store.reset()
    }

    // Regression: once results persist, a refresh (every reconcile, every import) must not
    // re-match every known photo against the whole index — only against entries that changed.
    @Test func refreshAppliesOnlyChangedEntriesToPhotosWithAResult() async throws {
        let store = PhotoMatchStore()
        await store.refresh(client: try client(index: index([("IMG-KEEP", "ffffffffffffffff")])))
        // Deliberately not what a full match would produce for IMG-KEEP: it must survive untouched.
        let saved = DedupCandidate(
            id: ImageCode("IMG-KEEP"), basis: .content, confidence: .strong, distance: 1)
        store.seedServerMatches([
            "photo": (HashQuery(perceptualHash: .init(value: 0), aspectRatio: 1), [saved])
        ])
        await store.refresh(
            client: try client(
                index: index([("IMG-KEEP", "ffffffffffffffff"), ("IMG-NEW", "0000000000000000")])))
        #expect(
            store.storedCandidates(for: "photo").map(\.id) == [ImageCode("IMG-NEW"), ImageCode("IMG-KEEP")])
        // Removing the entry drops its candidate; the unchanged one is still left alone.
        await store.refresh(client: try client(index: index([("IMG-KEEP", "ffffffffffffffff")])))
        #expect(store.storedCandidates(for: "photo") == [saved])
        store.reset()
    }

    @Test func ownerBadgeUsesCompactCountsAndNamedOwnersWithoutRawShortcodes() {
        #expect(PhotoGridBadge.text(for: ["MEL-9", "PRJ-2", "TSK-2", "MEL-9"]) == "3")
        #expect(PhotoGridBadge.text(for: ["TSK-2"]) == "1")
        #expect(PhotoGridBadge.text(for: ["", ""]) == nil)
        #expect(PhotoGridBadge.possibleText(for: ["MEL-9", "PRJ-2", "MEL-9"]) == "2?")
        #expect(PhotoGridBadge.ownerSummary(for: ["TSK-2"]) == "Task")
        #expect(PhotoGridBadge.ownerSummary(for: ["MEL-9", "PRJ-2", "TSK-2", "MEL-9"]) == "Meal +2")
        #expect(PhotoGridBadge.ownerCountLabel(for: ["LOC-4K7M"]) == "Linked to Location")
        #expect(PhotoGridBadge.ownerCountLabel(for: ["LOC-4K7M", "PRD-2345"]) == "Linked to 2 records")
        #expect(PhotoGridBadge.accessibilityDescription(for: ["LOC-4K7M"]) == "Linked to Location")
        #expect(
            PhotoGridBadge.accessibilityDescription(for: ["MEL-9", "PRJ-2"])
                == "Linked to 2 records (Meal, Project)")
    }

    // MARK: - Grid badge states

    private func gridState(
        _ candidates: [DedupCandidate], strong: [String] = [], possible: [String] = [],
        known: Bool = true, pending: Bool = false, serverError: String? = nil
    ) -> PhotoGridCellState {
        PhotoGridCellState.derive(
            storedCandidates: candidates, strongDirectOwnerShortcodes: strong,
            possibleDirectOwnerShortcodes: possible, hasKnownResult: known, isPending: pending,
            indexIsComplete: true, serverError: serverError)
    }

    @Test func everyBadgeStateIsDistinct() {
        let strong = DedupCandidate(
            id: ImageCode("IMG-2345"), basis: .content, confidence: .strong, distance: 1)
        let possible = DedupCandidate(
            id: ImageCode("IMG-2345"), basis: .content, confidence: .possible, distance: 9)
        // Checked with no match draws nothing; not checked yet draws the neutral dot.
        #expect(gridState([]).badge == .none)
        #expect(gridState([], known: false).badge == .unchecked)
        #expect(gridState([], known: false, pending: true).badge == .unchecked)
        // A failed check is not a confirmed negative.
        #expect(gridState([], known: false, serverError: "offline").badge == .unchecked)
        #expect(gridState([strong], strong: ["MEL-9", "MEL-9"]).badge == .imported(ownerCount: 1))
        #expect(gridState([strong], strong: ["MEL-9", "TSK-2"]).badge == .imported(ownerCount: 2))
        #expect(
            gridState([possible], possible: ["TSK-2"]).badge
                == .suggested(hint: PhotoGridBadge.ownerName(for: "TSK-2")))
        #expect(gridState([possible]).badge == .suggested(hint: nil))
        let all: [PhotoGridBadge] = [
            .none, .unchecked, .imported(ownerCount: 1), .suggested(hint: nil),
            .uploading(progress: nil), .possibleOnTarget,
        ]
        #expect(Set(all.map { "\($0)" }).count == all.count)
    }

    @Test func attachModeAndUploadOverrideTheMatchBadge() {
        let strong = DedupCandidate(
            id: ImageCode("IMG-2345"), basis: .content, confidence: .strong, distance: 1)
        let state = gridState([strong], strong: ["TSK-2"])
        #expect(state.badge(targetShortcode: "TSK-2") == .possibleOnTarget)
        let possible = DedupCandidate(id: strong.id, basis: .content, confidence: .possible, distance: 4)
        #expect(
            gridState([possible], possible: ["TSK-2"]).badge(targetShortcode: "TSK-2") == .possibleOnTarget)
        #expect(state.badge(targetShortcode: "MEL-9") == .suggested(hint: nil))
        #expect(
            state.badge(targetShortcode: "TSK-2", isUploading: true, uploadProgress: 0.4)
                == .uploading(progress: 0.4))
        #expect(gridState([]).badge(isUploading: true) == .uploading(progress: nil))
    }

    @Test func ownersUseSyncedNamesAndSuggestAttachCandidates() async throws {
        let store = PhotoMatchStore()
        await store.refresh(
            client: try client(
                index: """
                    {"algorithmRevision":1,"items":[{"id":"IMG-2345","perceptualHash":"0000000000000000","sourceFingerprint":null,"width":100,"height":100,"directOwnerShortcodes":["TSK-2"]}],"repair":[]}
                    """))
        // Distance 4 with disagreeing aspect ratios is a possible match.
        let possibleQuery = HashQuery(perceptualHash: .init(value: 0x0F), aspectRatio: 2)
        await store.registerBatch(["possible": possibleQuery])
        try #require(store.cellStateBox(for: "possible").state.matchState == .possible)
        let box = store.cellStateBox(for: "possible")
        #expect(box.state.badge == .suggested(hint: PhotoGridBadge.ownerName(for: "TSK-2")))
        store.setOwnerDisplayNames(["TSK-2": "Fix the gate"])
        #expect(box.state.badge == .suggested(hint: "Fix the gate"))
        #expect(store.owners(for: "possible").possible.map(\.label) == ["Fix the gate"])
        #expect(store.owners(for: "possible").direct.isEmpty)

        let reference = Date(timeIntervalSinceReferenceDate: 800_000_000)
        let items = [
            PhotoGridAssetItem(
                id: "far", modificationStamp: 0, creationDate: reference.addingTimeInterval(-9 * 86_400)),
            PhotoGridAssetItem(
                id: "near", modificationStamp: 0, creationDate: reference.addingTimeInterval(3_600)),
            PhotoGridAssetItem(
                id: "possible", modificationStamp: 0, creationDate: reference.addingTimeInterval(-20 * 86_400)
            ),
        ]
        let months = [PhotoMonthSectionSnapshot(id: reference, items: items)]
        func suggested(_ shortcode: String) -> [String] {
            store.membershipSnapshot.suggestions(
                for: PhotoAttachTarget(shortcode: shortcode, referenceDate: reference), in: months, limit: 24
            ).map(\.id)
        }
        #expect(suggested("TSK-2") == ["possible", "near"])
        #expect(suggested("MEL-9") == ["near"])
        store.reset()
    }

    // MARK: - markAnalysis revision coalescing

    // Regression: a background sweep classifying thousands of photos one at a time used to bump
    // `revision` per photo, forcing every observer keyed on it (the ownership filter cache, the
    // grid's `FilteredMonthAssetsCache`) to invalidate and re-render on each one. `markAnalysis`
    // must leave `revision` untouched and instead publish through the coalesced `classifiedRevision`
    // (at most once per second or per 50 photos, whichever comes first).
    @Test func markAnalysisNeverBumpsRevisionAndCoalescesClassifiedRevision() {
        let store = PhotoMatchStore()
        let photoCount = 130
        for index in 0..<photoCount {
            store.markAnalysis([
                "asset-\(index)": PhotoAssetSnapshot(
                    localIdentifier: "asset-\(index)", modificationDate: nil, perceptualHash: nil,
                    hashRevision: 0, categories: [], topLabels: [], classifyVersion: 1, classifyMs: nil,
                    classifiedAt: Date(), fullAnalysis: nil, fullAnalysisVersion: nil)
            ])
        }
        #expect(store.revision == 0)
        let expectedCountBumps = Int((Double(photoCount) / 50).rounded(.up))
        #expect(store.classifiedRevision >= 1)
        #expect(store.classifiedRevision <= expectedCountBumps + 1)
    }

    // MARK: - PhotoGridCellState derivation

    @Test func cellStateRepresentsAStrongCandidateWithItsOwnerBadge() {
        let candidate = DedupCandidate(
            id: ImageCode("IMG-1"), basis: .content, confidence: .strong, distance: 0)
        let state = PhotoGridCellState.derive(
            storedCandidates: [candidate], strongDirectOwnerShortcodes: ["PRJ-2"], hasKnownResult: true,
            isPending: false, indexIsComplete: true, serverError: nil)
        #expect(state.represented)
        #expect(!state.possibleMatch)
        #expect(state.known)
        #expect(state.badgeText == "1")
        #expect(state.accessibilityStatus == "Linked to Project")

        let ownerless = PhotoGridCellState.derive(
            storedCandidates: [candidate], strongDirectOwnerShortcodes: [], hasKnownResult: true,
            isPending: false, indexIsComplete: true, serverError: nil)
        #expect(ownerless.accessibilityStatus == "In Cubby")
    }

    @Test func cellStateIsAPossibleMatchWhenNoCandidateIsStrong() {
        let candidate = DedupCandidate(
            id: ImageCode("IMG-1"), basis: .content, confidence: .possible, distance: 3)
        let state = PhotoGridCellState.derive(
            storedCandidates: [candidate], strongDirectOwnerShortcodes: [],
            possibleDirectOwnerShortcodes: ["MEL-9", "PRJ-2"], hasKnownResult: true,
            isPending: false, indexIsComplete: true, serverError: nil)
        #expect(!state.represented)
        #expect(state.possibleMatch)
        #expect(state.ownerBadgeText == "2?")
        #expect(state.accessibilityStatus == "Possible Cubby match with 2 records (Meal, Project)")
    }

    @Test func cellStateWithNoCandidatesReadsKnownOrUncheckedFromChecked() {
        let known = PhotoGridCellState.derive(
            storedCandidates: [], strongDirectOwnerShortcodes: [], hasKnownResult: true,
            isPending: false, indexIsComplete: true, serverError: nil)
        #expect(!known.represented)
        #expect(!known.possibleMatch)
        #expect(known.known)
        #expect(known.accessibilityStatus == "No match found")

        let unchecked = PhotoGridCellState.derive(
            storedCandidates: [], strongDirectOwnerShortcodes: [], hasKnownResult: false,
            isPending: false, indexIsComplete: false, serverError: nil)
        #expect(!unchecked.known)
        #expect(unchecked.accessibilityStatus == "Not checked")
    }

    @Test func gridMatchStatesCoverPendingFailureAndIncompleteIndexContext() {
        let empty: [DedupCandidate] = []
        #expect(
            PhotoGridCellState.derive(
                storedCandidates: empty, strongDirectOwnerShortcodes: [], hasKnownResult: false,
                isPending: true, indexIsComplete: false, serverError: nil
            ).matchState == .checking)
        let unavailable = PhotoGridCellState.derive(
            storedCandidates: empty, strongDirectOwnerShortcodes: [], hasKnownResult: false,
            isPending: false, indexIsComplete: false, serverError: "Offline")
        #expect(unavailable.matchState == .unavailable)
        #expect(unavailable.accessibilityStatus == "Match unavailable. Offline")

        let incomplete = PhotoGridCellState.derive(
            storedCandidates: empty, strongDirectOwnerShortcodes: [], hasKnownResult: true,
            isPending: false, indexIsComplete: false, serverError: nil)
        #expect(incomplete.matchState == .unmatched)
        #expect(!incomplete.indexIsComplete)
        #expect(incomplete.accessibilityStatus == "No match found; Cubby index is incomplete")
    }

    @Test func strongOwnershipWinsWhenStrongAndPossibleCandidatesAreAmbiguous() {
        let strong = DedupCandidate(
            id: ImageCode("IMG-strong"), basis: .content, confidence: .strong, distance: 0)
        let possible = DedupCandidate(
            id: ImageCode("IMG-possible"), basis: .content, confidence: .possible, distance: 2)
        let state = PhotoGridCellState.derive(
            storedCandidates: [possible, strong], strongDirectOwnerShortcodes: ["TSK-2", "MEL-9"],
            possibleDirectOwnerShortcodes: ["PRJ-2"], hasKnownResult: true,
            isPending: false, indexIsComplete: true, serverError: nil)
        #expect(state.matchState == .strong)
        #expect(state.ownerBadgeText == "2")
    }

    @Test func perIDBoxPublishesCheckingAndFailureWithoutTouchingOtherBoxes() async throws {
        let store = PhotoMatchStore()
        let pending = "pending"
        let untouched = "untouched"
        let pendingBox = store.cellStateBox(for: pending)
        let untouchedBox = store.cellStateBox(for: untouched)
        let untouchedState = untouchedBox.state
        #expect(pendingBox.state.matchState == .unchecked)

        let query = try await selection(hash: "0123456789abcdef").query()
        await store.registerBatch([pending: query])
        #expect(pendingBox.state.matchState == .checking)
        #expect(untouchedBox.state == untouchedState)

        await store.refresh(client: try client(index: "invalid response"))
        #expect(pendingBox.state.matchState == .unavailable)
        #expect(untouchedBox.state.matchState == .unavailable)
        #expect(store.cellStateBox(for: pending) === pendingBox)
        #expect(store.cellStateBox(for: untouched) === untouchedBox)
    }

    @Test func perIDPreparationLifecycleClearsFailureAndNeutralCancellation() async throws {
        let store = PhotoMatchStore()
        let id = "cloud-only"
        let box = store.cellStateBox(for: id)
        store.markChecking(for: id)
        #expect(box.state.matchState == .checking)

        store.markUnavailable(for: id, message: "Original is only in iCloud")
        #expect(box.state.matchState == .unavailable)
        #expect(box.state.serverError == "Original is only in iCloud")
        #expect(store.inspectorSnapshot(for: id).matchError == "Original is only in iCloud")

        store.markCheckCancelled(for: id)
        #expect(box.state.matchState == .unchecked)
        #expect(box.state.serverError == nil)

        store.markUnavailable(for: id, message: "Original is only in iCloud")
        await store.refresh(client: try client(index: "{\"algorithmRevision\":1,\"items\":[],\"repair\":[]}"))
        await store.registerBatch([id: HashQuery(perceptualHash: .init(value: 0), aspectRatio: 1)])
        #expect(store.inspectorSnapshot(for: id).matchError == nil)
        #expect(box.state.matchState == .unmatched)

        let strong = DedupCandidate(
            id: ImageCode("IMG-1"), basis: .content, confidence: .strong, distance: 0)
        let retained = PhotoGridCellState.derive(
            storedCandidates: [strong], strongDirectOwnerShortcodes: [], hasKnownResult: true,
            isPending: false, indexIsComplete: true, serverError: "Original is only in iCloud")
        #expect(retained.matchState == .strong)
        #expect(retained.serverError == "Original is only in iCloud")
    }

    @Test func inspectorSnapshotIsSynchronousAndReportsLoadedIndexContext() async throws {
        let client = try client(
            index: """
                {"algorithmRevision":1,"items":[{"id":"IMG-2345","perceptualHash":null,"sourceFingerprint":null,"width":null,"height":null,"directOwnerShortcodes":[]}],"repair":[{"id":"IMG-2345","originalUrl":"https://example.invalid/photo.jpg"}]}
                """)
        let store = PhotoMatchStore()
        let item = try selection(hash: "0123456789abcdef")
        try await store.check([item], client: client)

        let snapshot = store.inspectorSnapshot(for: item.id)
        #expect(snapshot.capturedAt <= .now)
        #expect(snapshot.gridState.matchState == .unmatched)
        #expect(!snapshot.gridState.indexIsComplete)
        #expect(snapshot.registeredQuery != nil)
        #expect(snapshot.candidates.isEmpty)
        #expect(snapshot.entries.map(\.id.rawValue) == ["IMG-2345"])
        #expect(snapshot.entriesLoaded == 1)
        #expect(snapshot.totalEntries == 1)
        #expect(snapshot.remainingEntries == 1)
        #expect(snapshot.hasIndex)
        #expect(!snapshot.isLoading)
        #expect(snapshot.checked)
        #expect(snapshot.serverError == nil)
        #expect(snapshot.coverage.contains("More matches may appear"))
    }

    /// A select-only picker's read-only session reads the index and matches, but the index's
    /// repair rows (images the server could not hash) never start a repair: no downloads and no
    /// `setPerceptualHashes` write. They wait for a read-write session instead.
    @Test func readOnlySessionNeverStartsHashRepair() async throws {
        let client = try client(
            index: """
                {"algorithmRevision":1,"items":[{"id":"IMG-2345","perceptualHash":null,"sourceFingerprint":null,"width":null,"height":null,"directOwnerShortcodes":[]},{"id":"IMG-6789","perceptualHash":"0123456789abcdef","sourceFingerprint":null,"width":2,"height":2,"directOwnerShortcodes":[]}],"repair":[{"id":"IMG-2345","originalUrl":"https://example.invalid/photo.jpg"}]}
                """)
        let store = PhotoMatchStore()
        let session = UUID()
        store.acquire(session, access: .readOnly)
        await store.refresh(client: client)
        // Explicit selection checks refresh too; still no repair.
        let item = try selection(hash: "0123456789abcdef")
        try await store.check([item], client: client)
        for _ in 0..<10 { await Task.yield() }
        #expect(store.hasIndex)
        #expect(store.storedCandidates(for: item.id).map(\.id) == [ImageCode("IMG-6789")])
        #expect(!store.isRepairing)
        #expect(store.repairStartedAt == nil)
        #expect(store.repairFailures == 0)
        #expect(store.hasDeferredRepair)
        #expect(store.remainingCount == 1)
        // A second read-only session does not unlock writes either.
        store.acquire(UUID(), access: .readOnly)
        #expect(store.hasDeferredRepair)
        store.release(session)
        store.reset()
        #expect(!store.hasDeferredRepair)
    }

    @Test func ownerBadgeRequiresAStrongDirectImageMatch() async throws {
        let possibleClient = try client(
            index: """
                {"algorithmRevision":1,"items":[{"id":"IMG-2345","perceptualHash":"0123456789abcde0","sourceFingerprint":null,"width":3,"height":2,"directOwnerShortcodes":["PRJ-2"]}],"repair":[]}
                """)
        let possibleStore = PhotoMatchStore()
        let possibleItem = try selection(hash: "0123456789abcdef")
        try await possibleStore.check([possibleItem], client: possibleClient)
        #expect(possibleStore.storedCandidates(for: possibleItem.id).first?.confidence == .possible)
        #expect(possibleStore.ownerBadge(for: possibleItem.id) == nil)

        let strongClient = try client(
            index: """
                {"algorithmRevision":1,"items":[{"id":"IMG-6789","perceptualHash":"0123456789abcdef","sourceFingerprint":null,"width":2,"height":2,"directOwnerShortcodes":["TSK-2"]}],"repair":[]}
                """)
        let strongStore = PhotoMatchStore()
        let strongItem = try selection(hash: "0123456789abcdef")
        try await strongStore.check([strongItem], client: strongClient)
        #expect(strongStore.ownerBadge(for: strongItem.id) == "1")
    }

    @Test func failedRefreshPreservesKnownNoMatchVerdict() async throws {
        let client = try client(index: "{\"algorithmRevision\":1,\"items\":[],\"repair\":[]}")
        let store = PhotoMatchStore()
        let item = try selection(hash: "0123456789abcdef")
        try await store.check([item], client: client)
        PhotoMatchTestProtocol.response.withLock { $0 = Data("invalid response".utf8) }
        await store.refresh(client: client)
        #expect(store.error != nil)
        #expect(store.hasKnownResult(for: item.id))
        #expect(store.storedCandidates(for: item.id).isEmpty)
        #expect(store.inspectorSnapshot(for: item.id).gridState.matchState == .unavailable)
        #expect(!store.hasKnownResult(for: "unprocessed"))
        store.reset()
        #expect(!store.hasKnownResult(for: item.id))
    }

    @Test func equalContentAndSourceMatchesPreferStoredContentAfterMerging() async throws {
        let client = try client(
            index: """
                {"algorithmRevision":1,"items":[{"id":"IMG-2345","perceptualHash":"0123456789abcdef","sourceFingerprint":{"hash":"0123456789abcdef","aspectRatio":1},"width":2,"height":2,"directOwnerShortcodes":[]}],"repair":[]}
                """)
        let store = PhotoMatchStore()
        let first = try selection(hash: "0123456789abcdef")
        let second = try selection(hash: "0123456789abcdef")
        try await store.check([first, second], client: client)
        for item in [first, second] {
            #expect(store.storedCandidates(for: item.id).map(\.basis) == [.content, .source])
        }
        await store.refresh(client: client)
        #expect(store.storedCandidates(for: second.id).map(\.basis) == [.content, .source])
    }

    @Test func priorityRefreshUpdatesSelectionAndDrainsRemainingLibraryQueries() async throws {
        let client = try client(
            index: """
                {"algorithmRevision":1,"items":[{"id":"IMG-2345","perceptualHash":"0123456789abcdef","sourceFingerprint":null,"width":2,"height":2,"directOwnerShortcodes":[]}],"repair":[]}
                """)
        let store = PhotoMatchStore(registrationPause: {})
        defer { store.reset() }
        let selected = try selection(hash: "0123456789abcdef")
        try await store.check([selected], client: client)
        let query = try await selected.query()
        let background = Dictionary(uniqueKeysWithValues: (0..<65).map { ("library-\($0)", query) })
        await store.registerBatch(background)
        #expect(background.keys.allSatisfy { !store.storedCandidates(for: $0).isEmpty })
        PhotoMatchTestProtocol.response.withLock {
            $0 = Data(
                """
                {"algorithmRevision":1,"items":[{"id":"IMG-2345","perceptualHash":"fedcba9876543210","sourceFingerprint":null,"width":2,"height":2,"directOwnerShortcodes":[]}],"repair":[]}
                """.utf8)
        }
        await store.refresh(client: client, priorityIDs: [selected.id])
        #expect(store.storedCandidates(for: selected.id).isEmpty)
        await store.registrationsDrained()
        #expect(background.keys.allSatisfy { store.storedCandidates(for: $0).isEmpty })
    }

    @Test func selectedBatchMatchesSurviveIndexRefresh() async throws {
        let client = try client(index: "{\"algorithmRevision\":1,\"items\":[],\"repair\":[]}")
        let store = PhotoMatchStore()
        let first = try selection(hash: "0123456789abcdef")
        let second = try selection(hash: "0123456789abcdef")
        try await store.check([first, second], client: client)
        #expect(store.candidates[first.id]?.isEmpty == true)
        #expect(store.candidates[second.id]?.contains { $0.id.rawValue == "draft:\(first.id)" } == true)
        #expect(store.storedCandidates(for: second.id).isEmpty)
        await store.refresh(client: client)
        #expect(store.candidates[second.id]?.contains { $0.id.rawValue == "draft:\(first.id)" } == true)
    }

    @Test func storedContentAndSourceRecognitionRemainDistinct() async throws {
        let client = try client(
            index: """
                {"algorithmRevision":1,"items":[{"id":"IMG-2345","perceptualHash":"0123456789abcdef","sourceFingerprint":null,"width":2,"height":2,"directOwnerShortcodes":[]},{"id":"IMG-6789","perceptualHash":"fedcba9876543210","sourceFingerprint":{"hash":"0123456789abcdef","aspectRatio":1},"width":2,"height":2,"directOwnerShortcodes":[]}],"repair":[]}
                """)
        let store = PhotoMatchStore()
        let item = try selection(hash: "0123456789abcdef")
        try await store.check([item], client: client)
        #expect(
            store.candidates[item.id]?.contains { $0.id.rawValue == "IMG-2345" && $0.basis == .content }
                == true)
        #expect(
            store.candidates[item.id]?.contains { $0.id.rawValue == "IMG-6789" && $0.basis == .source }
                == true)
        store.reset()
        #expect(!store.hasIndex)
        #expect(store.candidates.isEmpty)
    }

    @Test func incompatibleIndexCannotApproveUploads() async throws {
        let client = try client(index: "{\"algorithmRevision\":2,\"items\":[],\"repair\":[]}")
        let store = PhotoMatchStore()
        do {
            try await store.check([try selection(hash: "0123456789abcdef")], client: client)
            Issue.record("An incompatible revision must fail selected-photo checking")
        } catch {
            #expect(!store.hasIndex)
        }
    }

    @Test func aCachedIndexDoesNotApproveAnIncompatibleRefresh() async throws {
        let client = try client(index: "{\"algorithmRevision\":1,\"items\":[],\"repair\":[]}")
        let store = PhotoMatchStore()
        let item = try selection(hash: "0123456789abcdef")
        try await store.check([item], client: client)
        PhotoMatchTestProtocol.response.withLock {
            $0 = Data("{\"algorithmRevision\":2,\"items\":[],\"repair\":[]}".utf8)
        }
        do {
            try await store.check([item], client: client)
            Issue.record("A cached revision-one index must not approve an incompatible refresh")
        } catch {
            #expect(store.error != nil)
        }
    }

    @Test func preparedAnalysisQueryAvoidsReReadingTheSelectedPhoto() async throws {
        let client = try client(index: "{\"algorithmRevision\":1,\"items\":[],\"repair\":[]}")
        let store = PhotoMatchStore()
        let item = try selectionWithoutQuery()
        let hash = try PerceptualHash64(hex: "0123456789abcdef")
        let query = HashQuery(
            perceptualHash: hash,
            aspectRatio: 1,
            sourceFingerprint: SourceFingerprint(hash: hash, aspectRatio: 1))

        try await store.check(
            [item], client: client, preparedQueries: [item.id: query], refreshIndex: true)

        #expect(store.hasKnownResult(for: item.id))
    }

    /// A cell reads `cellStateBox(for:).state` instead of `candidates`/`directOwnersByImageID`
    /// directly so it re-renders only on its own status change; this pins that a `registerBatch`
    /// touching one id republishes only that id's box, leaving an already-settled, untouched
    /// box's reference and value alone.
    @Test func cellStatePublicationTouchesOnlyTheIdsABatchUpdates() async throws {
        let client = try client(
            index: """
                {"algorithmRevision":1,"items":[{"id":"IMG-2345","perceptualHash":"0123456789abcdef","sourceFingerprint":null,"width":2,"height":2,"directOwnerShortcodes":["PRJ-2"]}],"repair":[]}
                """)
        let store = PhotoMatchStore()
        defer { store.reset() }
        await store.refresh(client: client)
        let matchingQuery = try await selection(hash: "0123456789abcdef").query()
        let noMatchQuery = try await selection(hash: "fedcba9876543210").query()

        // Settle "untouched" first: checked, with a known (empty) result.
        store.markChecked(["untouched"])
        await store.registerBatch(["untouched": noMatchQuery])
        let untouchedBox = store.cellStateBox(for: "untouched")
        let untouchedState = untouchedBox.state
        #expect(untouchedState.known)
        #expect(!untouchedState.represented)

        let touchedBox = store.cellStateBox(for: "touched")
        #expect(!touchedBox.state.represented)

        store.markChecked(["touched"])
        await store.registerBatch(["touched": matchingQuery])

        #expect(store.cellStateBox(for: "touched") === touchedBox)
        #expect(touchedBox.state.represented)
        #expect(touchedBox.state.badgeText == "1")
        #expect(store.cellStateBox(for: "untouched") === untouchedBox)
        #expect(untouchedBox.state == untouchedState)
    }

    private func client(index: String) throws -> CubbyClient {
        PhotoMatchTestProtocol.response.withLock { $0 = Data(index.utf8) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [PhotoMatchTestProtocol.self]
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("test-photos-token"), for: "photos.example.invalid")
        return CubbyClient(
            baseURL: URL(string: "https://photos.example.invalid")!,
            credentials: CredentialProvider(
                host: "photos.example.invalid", store: store),
            session: URLSession(configuration: configuration))
    }

    private func selection(hash: String) throws -> PhotoSelectionItem {
        let image = try #require(
            CGContext(
                data: nil, width: 2, height: 2, bitsPerComponent: 8,
                bytesPerRow: 8, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?.makeImage())
        let file = try PhotoFile(
            url: URL(fileURLWithPath: "/unused-test-photo.png"), filename: "fixture.png",
            contentType: "image/png", size: 1, width: 2, height: 2)
        let hash = try PerceptualHash64(hex: hash)
        return PhotoSelectionItem(
            file: file, preview: image,
            query: HashQuery(
                perceptualHash: hash,
                aspectRatio: 1, sourceFingerprint: SourceFingerprint(hash: hash, aspectRatio: 1)))
    }

    private func selectionWithoutQuery() throws -> PhotoSelectionItem {
        let image = try #require(
            CGContext(
                data: nil, width: 2, height: 2, bitsPerComponent: 8,
                bytesPerRow: 8, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?.makeImage())
        let file = try PhotoFile(
            url: URL(fileURLWithPath: "/photo-import-must-not-read-this-file.png"),
            filename: "fixture.png", contentType: "image/png", size: 1, width: 2, height: 2)
        return PhotoSelectionItem(file: file, preview: image)
    }
}

/// The synchronized response belongs only to this serialized suite; it never reaches a network.
nonisolated private final class PhotoMatchTestProtocol: URLProtocol, @unchecked Sendable {
    static let response = Mutex(Data())
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let response = HTTPURLResponse(
            url: request.url!, statusCode: 200, httpVersion: nil,
            headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        // Wrap only valid JSON: malformed-response fixtures must still reach the transport unchanged.
        let payload = Self.response.withLock { $0 }
        let data: Data
        if (try? JSONSerialization.jsonObject(with: payload)) != nil {
            data = Data(#"{"ok":true,"data":\#(String(decoding: payload, as: UTF8.self))}"#.utf8)
        } else {
            data = payload
        }
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

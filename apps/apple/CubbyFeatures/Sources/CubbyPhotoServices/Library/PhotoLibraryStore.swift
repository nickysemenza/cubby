import CoreGraphics
import CubbyAppServices
import CubbyKit
import Dispatch
import Foundation
import Observation
import Photos

@Observable
package final class PhotoLibraryStore: NSObject, PHPhotoLibraryChangeObserver {
    package struct Month: Identifiable {
        package let id: Date
        package let assets: [PHAsset]
        /// Value-type tile descriptors for `assets`, read off the main actor at enumeration. New
        /// grid code renders from these; `assets` stays for PhotoKit requests and older callers.
        package let items: [PhotoGridAssetItem]
    }
    package private(set) var authorization = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    /// The master "Automatic work on this device" switch, set by `AppModel`. `false` keeps the
    /// grid enumerating the local library but skips the remote matches refresh and the background
    /// hash-scan; `prioritizeMatchCheck` skips hashing while it is off.
    package private(set) var isParticipating = true
    package private(set) var months: [Month] = []
    /// Bumped every time `months` is replaced (a fresh load, an authorization change, or a
    /// PhotoKit library-change refresh). `PhotoClassificationSweep`'s candidate provider reads
    /// `months` but has no other way to know it changed — `PhotosRootView` reconciles the sweep
    /// on this so a sweep that saw zero candidates (tab opened before the library finished
    /// loading) actually starts once photos exist, and a finished sweep re-arms for new ones.
    package private(set) var monthsRevision = 0
    /// Photos indexed so far — updates every batch during a load (cheap: an `Int` assignment),
    /// unlike `months`/`monthsRevision`, which publish on a throttle (see `refresh`).
    package private(set) var count = 0
    /// The fetch result's total count, known from the first batch. `nil` before that, and while
    /// there is no PhotoKit fetch in flight to ask (e.g. before the first `refresh`).
    package private(set) var totalAssetCount: Int?
    package private(set) var checked: Set<String> = []
    package private(set) var deferredCloudIDs: Set<String> = []
    package private(set) var isScanning = false
    package private(set) var isLoadingLibrary = false
    package private(set) var loadingStartedAt: Date?
    package private(set) var loadingStep = "Idle"
    package private(set) var completedLoadingSteps: [String] = []
    package private(set) var scannedCount = 0
    package private(set) var error: String?
    package private(set) var selectionProgress: Double = 0
    package var selectedIDs: [String] = []
    package var scrollID: String?
    /// What the grid draws from. A filter over the whole-library index: switching it never
    /// re-enumerates PhotoKit and never prunes analysis rows (see `setSource`).
    package private(set) var source: PhotoLibrarySource = .allPhotos
    /// Image ids in `source`, or `nil` for `.allPhotos`.
    package private(set) var sourceMemberIDs: Set<String>?
    /// Bumped whenever `source` or `sourceMemberIDs` changes.
    package private(set) var sourceRevision = 0
    /// Non-empty user and smart albums, filled by `loadAlbums()`.
    package private(set) var availableAlbums: [PhotoAlbumSummary] = []

    @ObservationIgnored private var analysisStore: PhotoAnalysisStore?
    /// Revision- and size-aware grid thumbnails (`PhotoThumbnailKey`), shared by every grid.
    @ObservationIgnored private let thumbnailCache = PhotoThumbnailCache()
    @ObservationIgnored private var scanTask: Task<Void, Never>?
    @ObservationIgnored private var currentScanID: UUID?
    @ObservationIgnored private var libraryChangeTask: Task<Void, Never>?
    @ObservationIgnored private var visibleWork: [PhotoThumbnailKey: Task<CGImage, any Error>] = [:]
    /// The scroll-idle match check for the latest viewport; a newer viewport replaces it.
    @ObservationIgnored private var priorityTask: Task<Void, Never>?
    @ObservationIgnored private var priorityIsAttach = false
    /// Serializes preheat-window updates so the IO actor sees them in order.
    @ObservationIgnored private var preheatTask: Task<Void, Never>?
    @ObservationIgnored private var sourceTask: Task<Void, Never>?
    /// Always the whole unfiltered library (`indexedSource`): matching, the scan and
    /// `pruneMissing` all depend on it. Sources filter it; they never replace it.
    @ObservationIgnored private var index = PhotoMonthIndex<PhotoLibraryAsset>()
    // Preserve revision evidence across an enumeration cancelled before all its batches arrive.
    @ObservationIgnored private var previousEnumeration: [String: PhotoGridAssetItem] = [:]
    /// What `index` was enumerated from. Fixed: an album fetch must never land in `index`.
    private let indexedSource: PhotoLibrarySource = .allPhotos
    /// PhotoKit fetch-result ownership, `PHChange` queue, and diffing live on a dedicated serial
    /// background queue so `PHChange.changeDetails(for:)`, `PHAsset` date faulting, and
    /// `-[PHBatchFetchingArray dealloc]` never run on the main actor (CUBBY-APPLE-8G).
    @ObservationIgnored private let changeWorker = PhotoLibraryChangeWorker<
        PHFetchResult<PHAsset>, PHChange, PhotoLibraryAsset
    > { current, change in
        guard let details = change.changeDetails(for: current) else { return .noChanges }
        guard details.hasIncrementalChanges else { return .requiresFullRefresh }
        let removed = details.removedObjects
        let inserted = details.insertedObjects
        let changed = details.changedObjects
        let invalidatedIDs = (changed + removed).map(\.localIdentifier)
        let removedIDs = Set(removed.map(\.localIdentifier))
        return .incremental(
            next: details.fetchResultAfterChanges,
            step: .init(
                removed: removed.map(PhotoLibraryAsset.init),
                inserted: inserted.map(PhotoLibraryAsset.init),
                changed: changed.map(PhotoLibraryAsset.init),
                invalidatedIDs: invalidatedIDs,
                removedIDs: removedIDs))
    }
    /// Identifies the current `PHFetchResult` snapshot owned by `changeWorker`. Bumped only on
    /// `refresh()` and `reset()` so `deactivate()`/`resume()` keeps diffing against it.
    @ObservationIgnored private var fetchGeneration = UUID()
    /// Whether `changeWorker` currently holds a live `PHFetchResult` for `fetchGeneration`.
    @ObservationIgnored private var hasFetchResult = false
    /// Whether `changeWorker` has queued `PHChange`s waiting for `applyLibraryChanges`.
    @ObservationIgnored private var hasPendingLibraryChanges = false
    /// Serializes `applyLibraryChanges` across the background diff `await`.
    @ObservationIgnored private var isApplyingLibraryChanges = false
    /// Set only when a PhotoKit enumeration of the whole library runs to its end, cleared when a
    /// new one starts. `hasFetchResult` arrives with the first batch, so an enumeration interrupted
    /// mid-way (the tab left, a newer refresh) leaves a partial `index` behind a live
    /// `PHFetchResult`: pruning analysis rows against it, or resuming and applying deltas onto it,
    /// would treat every photo not reached yet as deleted or never there. In memory, like `index`.
    @ObservationIgnored private var hasCompletedFullEnumeration = false
    @ObservationIgnored private var clients:
        [UUID: (PhotoMatchStore, CubbyClient, PhotoLibrarySessionAccess)] = [:]
    @ObservationIgnored private var generation = UUID()
    @ObservationIgnored private var analysisBadgeMonths: Set<Date> = []
    @ObservationIgnored private var loadingAnalysisBadgeMonths: Set<Date> = []
    @ObservationIgnored private var observing = false
    /// The server host saved match results are keyed by (`AppModel.host`), set by `AppModel` on
    /// install and on every host change. `nil` keeps matching in memory only.
    @ObservationIgnored package var matchHost: String?
    /// Set by an explicit refresh so the next reconcile ignores saved match results once.
    @ObservationIgnored private var forceRematch = false
    package var hasFullAccess: Bool { authorization == .authorized }

    package var scanStatus: String {
        if !isParticipating { return "Automatic matching is off" }
        if isLoadingLibrary { return "Loading your photo library…" }
        if isScanning { return "Checking photo \(min(scannedCount + 1, count)) of \(count)…" }
        let unchecked = count - checked.count
        return unchecked > 0
            ? "\(checked.count) of \(count) library photos checked · \(unchecked) unchecked"
            : "\(count) library photos checked"
    }

    /// The master "Automatic work on this device" switch. Turning it off cancels the in-flight
    /// background hash-scan immediately (library enumeration itself is untouched); turning it back
    /// on takes effect on the next `refresh(...)`.
    package func setParticipating(_ participating: Bool) {
        guard isParticipating != participating else { return }
        isParticipating = participating
        guard !participating else { return }
        interruptMatching()
        scannedCount = 0
    }

    /// The full step/elapsed/batch/analysis picture. The picker's status ring shows only a
    /// one-line load-step caption, but a frozen support case needs every one of these fields, so
    /// the status popover's "Copy diagnostics" payload carries them.
    package struct LoadDiagnostics: Encodable {
        package let step: String
        package let elapsedSeconds: Double
        package let completedSteps: [String]
        package let photosPublished: Int
        package let totalPhotos: Int?
        package let analysisIndexAttached: Bool
    }

    package var loadDiagnostics: LoadDiagnostics {
        LoadDiagnostics(
            step: loadingStep,
            elapsedSeconds: loadingStartedAt.map { Date.now.timeIntervalSince($0) } ?? 0,
            completedSteps: completedLoadingSteps,
            photosPublished: count,
            totalPhotos: totalAssetCount,
            analysisIndexAttached: analysisStore != nil)
    }

    /// Only locally accessible, unchecked photos justify another iOS processing request.
    package var hasPendingMatching: Bool {
        isParticipating && hasFullAccess && count > checked.count + deferredCloudIDs.count
    }

    package init(analysisStore: PhotoAnalysisStore? = nil) {
        self.analysisStore = analysisStore
        super.init()
    }

    /// Attaches Cubby's persisted matching/classification index only after it is usable. Local
    /// PhotoKit browsing does not depend on this store and stays available without it.
    package func install(analysisStore: PhotoAnalysisStore) {
        guard self.analysisStore == nil else { return }
        self.analysisStore = analysisStore
        guard let (matches, client, _) = clients.values.first else { return }
        // A load already in flight reads `self.analysisStore` again once PhotoKit enumeration
        // finishes (`reconcileAnalysis`, called from the tail of `refresh`), so it picks this
        // store up on its own — restarting here via a full `refresh()` would cancel that
        // in-flight enumeration (`stopWork()`) and start over from zero for no reason. An
        // interrupted enumeration has nothing whole to reconcile: the next `activate` refreshes.
        guard !isLoadingLibrary, hasCompletedFullEnumeration else { return }
        let token = generation
        Task { [weak self] in
            await self?.reconcileAnalysis(token: token, matches: matches, client: client, matchRefresh: nil)
        }
    }

    /// Registers a session for library work. `access` flows to `PhotoMatchStore.acquire`: a
    /// `.readOnly` session (a select-only picker) reads and matches but never triggers hash repair
    /// or any other server write; writes run only while some `.readWrite` session is active.
    package func activate(
        _ id: UUID, matches: PhotoMatchStore, client: CubbyClient, access: PhotoLibrarySessionAccess
    ) async {
        guard !Task.isCancelled else { return }
        let wasEmpty = clients.isEmpty
        clients[id] = (matches, client, access)
        matches.acquire(id, access: access)
        guard wasEmpty else {
            if !isScanning && !isLoadingLibrary {
                if !hasCompletedFullEnumeration {
                    await refresh(matches: matches, client: client)
                } else if hasPendingMatching {
                    await resume(matches: matches, client: client)
                }
            }
            return
        }
        if canResume {
            await resume(matches: matches, client: client)
        } else {
            await refresh(matches: matches, client: client)
        }
    }

    /// Leaving the Photos tab stops background work but keeps the loaded library and stays
    /// registered for PhotoKit changes (queued in `pendingLibraryChanges`), so returning resumes
    /// instead of re-reading ~90k assets from PhotoKit.
    package func deactivate(_ id: UUID) {
        clients.removeValue(forKey: id)?.0.release(id)
        if clients.isEmpty {
            stopWork()
        } else if isAttachOnly {
            interruptMatching()
        }
    }

    package func waitForMatching() async {
        await scanTask?.value
    }

    package func interruptMatching() {
        scanTask?.cancel()
        scanTask = nil
        if !priorityIsAttach { priorityTask?.cancel() }
        isScanning = false
    }

    private var isAttachOnly: Bool { !clients.isEmpty && clients.values.allSatisfy { $0.2 == .attach } }

    /// A completed load for the same Photos access, kept current by the change observer while
    /// the tab was away.
    private var canResume: Bool {
        hasCompletedFullEnumeration && hasFetchResult && !isApplyingLibraryChanges
            && observing && hasFullAccess
            && PHPhotoLibrary.authorizationStatus(for: .readWrite) == authorization
    }

    private func resume(matches: PhotoMatchStore, client: CubbyClient) async {
        if hasPendingLibraryChanges {
            // Applies the deltas (or falls back to a full refresh) and re-arms the scan.
            await applyLibraryChanges(matches: matches, client: client)
            return
        }
        let token = generation
        if forceRematch, isParticipating, !isAttachOnly, analysisStore != nil {
            await reconcileAnalysis(token: token, matches: matches, client: client, matchRefresh: nil)
            return
        }
        // Cheap now that known results only take the index delta (`PhotoMatchStore.refresh`).
        if isParticipating || isAttachOnly {
            await matches.refresh(client: client, scheduleRepair: !isAttachOnly)
        }
        guard generation == token, !Task.isCancelled, !isAttachOnly, isParticipating, analysisStore != nil
        else { return }
        let remaining = months.flatMap(\.assets).filter {
            !checked.contains($0.localIdentifier) && !deferredCloudIDs.contains($0.localIdentifier)
        }
        startScan(remaining: remaining, matches: matches, token: token)
    }

    package func reset() {
        stopWork()
        fetchGeneration = UUID()
        hasFetchResult = false
        hasPendingLibraryChanges = false
        changeWorker.clear(nextGeneration: fetchGeneration)
        for (id, pair) in clients { pair.0.release(id) }
        if observing { PHPhotoLibrary.shared().unregisterChangeObserver(self); observing = false }
        clients = [:]; checked = []; deferredCloudIDs = []
        selectedIDs = []; scrollID = nil; months = []; index = PhotoMonthIndex()
        previousEnumeration = [:]
        forceRematch = false
        hasCompletedFullEnumeration = false
        monthsRevision += 1
        thumbnailCache.removeAll()
        sourceTask?.cancel(); sourceTask = nil
        source = .allPhotos; sourceMemberIDs = nil; sourceRevision += 1; availableAlbums = []
        stopPreheating()
        count = 0; totalAssetCount = nil; isScanning = false
        loadingStartedAt = nil; loadingStep = "Idle"
        completedLoadingSteps = []
    }

    package func requestAccess(matches: PhotoMatchStore, client: CubbyClient) async {
        authorization = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        await refresh(matches: matches, client: client)
    }

    /// `forceRematch` (the header's refresh control) re-checks every photo against the whole index
    /// instead of trusting saved results for this one load.
    package func refresh(matches: PhotoMatchStore, client: CubbyClient, forceRematch: Bool = false) async {
        if forceRematch, !isAttachOnly { self.forceRematch = true }
        stopWork()
        // The fresh fetch below already reflects every change queued before it.
        let nextFetchGeneration = UUID()
        fetchGeneration = nextFetchGeneration
        hasFetchResult = false
        hasPendingLibraryChanges = false
        changeWorker.prepare(generation: nextFetchGeneration)
        let token = generation
        defer { if generation == token { isLoadingLibrary = false } }
        authorization = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        // Do not make the local Photos grid wait for the remote Cubby index. A stalled or slow
        // index request otherwise leaves the authorized screen showing an empty grid and
        // "Cubby has not been checked" indefinitely, even though PhotoKit is ready to load.
        isLoadingLibrary = true
        totalAssetCount = nil
        loadingStartedAt = .now
        loadingStep = "Opening photo library"
        completedLoadingSteps = ["Refresh started", "Photos access checked"]
        let attachOnly = isAttachOnly
        let shouldLoadMatchIndex = isParticipating || attachOnly
        // A `Task` (not `async let`) so the same handle can be threaded through to
        // `reconcileAnalysis`, which awaits it at the point it actually needs the result — the
        // remote index refresh keeps running concurrently with the local PhotoKit read below
        // exactly as it did as an `async let`.
        let matchRefresh = Task { [weak matches] in
            guard shouldLoadMatchIndex, let matches else { return }
            await matches.refresh(client: client, scheduleRepair: !attachOnly)
        }
        guard generation == token, !Task.isCancelled else { return }
        guard hasFullAccess else {
            matches.invalidateMatches(for: Set(index.assetsByID.keys).union(previousEnumeration.keys))
            previousEnumeration = [:]
            index = PhotoMonthIndex()
            months = []; monthsRevision += 1
            count = 0; totalAssetCount = nil; checked = []; deferredCloudIDs = []; selectedIDs = []
            hasFetchResult = false; hasCompletedFullEnumeration = false
            changeWorker.clear(nextGeneration: nextFetchGeneration)
            thumbnailCache.removeAll()
            if observing { PHPhotoLibrary.shared().unregisterChangeObserver(self); observing = false }
            return
        }
        if !observing { PHPhotoLibrary.shared().register(self); observing = true }
        completedLoadingSteps.append("Library observer active")
        loadingStep = "Reading local photos"
        // The previous load's assets, so the producer can flag edited photos (the loop can't
        // consult `index` for that — it is reset to empty for this load's fresh build-up).
        previousEnumeration.merge(index.assetsByID.mapValues(\.item)) { _, current in current }
        let previous = PhotoAssetsByID(assets: previousEnumeration)
        index = PhotoMonthIndex()
        hasCompletedFullEnumeration = false
        var clock = ContinuousClock.now
        var publishedFirstBatch = false
        let worker = changeWorker
        for await batch in Self.assetBatches(
            previous: previous,
            installFetchResult: { fetched in
                worker.install(fetched, generation: nextFetchGeneration)
            })
        {
            guard generation == token, !Task.isCancelled else { return }
            if batch.hasFetchResult { hasFetchResult = true }
            if let total = batch.totalCount { totalAssetCount = total }
            // Edited photos' cached thumbnails miss on their own: the key carries the revision.
            matches.invalidateMatches(for: batch.modifiedIDs)
            for id in batch.modifiedIDs {
                checked.remove(id)
                deferredCloudIDs.remove(id)
            }
            index.append(batch.assets)
            // `count` is cheap (an `Int`) and updates every batch so the "x of y photos" caption
            // stays live; `months`/`monthsRevision` — which drive ~450 SwiftUI grid re-diffs at
            // 200/batch on a 90k-photo library — publish at most every ~0.5s instead.
            count = index.count
            let now = ContinuousClock.now
            if !publishedFirstBatch || now - clock >= .milliseconds(500) {
                publishMonths()
                clock = now
                publishedFirstBatch = true
            }
            await Task.yield()
        }
        guard generation == token, !Task.isCancelled else { return }
        hasCompletedFullEnumeration = true
        matches.invalidateMatches(for: previous.assets.keys.filter { index.asset(for: $0) == nil })
        previousEnumeration = [:]
        checked.formIntersection(index.assetsByID.keys)
        deferredCloudIDs.formIntersection(index.assetsByID.keys)
        selectedIDs.removeAll { index.asset(for: $0) == nil }
        publishMonths()
        completedLoadingSteps.append("PhotoKit enumeration complete")
        guard !isAttachOnly, isParticipating, analysisStore != nil else {
            loadingStep =
                if isAttachOnly {
                    "Local photos ready"
                } else if isParticipating {
                    "Local photos ready; Cubby analysis unavailable"
                } else {
                    "Local photos ready; automatic matching is off"
                }
            return
        }
        await reconcileAnalysis(token: token, matches: matches, client: client, matchRefresh: matchRefresh)
    }

    private func publishMonths() {
        months = index.months.map { month in
            Month(id: month.id, assets: month.assets.map(\.asset), items: month.assets.map(\.item))
        }
        monthsRevision += 1
    }

    /// The tail of a load: prune stale analysis rows, wait for the remote match refresh, mark
    /// existing analysis, and (re)arm the hash scan. Shared by `refresh()` (a fresh PhotoKit
    /// enumeration) and `install(analysisStore:)` (the store attaching after PhotoKit has already
    /// finished enumerating — no PhotoKit read to redo). `matchRefresh` is the `Task` `refresh()`
    /// already started concurrently with its local read; `install` has none in flight, so this
    /// starts its own here instead.
    private func reconcileAnalysis(
        token: UUID, matches: PhotoMatchStore, client: CubbyClient, matchRefresh: Task<Void, Never>?
    ) async {
        guard generation == token, !Task.isCancelled, isParticipating, !isAttachOnly,
            let analysisStore
        else { return }
        let libraryRevision = monthsRevision
        loadingStep = "Reconciling on-device analysis"
        await pruneMissingAnalysis(analysisStore)
        guard generation == token, monthsRevision == libraryRevision, !Task.isCancelled else { return }
        isLoadingLibrary = false
        loadingStep = "Checking Cubby matches"
        let isParticipating = isParticipating
        let refreshTask =
            matchRefresh
            ?? Task { [weak matches] in
                guard isParticipating else { return }
                guard let matches else { return }
                await matches.refresh(client: client)
            }
        await refreshTask.value
        guard generation == token, monthsRevision == libraryRevision, !Task.isCancelled,
            isParticipating, !isAttachOnly
        else { return }
        // Badges are loaded by visible month below; a whole-library snapshot read makes a warm
        // launch proportional to the entire photo library even when only one month is on screen.
        let retryDeferredCloud = forceRematch
        if retryDeferredCloud { checked.removeAll() }
        let unchecked = months.flatMap(\.assets).filter { !checked.contains($0.localIdentifier) }
        let remaining =
            if retryDeferredCloud { unchecked } else {
                await seedSavedMatches(
                    unchecked, matches: matches, analysisStore: analysisStore, token: token)
            }
        guard generation == token, monthsRevision == libraryRevision, !Task.isCancelled,
            isParticipating, !isAttachOnly
        else { return }
        let deferred =
            (try? await analysisStore.deferredCloudHashes(for: remaining.map(\.localIdentifier))) ?? [:]
        guard generation == token, monthsRevision == libraryRevision, !Task.isCancelled,
            isParticipating, !isAttachOnly
        else { return }
        if retryDeferredCloud {
            try? await analysisStore.clearDeferredCloudHashes(Array(deferred.keys))
            guard generation == token, monthsRevision == libraryRevision, !Task.isCancelled,
                isParticipating, !isAttachOnly
            else { return }
            deferredCloudIDs = []
            forceRematch = false
        } else {
            deferredCloudIDs = Set(
                remaining.compactMap { asset in
                    guard let saved = deferred[asset.localIdentifier], saved == asset.modificationDate else {
                        return nil
                    }
                    return asset.localIdentifier
                })
        }
        startScan(
            remaining: remaining.filter { !deferredCloudIDs.contains($0.localIdentifier) },
            matches: matches, token: token)
    }

    /// Load badges for visible months and one neighbor on each side. A month is fetched once per
    /// library generation; the classification sweep publishes new badge results as it works.
    package func loadAnalysisBadges(visible: [Date], matches: PhotoMatchStore) async {
        guard let analysisStore else { return }
        let token = generation
        var wanted: Set<Date> = []
        for id in visible {
            guard let position = months.firstIndex(where: { $0.id == id }) else { continue }
            for neighbor in max(0, position - 1)...min(months.count - 1, position + 1) {
                wanted.insert(months[neighbor].id)
            }
        }
        let missing = wanted.subtracting(analysisBadgeMonths).subtracting(loadingAnalysisBadgeMonths)
        guard !missing.isEmpty else { return }
        loadingAnalysisBadgeMonths.formUnion(missing)
        defer { if generation == token { loadingAnalysisBadgeMonths.subtract(missing) } }
        let ids = months.filter { missing.contains($0.id) }
            .flatMap { $0.assets.map(\.localIdentifier) }
        guard
            let snapshots = try? await analysisStore.snapshots(
                for: ids, includeFullAnalysis: false), generation == token, !Task.isCancelled
        else { return }
        matches.markAnalysis(snapshots)
        analysisBadgeMonths.formUnion(missing)
    }

    /// Installs saved match results for every unedited photo, brought up to date with only the
    /// index entries that changed since they were saved (`PhotoMatchDelta`), and returns the
    /// photos that still need a full match: new, edited, or never matched. Re-matching the whole
    /// library against the whole index every launch was most of a warm launch's work.
    private func seedSavedMatches(
        _ unchecked: [PHAsset], matches: PhotoMatchStore, analysisStore: PhotoAnalysisStore, token: UUID
    ) async -> [PHAsset] {
        guard let host = matchHost, matches.hasIndex, !unchecked.isEmpty else { return unchecked }
        let (entries, indexRevision) = matches.indexSnapshot
        let libraryRevision = monthsRevision
        do {
            let state = try await analysisStore.matchState(host: host)
            let hashes = try await analysisStore.hashes(for: unchecked.map(\.localIdentifier))
            let delta = try PhotoMatchDelta(previous: state.indexDigests, current: entries)
            let partition = await Self.partitionSaved(
                PhotoAssets(assets: unchecked), saved: state.matches, hashes: hashes)
            let (queries, stored, cold) = (partition.queries, partition.stored, partition.cold)
            let updated =
                delta.isEmpty ? stored : try await PhotoMatchStore.apply(delta, to: stored, queries: queries)
            // The index moved while applying (a repair batch): leave everything to the full scan.
            guard generation == token, monthsRevision == libraryRevision, !Task.isCancelled,
                isParticipating, !isAttachOnly, matches.isCurrentIndex(indexRevision)
            else {
                return unchecked
            }
            if !delta.isEmpty {
                // Only rows the delta changed, with the snapshot they now reflect, atomically. On a
                // first run this writes just the snapshot, before the scan saves any rows.
                let changedRows = updated.compactMap { id, candidates -> StoredPhotoMatch? in
                    guard candidates != stored[id], let asset = index.asset(for: id)?.asset else {
                        return nil
                    }
                    return Self.storedMatch(for: asset, candidates: candidates)
                }
                try await analysisStore.applyMatchDelta(
                    host: host, matches: changedRows,
                    indexDigests: Dictionary(uniqueKeysWithValues: entries.map { ($0.id, $0.matchDigest) }))
                guard generation == token, monthsRevision == libraryRevision, !Task.isCancelled,
                    isParticipating, !isAttachOnly, matches.isCurrentIndex(indexRevision)
                else { return unchecked }
            }
            matches.seedServerMatches(
                updated.reduce(into: [:]) { seeded, element in
                    if let query = queries[element.key] { seeded[element.key] = (query, element.value) }
                })
            checked.formUnion(updated.keys)
            return cold
        } catch {
            Diagnostics.report(error, context: "photos.savedMatches.load")
            return unchecked
        }
    }

    private static func storedMatch(for asset: PHAsset, candidates: [DedupCandidate]) -> StoredPhotoMatch {
        StoredPhotoMatch(
            localIdentifier: asset.localIdentifier, modificationDate: asset.modificationDate,
            hashRevision: PerceptualHash64.algorithmRevision, candidates: candidates)
    }

    /// Persists results the scan just published so the next launch can seed them.
    private func saveMatches(_ published: [String: [DedupCandidate]]) async {
        guard let host = matchHost, let analysisStore, !published.isEmpty else { return }
        let rows = published.compactMap { id, candidates in
            index.asset(for: id).map { Self.storedMatch(for: $0.asset, candidates: candidates) }
        }
        do {
            try await analysisStore.saveMatches(host: host, rows)
        } catch {
            Diagnostics.report(error, context: "photos.savedMatches.save")
        }
    }

    /// The background hash scan, factored out of `reconcileAnalysis` so `applyLibraryChange`
    /// can re-arm it for just-changed/newly-inserted assets after a delta apply, without redoing
    /// the whole reconciliation. `remaining` must already exclude `checked` ids.
    private func startScan(remaining: [PHAsset], matches: PhotoMatchStore, token: UUID) {
        guard generation == token, !Task.isCancelled, isParticipating, !isAttachOnly else { return }
        let completedCount = count - remaining.count
        scannedCount = completedCount
        // A delta re-arm (`applyLibraryChange`) keeps the same `generation`, so the previous scan
        // must be cancelled here, and `isScanning` is owned by `scanID` rather than `token` —
        // otherwise the superseded scan's `defer` clears it while the new scan is still running.
        scanTask?.cancel()
        guard !remaining.isEmpty else {
            scanTask = nil
            isScanning = false
            return
        }
        let scanID = UUID()
        currentScanID = scanID
        scanTask = Task { [weak self] in
            guard let self else { return }
            guard !Task.isCancelled, generation == token else { return }
            guard let analysisStore else { return }
            isScanning = true
            defer { if currentScanID == scanID { isScanning = false } }
            // Let visible cells enqueue their user-initiated requests before the utility scan.
            do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
            // One batch read for the whole remaining set instead of one actor round trip per
            // asset — `query(_:preloaded:)` treats a miss here as "looked up, absent" (see its
            // doc comment) and never falls back to a per-id store read for anything in `remaining`.
            let preloadedHashes =
                (try? await analysisStore.hashes(for: remaining.map(\.localIdentifier))) ?? [:]
            // Warm path: photos with a still-valid cached fingerprint need no image work, so they
            // register in large chunks. Each `registerBatch` bumps `matches.revision`, which
            // invalidates the grid's filter caches — at 32 per batch that was ~2,800 bumps on a
            // 90k-photo library and most of this stage's time on every launch.
            var uncached: [PHAsset] = []
            var warm: [String: HashQuery] = [:]
            var warmDone = 0
            @MainActor func flushWarm() async -> Bool {
                guard !warm.isEmpty else { return true }
                let published = await matches.registerBatch(warm)
                guard generation == token else { return false }
                for id in warm.keys where published[id] == nil { matches.markCheckCancelled(for: id) }
                guard !Task.isCancelled else { return false }
                checked.formUnion(published.keys)
                await saveMatches(published)
                guard generation == token, !Task.isCancelled else { return false }
                warmDone += warm.count
                scannedCount = completedCount + warmDone
                warm = [:]
                await Task.yield()
                return true
            }
            let warmQueries = await Self.warmQueries(
                for: PhotoAssets(assets: remaining), preloaded: preloadedHashes)
            guard !Task.isCancelled, generation == token else { return }
            for asset in remaining where !checked.contains(asset.localIdentifier) {
                if let query = warmQueries[asset.localIdentifier] {
                    warm[asset.localIdentifier] = query
                    if warm.count >= 2_000, !(await flushWarm()) { return }
                } else {
                    uncached.append(asset)
                }
            }
            guard await flushWarm() else { return }
            let uncachedBase = completedCount + warmDone
            var pending: [String: HashQuery] = [:]
            defer {
                if generation == token {
                    for id in pending.keys { matches.markCheckCancelled(for: id) }
                }
            }
            @MainActor func flushPending() async -> Bool {
                let published = await matches.registerBatch(pending)
                guard generation == token, !Task.isCancelled else { return false }
                checked.formUnion(published.keys)
                for id in pending.keys where published[id] == nil { matches.markCheckCancelled(for: id) }
                pending = [:]
                await saveMatches(published)
                return generation == token && !Task.isCancelled
            }
            for (offset, asset) in uncached.enumerated() {
                guard !Task.isCancelled, generation == token else { return }
                // Visible cells may finish work after this scan's snapshot was taken.
                if checked.contains(asset.localIdentifier) { continue }
                matches.markChecking(for: asset.localIdentifier)
                do {
                    pending[asset.localIdentifier] =
                        try await query(asset, preloaded: .some(preloadedHashes[asset.localIdentifier]))
                } catch is CancellationError {
                    if generation == token { matches.markCheckCancelled(for: asset.localIdentifier) }
                    return
                } catch {
                    guard generation == token else { return }
                    if Task.isCancelled {
                        matches.markCheckCancelled(for: asset.localIdentifier)
                        return
                    }
                    // device-error-ok: the photo library
                    matches.markUnavailable(for: asset.localIdentifier, message: error.localizedDescription)
                    if PhotoLibraryFailure.isCloudUnavailable(error) {
                        deferredCloudIDs.insert(asset.localIdentifier)
                        try? await analysisStore.deferCloudHash(
                            localIdentifier: asset.localIdentifier, modificationDate: asset.modificationDate)
                    } else {
                        Diagnostics.report(error, context: "photos.match.prepare")
                    }
                }
                // Coalesce progress even when cloud-only assets cannot be fingerprinted.
                if offset.isMultiple(of: 32) || offset == uncached.count - 1 {
                    scannedCount = uncachedBase + offset + 1
                }
                if pending.count >= 32, !(await flushPending()) { return }
                await Task.yield()
            }
            if !pending.isEmpty { _ = await flushPending() }
        }
    }

    /// The sweep looks up a `PHAsset` by the identifier its scheduler ordered, without owning a
    /// second copy of the index.
    package func asset(for localIdentifier: String) -> PHAsset? { index.asset(for: localIdentifier)?.asset }

    // MARK: - Grid thumbnails

    /// A cached grid frame for a tile, read synchronously so a cell can draw it on its first
    /// body pass. `nil` when this revision at this size has not been decoded yet.
    package func cachedGridThumbnail(
        localIdentifier: String, modificationStamp: TimeInterval, pixelSize: Int
    ) -> CGImage? {
        thumbnailCache.image(
            for: PhotoThumbnailKey(
                localIdentifier: localIdentifier, modificationStamp: modificationStamp, pixelSize: pixelSize))
    }

    /// A display-only grid tile at `pixelSize` (square, `.aspectFill`). Never hashes and never
    /// touches `PhotoMatchStore`; call `prioritizeMatchCheck` on scroll idle for that.
    /// `degraded` may fire with a fast low-resolution frame before the final one.
    package func gridThumbnail(
        for item: PhotoGridAssetItem, pixelSize: Int, network: Bool = false,
        degraded: ((CGImage) -> Void)? = nil
    ) async throws -> CGImage {
        let key = PhotoThumbnailKey(
            localIdentifier: item.id, modificationStamp: item.modificationStamp, pixelSize: pixelSize)
        if let cached = thumbnailCache.image(for: key) { return cached }
        guard let asset = index.asset(for: item.id)?.asset else { throw PhotoLibraryFailure.assetUnavailable }
        return try await loadGridImage(asset, key: key, network: network, degraded: degraded)
    }

    /// `gridThumbnail(for:pixelSize:)` for callers that hold a `PHAsset` (a picker over an asset
    /// that is not in the library index). Reads `modificationDate` for the cache key.
    package func gridThumbnail(
        for asset: PHAsset, pixelSize: Int, network: Bool = false, degraded: ((CGImage) -> Void)? = nil
    ) async throws -> CGImage {
        let key = PhotoThumbnailKey(
            localIdentifier: asset.localIdentifier,
            modificationStamp: PhotoGridAssetItem.stamp(for: asset.modificationDate), pixelSize: pixelSize)
        if let cached = thumbnailCache.image(for: key) { return cached }
        return try await loadGridImage(asset, key: key, network: network, degraded: degraded)
    }

    /// Shares one in-flight PhotoKit request per key; cancelling the requesting task cancels it.
    private func loadGridImage(
        _ asset: PHAsset, key: PhotoThumbnailKey, network: Bool, degraded: ((CGImage) -> Void)?
    ) async throws -> CGImage {
        if let task = visibleWork[key] { return try await task.value }
        let token = generation
        let pixelSize = key.pixelBucket
        let task = Task {
            let stream = await PhotoLibraryIO.shared.gridThumbnail(
                for: asset, pixelSize: pixelSize, network: network)
            var last: CGImage?
            for try await frame in stream {
                try Task.checkCancellation()
                last = frame
                degraded?(frame)
            }
            try Task.checkCancellation()
            guard let last else { throw PhotoLibraryFailure.cloudUnavailable }
            return last
        }
        visibleWork[key] = task
        defer { if generation == token, visibleWork[key] == task { visibleWork[key] = nil } }
        let image = try await withTaskCancellationHandler {
            try await task.value
        } onCancel: {
            task.cancel()
        }
        try Task.checkCancellation()
        if generation == token { thumbnailCache.insert(image, for: key) }
        return image
    }

    /// Preheats the grid's visible tiles plus lookahead (by id, in display order). Call as the
    /// visible range changes; only the difference from the previous window is started/stopped.
    package func updatePreheatWindow(ids: [String], pixelSize: Int) {
        let assets = PhotoAssets(assets: ids.compactMap { index.asset(for: $0)?.asset })
        let previous = preheatTask
        preheatTask = Task {
            await previous?.value
            await PhotoLibraryIO.shared.updatePreheatWindow(assets: assets.assets, pixelSize: pixelSize)
        }
    }

    package func stopPreheating() {
        let previous = preheatTask
        preheatTask = Task {
            await previous?.value
            await PhotoLibraryIO.shared.stopPreheating()
        }
    }

    // MARK: - Scroll-idle matching

    /// Most photos a single viewport check hashes; the background scan covers the rest.
    private static let priorityCheckLimit = 96

    /// Hashes and matches the given (visible) photos ahead of the background scan. Call on
    /// scroll idle (~150ms debounce) with the visible ids instead of hashing in every cell's
    /// `.task`. A newer call replaces an unfinished one; photos already checked, deferred to
    /// iCloud, or with a known result are skipped.
    package func prioritizeMatchCheck(
        for assetIDs: [String], matches: PhotoMatchStore, isAttach: Bool = false
    ) {
        let previous = priorityTask
        previous?.cancel()
        guard hasFullAccess, isAttach || (isParticipating && analysisStore != nil) else { return }
        var seen: Set<String> = []
        let wanted = assetIDs.filter { id in
            seen.insert(id).inserted && !checked.contains(id) && !deferredCloudIDs.contains(id)
                && !matches.hasKnownResult(for: id)
        }.prefix(Self.priorityCheckLimit)
        guard !wanted.isEmpty else { return }
        let token = generation
        priorityIsAttach = isAttach
        priorityTask = Task { [weak self] in
            await previous?.value
            guard let self else { return }
            var queries: [String: HashQuery] = [:]
            for id in wanted {
                guard !Task.isCancelled, generation == token, isAttach || isParticipating else { break }
                guard !checked.contains(id), !matches.hasKnownResult(for: id),
                    let asset = index.asset(for: id)?.asset
                else { continue }
                matches.markChecking(for: id)
                do {
                    queries[id] = try await query(asset, persist: !isAttach)
                } catch is CancellationError {
                    if generation == token { matches.markCheckCancelled(for: id) }
                    break
                } catch {
                    guard generation == token else { return }
                    if Task.isCancelled {
                        matches.markCheckCancelled(for: id)
                        break
                    }
                    // device-error-ok: the photo library
                    matches.markUnavailable(for: id, message: error.localizedDescription)
                    if PhotoLibraryFailure.isCloudUnavailable(error) {
                        if !isAttach {
                            deferredCloudIDs.insert(id)
                            try? await analysisStore?.deferCloudHash(
                                localIdentifier: id, modificationDate: asset.modificationDate)
                        }
                    } else {
                        Diagnostics.report(error, context: "photos.match.prepare")
                    }
                }
            }
            guard !queries.isEmpty, generation == token else { return }
            if Task.isCancelled {
                for id in queries.keys { matches.markCheckCancelled(for: id) }
                return
            }
            let published = await matches.registerBatch(queries)
            guard generation == token else { return }
            for id in queries.keys where published[id] == nil { matches.markCheckCancelled(for: id) }
            if !isAttach, isParticipating, !Task.isCancelled {
                checked.formUnion(published.keys)
                await saveMatches(published)
            }
        }
    }

    // MARK: - Sources

    /// Switches the grid source. `.allPhotos` clears the filter; any other source resolves its
    /// member ids off the main actor and filters the existing whole-library index. Never
    /// re-enumerates the library and never prunes: see `PhotoLibrarySource.allowsPruneMissing`.
    package func setSource(_ source: PhotoLibrarySource) async {
        sourceTask?.cancel()
        sourceTask = nil
        self.source = source
        guard source != .allPhotos else {
            sourceMemberIDs = nil
            sourceRevision += 1
            return
        }
        let task = Task { [weak self] in
            let members = await PhotoLibrarySourceResolver.memberIDs(for: source)
            guard let self, !Task.isCancelled, self.source == source else { return }
            sourceMemberIDs = members
            sourceRevision += 1
        }
        sourceTask = task
        await task.value
    }

    /// Loads non-empty user albums and smart albums for the source picker.
    package func loadAlbums() async {
        guard hasFullAccess else {
            availableAlbums = []
            return
        }
        let albums = await PhotoLibrarySourceResolver.albums()
        guard !Task.isCancelled else { return }
        availableAlbums = albums
        // A selected album that was deleted or emptied falls back to the whole library.
        if case .album(let id, _) = source, !albums.contains(where: { $0.id == id }) {
            await setSource(.allPhotos)
        }
    }

    /// Re-resolves a filtered source after a library change (an album edit, a new favorite).
    private func refreshSourceMembership() {
        guard source != .allPhotos else { return }
        let source = source
        sourceTask?.cancel()
        sourceTask = Task { [weak self] in
            let members = await PhotoLibrarySourceResolver.memberIDs(for: source)
            guard let self, !Task.isCancelled, self.source == source, members != sourceMemberIDs else {
                return
            }
            sourceMemberIDs = members
            sourceRevision += 1
        }
    }

    /// The ids `pruneMissing` may treat as the complete library, or `nil` when the index was not
    /// enumerated from the whole unfiltered library, or that enumeration never finished, and
    /// pruning must not run.
    nonisolated static func pruneLiveIDs(
        indexedSource: PhotoLibrarySource, indexedIDs: some Collection<String>,
        hasCompletedFullEnumeration: Bool
    ) -> Set<String>? {
        guard indexedSource.allowsPruneMissing, hasCompletedFullEnumeration else { return nil }
        return Set(indexedIDs)
    }

    private func pruneMissingAnalysis(_ analysisStore: PhotoAnalysisStore) async {
        guard
            let live = Self.pruneLiveIDs(
                indexedSource: indexedSource, indexedIDs: index.assetsByID.keys,
                hasCompletedFullEnumeration: hasCompletedFullEnumeration)
        else { return }
        do {
            try await analysisStore.pruneMissing(live)
        } catch {
            Diagnostics.report(error, context: "photos.analysisStore.prune")
        }
    }

    package func selection(_ ids: [String]) async throws -> [PhotoSelectionItem] {
        var items: [PhotoSelectionItem] = []
        selectionProgress = 0
        for (offset, id) in ids.enumerated() {
            try Task.checkCancellation()
            guard let asset = index.asset(for: id)?.asset else { continue }
            // Explicit selection may retrieve iCloud data; the grid and scan never do.
            let image = try await PhotoLibraryIO.shared.thumbnail(for: asset, network: true) {
                [weak self] fraction in
                Task { @MainActor in
                    self?.selectionProgress = (Double(offset) + fraction) / Double(max(1, ids.count))
                }
            }
            selectionProgress = Double(offset + 1) / Double(max(1, ids.count))
            items.append(PhotoSelectionItem(asset: asset, preview: image))
        }
        return items
    }

    package nonisolated func photoLibraryDidChange(_ changeInstance: PHChange) {
        changeWorker.enqueue(changeInstance)
        Task { @MainActor [weak self] in
            guard let self else { return }
            hasPendingLibraryChanges = true
            libraryChangeTask?.cancel()
            // Leave the scan running while iCloud sends bursts of library changes; with no
            // active Photos tab the queue simply waits for `resume`.
            libraryChangeTask = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(750)) } catch { return }
                // A filtered source follows album edits and new favorites even with no tab active.
                self?.refreshSourceMembership()
                guard let self, !Task.isCancelled, let (matches, client, _) = clients.values.first else {
                    return
                }
                libraryChangeTask = nil
                await self.applyLibraryChanges(matches: matches, client: client)
            }
        }
    }

    /// Applies queued PhotoKit changes as deltas into `index` instead of a full `refresh()`, so an
    /// iCloud sync burst on a 90k-photo library does not repeatedly reload everything. PhotoKit
    /// diffing (`PHChange.changeDetails(for:)`), asset date extraction, and releasing the previous
    /// `PHFetchResult` (`-[PHBatchFetchingArray dealloc]`) all run on `changeWorker`'s background
    /// queue so `@MainActor` only applies lightweight value-type deltas.
    private func applyLibraryChanges(matches: PhotoMatchStore, client: CubbyClient) async {
        guard !isApplyingLibraryChanges else { return }
        isApplyingLibraryChanges = true
        defer { isApplyingLibraryChanges = false }

        let token = generation
        while true {
            var applied = false
            var invalidatedIDs: [String] = []

            while true {
                // Mid-load, `index` is still being filled from the load's own snapshot: a delta
                // applied now would be overwritten (removed assets re-appended by later batches),
                // so restart. An interrupted load's partial `index` takes no deltas either.
                guard !isLoadingLibrary, hasCompletedFullEnumeration, hasFetchResult else {
                    await refresh(matches: matches, client: client)
                    return
                }
                hasPendingLibraryChanges = false
                let drainedFetch = fetchGeneration
                let outcome = await changeWorker.drainPendingChanges(
                    expectedGeneration: drainedFetch, maxCount: 200)
                guard generation == token, !Task.isCancelled else {
                    if fetchGeneration == drainedFetch {
                        // The worker consumed changes that this actor did not apply.
                        // A later session must enumerate instead of trusting this snapshot.
                        hasFetchResult = false
                    }
                    return
                }
                switch outcome {
                case .noChanges:
                    break
                case .missingSnapshot, .requiresFullRefresh:
                    hasFetchResult = false
                    await refresh(matches: matches, client: client)
                    return
                case .incremental(let steps):
                    if steps.contains(where: { !$0.invalidatedIDs.isEmpty }) {
                        scanTask?.cancel()
                        priorityTask?.cancel()
                    }
                    for step in steps {
                        matches.invalidateMatches(for: step.invalidatedIDs)
                        for id in step.invalidatedIDs {
                            checked.remove(id)
                            deferredCloudIDs.remove(id)
                            invalidatedIDs.append(id)
                        }
                        if !step.removedIDs.isEmpty {
                            selectedIDs.removeAll { step.removedIDs.contains($0) }
                        }
                        index.apply(
                            removed: step.removed,
                            inserted: step.inserted,
                            changed: step.changed)
                    }
                    applied = true
                }
                guard hasPendingLibraryChanges else { break }
            }

            if applied {
                count = index.count
                totalAssetCount = index.count
                publishMonths()
                try? await analysisStore?.clearDeferredCloudHashes(invalidatedIDs)
                guard generation == token, !Task.isCancelled else { return }
                if !isAttachOnly, isParticipating, let analysisStore {
                    await pruneMissingAnalysis(analysisStore)
                    guard generation == token, !Task.isCancelled else { return }
                    // Re-arm the scan for whatever is still unchecked (the newly inserted/changed
                    // assets, plus anything a prior scan hadn't reached yet) rather than only the
                    // delta itself — a changed asset's `checked` entry was already cleared above.
                    let remaining = months.flatMap(\.assets).filter {
                        !checked.contains($0.localIdentifier)
                            && !deferredCloudIDs.contains($0.localIdentifier)
                    }
                    startScan(remaining: remaining, matches: matches, token: token)
                }
            }

            guard hasPendingLibraryChanges, generation == token, !Task.isCancelled else { return }
        }
    }

    /// `preloaded` is tri-state, from a batch `PhotoAnalysisStore.hashes(for:)` read: the outer
    /// optional is whether the batch looked this id up at all, the inner one whether it found a
    /// hash. The scan loop always supplies the outer layer (`.some(preloadedHashes[id])`), so a
    /// miss there — `.some(nil)`, "looked up, absent" — skips straight to computing a fresh hash
    /// instead of repeating a per-id store round trip the batch already answered. The single-cell
    /// `thumbnail(_:matches:degraded:)` path never supplies it (bare `nil`, "not looked up"), so
    /// that per-id round trip still runs there.
    private func query(
        _ asset: PHAsset, preloaded: PhotoHashRecord?? = nil, persist: Bool = true
    ) async throws -> HashQuery {
        let token = generation
        let id = asset.localIdentifier
        let hash: PerceptualHash64
        if let looked = preloaded, let record = looked, Self.isCurrent(record, for: asset) {
            hash = record.perceptualHash
        } else if preloaded == nil,
            let cached = try? await analysisStore?.hash(for: id, modificationDate: asset.modificationDate)
        {
            hash = cached
        } else {
            // Fingerprints use an independent final-quality, full-frame request. Grid cache
            // entries must never become canonical hashes if display sizing/cropping changes.
            let source = try await PhotoLibraryIO.shared.hashImage(for: asset)
            hash = try await Task.detached(priority: .utility) { try PerceptualHash64.compute(source) }.value
            if persist {
                guard !Task.isCancelled, generation == token else { throw CancellationError() }
                try? await analysisStore?.upsertHash(
                    localIdentifier: id, modificationDate: asset.modificationDate, perceptualHash: hash)
            }
        }
        guard !Task.isCancelled, generation == token else { throw CancellationError() }
        deferredCloudIDs.remove(id)
        return Self.hashQuery(for: asset, hash: hash)
    }

    /// Saved results split into those still valid for the unedited photo and the photos that
    /// need a full match.
    private struct SavedPartition: @unchecked Sendable {
        // `@unchecked Sendable`: see `AssetBatch`; built once off the main actor, then only read.
        var queries: [String: HashQuery] = [:]
        var stored: [String: [DedupCandidate]] = [:]
        var cold: [PHAsset] = []
    }

    /// Off the main actor: each check reads `PHAsset.modificationDate` and pixel size, which
    /// PhotoKit faults in from its store. Across a large library that blocked the main thread
    /// for seconds (CUBBY-APPLE-AC, CUBBY-APPLE-94).
    @concurrent
    private nonisolated static func partitionSaved(
        _ unchecked: PhotoAssets, saved: [String: StoredPhotoMatch], hashes: [String: PhotoHashRecord]
    ) async -> SavedPartition {
        var partition = SavedPartition()
        for asset in unchecked.assets {
            let id = asset.localIdentifier
            if let match = saved[id], match.modificationDate == asset.modificationDate,
                match.hashRevision == PerceptualHash64.algorithmRevision,
                let record = hashes[id], isCurrent(record, for: asset)
            {
                partition.queries[id] = hashQuery(for: asset, hash: record.perceptualHash)
                partition.stored[id] = match.candidates
            } else {
                partition.cold.append(asset)
            }
        }
        return partition
    }

    /// The match query for every asset whose stored fingerprint is still current, built off the
    /// main actor for the same reason as `partitionSaved`.
    @concurrent
    private nonisolated static func warmQueries(
        for assets: PhotoAssets, preloaded: [String: PhotoHashRecord]
    ) async -> [String: HashQuery] {
        var queries: [String: HashQuery] = [:]
        for asset in assets.assets {
            guard !Task.isCancelled else { break }
            if let record = preloaded[asset.localIdentifier], isCurrent(record, for: asset) {
                queries[asset.localIdentifier] = hashQuery(for: asset, hash: record.perceptualHash)
            }
        }
        return queries
    }

    private nonisolated static func isCurrent(_ record: PhotoHashRecord, for asset: PHAsset) -> Bool {
        record.hashRevision == PerceptualHash64.algorithmRevision
            && record.modificationDate == asset.modificationDate
    }

    private nonisolated static func hashQuery(for asset: PHAsset, hash: PerceptualHash64) -> HashQuery {
        let ratio =
            Double(max(asset.pixelWidth, asset.pixelHeight))
            / Double(max(1, min(asset.pixelWidth, asset.pixelHeight)))
        return HashQuery(
            perceptualHash: hash, aspectRatio: ratio,
            sourceFingerprint: SourceFingerprint(hash: hash, aspectRatio: ratio))
    }

    private func stopWork() {
        libraryChangeTask?.cancel(); libraryChangeTask = nil
        generation = UUID()
        analysisBadgeMonths = []
        loadingAnalysisBadgeMonths = []
        scanTask?.cancel(); scanTask = nil
        priorityTask?.cancel()
        for task in visibleWork.values { task.cancel() }
        visibleWork = [:]
        isScanning = false
        isLoadingLibrary = false
        scannedCount = 0
    }

    /// PhotoKit's fetch result is enumerated off the UI actor. The stream publishes 200 assets at
    /// a time so the main actor can render between batches instead of receiving one giant array.
    /// The `PHFetchResult` itself is installed straight into `changeWorker` off the main actor so
    /// it never enters or deallocates on `@MainActor`.
    private struct AssetBatch: @unchecked Sendable {
        // `@unchecked Sendable`: `PHAsset` is not itself annotated `Sendable` in this SDK, but
        // Apple documents it as safe to use from any thread — this batch is produced once on a
        // detached task and handed to a single `AsyncStream` consumer, never mutated concurrently.
        let assets: [PhotoLibraryAsset]
        let totalCount: Int?
        let hasFetchResult: Bool
        /// Assets the previous load held with a different `modificationDate`: edited photos.
        let modifiedIDs: [String]
    }

    /// `PHAsset`s handed to work off the main actor; `@unchecked Sendable` as `AssetBatch`.
    private struct PhotoAssets: @unchecked Sendable {
        let assets: [PHAsset]
    }

    private struct PhotoAssetsByID: Sendable {
        let assets: [String: PhotoGridAssetItem]
    }

    /// Every asset's dates are read here, off the main actor, into its `PhotoGridAssetItem`:
    /// reading `creationDate`/`modificationDate` on the main actor faulted every asset in from
    /// PhotoKit's store. `previous` is compared against those items, never against `PHAsset`s.
    private static func assetBatches(
        previous: PhotoAssetsByID,
        installFetchResult: @escaping @Sendable (PHFetchResult<PHAsset>) -> Void
    ) -> AsyncStream<AssetBatch> {
        AsyncStream { continuation in
            let producer = Task.detached(priority: .userInitiated) {
                func modifiedIDs(_ batch: [PhotoLibraryAsset]) -> [String] {
                    batch.compactMap { asset in
                        guard let old = previous.assets[asset.item.id],
                            old.modificationStamp != asset.item.modificationStamp
                        else { return nil }
                        return asset.item.id
                    }
                }
                let options = PHFetchOptions()
                options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
                let fetched = PHAsset.fetchAssets(with: .image, options: options)
                installFetchResult(fetched)
                let totalCount = fetched.count
                var batch: [PhotoLibraryAsset] = []
                var isFirstBatch = true
                fetched.enumerateObjects { asset, _, stop in
                    guard !Task.isCancelled else { stop.pointee = true; return }
                    batch.append(PhotoLibraryAsset(asset))
                    if batch.count == 200 {
                        continuation.yield(
                            AssetBatch(
                                assets: batch, totalCount: isFirstBatch ? totalCount : nil,
                                hasFetchResult: isFirstBatch, modifiedIDs: modifiedIDs(batch)))
                        isFirstBatch = false
                        batch.removeAll(keepingCapacity: true)
                    }
                }
                if !batch.isEmpty, !Task.isCancelled {
                    continuation.yield(
                        AssetBatch(
                            assets: batch, totalCount: isFirstBatch ? totalCount : nil,
                            hasFetchResult: isFirstBatch, modifiedIDs: modifiedIDs(batch)))
                } else if isFirstBatch, !Task.isCancelled {
                    // Empty library: still surface `hasFetchResult` so `canResume` can diff newly
                    // added photos later without a full reload.
                    continuation.yield(
                        AssetBatch(
                            assets: [], totalCount: totalCount,
                            hasFetchResult: true, modifiedIDs: []))
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in producer.cancel() }
        }
    }
}

/// Transfers a non-`Sendable` PhotoKit reference (`PHFetchResult` / `PHChange`) to the serial
/// background queue that exclusively owns it.
nonisolated private struct PhotoKitTransferBox<Value>: @unchecked Sendable {
    let value: Value
    init(_ value: Value) { self.value = value }
}

/// Owns the active `FetchResult` snapshot and queued `Change`s on a dedicated serial background
/// queue so PhotoKit diffing (`PHChange.changeDetails(for:)`), asset metadata extraction, and
/// `-[PHBatchFetchingArray dealloc]` never run on the main thread (CUBBY-APPLE-8G).
nonisolated package final class PhotoLibraryChangeWorker<
    FetchResult: AnyObject,
    Change,
    Asset: Sendable
>: @unchecked Sendable {
    package struct Step: Sendable {
        package let removed: [Asset]
        package let inserted: [Asset]
        package let changed: [Asset]
        package let invalidatedIDs: [String]
        package let removedIDs: Set<String>

        package init(
            removed: [Asset], inserted: [Asset], changed: [Asset],
            invalidatedIDs: [String], removedIDs: Set<String>
        ) {
            self.removed = removed
            self.inserted = inserted
            self.changed = changed
            self.invalidatedIDs = invalidatedIDs
            self.removedIDs = removedIDs
        }
    }

    package enum StepOutcome {
        case noChanges
        case requiresFullRefresh
        case incremental(next: FetchResult, step: Step)
    }

    package enum DiffOutcome: Sendable {
        case noChanges
        case missingSnapshot
        case requiresFullRefresh
        case incremental([Step])
    }

    package typealias DiffStep = @Sendable (FetchResult, Change) -> StepOutcome

    private let queue: DispatchQueue
    private let diffStep: DiffStep
    // All mutable state below is accessed exclusively on `queue`.
    private var expectedGeneration: UUID?
    private var current: (generation: UUID, result: FetchResult)?
    private var pendingChanges: [Change] = []

    package init(
        label: String = "com.cubby.photo-library-changes",
        diffStep: @escaping DiffStep
    ) {
        self.queue = DispatchQueue(label: label, qos: .userInitiated)
        self.diffStep = diffStep
    }

    deinit {
        let oldSnapshot = current
        let oldChanges = pendingChanges
        current = nil
        pendingChanges = []
        if oldSnapshot != nil || !oldChanges.isEmpty {
            let boxed = PhotoKitTransferBox((oldSnapshot, oldChanges))
            // Guarantees `PHFetchResult` / `PHChange` deallocate off the main thread even when
            // `PhotoLibraryStore` itself is released on `@MainActor`.
            queue.async { _ = boxed.value }
        }
    }

    /// Starts a new fetch generation, clearing any prior snapshot and queued changes off the
    /// caller's thread.
    package func prepare(generation: UUID) {
        queue.async {
            self.expectedGeneration = generation
            self.current = nil
            self.pendingChanges = []
        }
    }

    /// Installs a freshly fetched snapshot if `generation` is still active; otherwise releases it
    /// on the background queue.
    package func install(_ result: FetchResult, generation: UUID) {
        let boxed = PhotoKitTransferBox(result)
        queue.async {
            guard self.expectedGeneration == generation else { return }
            self.current = (generation, boxed.value)
        }
    }

    /// Releases the stored snapshot and queued changes on the background queue.
    package func clear(nextGeneration: UUID) {
        queue.async {
            self.expectedGeneration = nextGeneration
            self.current = nil
            self.pendingChanges = []
        }
    }

    /// Appends one incoming library change on the background queue without hopping to `@MainActor`.
    package func enqueue(_ change: Change) {
        let boxed = PhotoKitTransferBox(change)
        queue.async {
            self.pendingChanges.append(boxed.value)
        }
    }

    /// Drains queued changes in FIFO order against the stored snapshot on the background queue.
    /// Any replaced or discarded snapshot is released on `queue`, never on the main thread.
    package func drainPendingChanges(expectedGeneration: UUID, maxCount: Int) async -> DiffOutcome {
        await withCheckedContinuation { continuation in
            queue.async {
                let changes = self.pendingChanges
                self.pendingChanges = []
                guard !changes.isEmpty else {
                    continuation.resume(returning: .noChanges)
                    return
                }
                guard changes.count <= maxCount else {
                    self.current = nil
                    continuation.resume(returning: .requiresFullRefresh)
                    return
                }
                guard let stored = self.current, stored.generation == expectedGeneration else {
                    continuation.resume(returning: .missingSnapshot)
                    return
                }
                var active = stored.result
                var steps: [Step] = []
                for change in changes {
                    switch self.diffStep(active, change) {
                    case .noChanges:
                        continue
                    case .requiresFullRefresh:
                        self.current = nil
                        continuation.resume(returning: .requiresFullRefresh)
                        return
                    case .incremental(let next, let step):
                        steps.append(step)
                        active = next
                    }
                }
                guard !steps.isEmpty else {
                    continuation.resume(returning: .noChanges)
                    return
                }
                self.current = (expectedGeneration, active)
                continuation.resume(returning: .incremental(steps))
            }
        }
    }
}

/// One indexed library asset with its value-type tile descriptor, read once when it is indexed.
/// `PhotoMonthIndex` groups by the descriptor, so indexing never re-reads the `PHAsset`.
nonisolated struct PhotoLibraryAsset: PhotoMonthAsset, @unchecked Sendable {
    // `@unchecked Sendable`: see `PhotoLibraryStore.AssetBatch`; built once, then only read.
    let asset: PHAsset
    let item: PhotoGridAssetItem

    nonisolated init(_ asset: PHAsset) {
        self.asset = asset
        self.item = PhotoGridAssetItem(
            id: asset.localIdentifier, modificationDate: asset.modificationDate,
            creationDate: asset.creationDate)
    }

    var localIdentifier: String { item.id }
    var creationDate: Date? { item.creationDate }
}

import CoreGraphics
import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// Read-only data for the photo inspector. The root reads analysis-cache state separately; this
/// transient server-match store does not reach into `PhotoAnalysisStore`.
package struct PhotoMatchInspectorSnapshot: Sendable {
    package let capturedAt: Date
    package let gridState: PhotoGridCellState
    package let registeredQuery: HashQuery?
    package let candidates: [DedupCandidate]
    package let entries: [ImageHashEntry]
    package let entriesLoaded: Int
    package let totalEntries: Int
    package let remainingEntries: Int
    package let hasIndex: Bool
    package let isLoading: Bool
    package let checked: Bool
    package let coverage: String
    package let serverError: String?
    /// A photo-local hash/download failure, distinct from a failed server index refresh.
    package let matchError: String?
}

/// One record a library photo is linked to (strong) or may belong to (possible).
package struct PhotoMatchOwner: Hashable, Sendable {
    package let shortcode: String
    /// The record's own name from synced metadata (`PhotoMatchStore.setOwnerDisplayNames`).
    package let displayName: String?
    /// The record's kind ("Meal", "Task"), always available from the shortcode prefix.
    package let kindName: String

    package init(shortcode: String, displayName: String?) {
        self.shortcode = shortcode
        self.displayName = displayName?.isEmpty == false ? displayName : nil
        self.kindName = PhotoGridBadge.ownerName(for: shortcode)
    }

    /// What to show a person: the record's name, else its kind. Never the raw shortcode.
    package var label: String { displayName ?? kindName }
}

/// A photo's direct (strong) and possible owners, distinct and sorted by shortcode.
package struct PhotoMatchOwners: Hashable, Sendable {
    package let direct: [PhotoMatchOwner]
    package let possible: [PhotoMatchOwner]

    /// "Pantry shelf" or "Pantry shelf +2"; `nil` when there are none.
    package static func summary(_ owners: [PhotoMatchOwner]) -> String? {
        guard let first = owners.first else { return nil }
        return owners.count == 1 ? first.label : "\(first.label) +\(owners.count - 1)"
    }
}

/// What a library session may do on the server. A read-only session (a select-only picker:
/// Identify, a meal photo estimate) reads the hash index and matches; it never repairs missing
/// server hashes or writes anything else. Server writes run only while a read-write session is
/// active.
nonisolated package enum PhotoLibrarySessionAccess: Sendable, Hashable {
    case readWrite
    case readOnly
    /// Attach browsing checks visible and selected photos only.
    case attach
}

@Observable
package final class PhotoMatchStore {
    /// The master "Automatic work on this device" switch, set by `AppModel`. `false` stops the
    /// auto-kick repair download after a `refresh()` (including one `check(...)` triggers for an
    /// explicit selection) — the explicit selection dedupe itself still runs.
    package var allowsRepair = true
    package private(set) var hasIndex = false
    package private(set) var isLoading = false
    package private(set) var isRepairing = false
    /// Set on the transition into repairing, cleared alongside `isRepairing`. SwiftUI reads
    /// `currentActivities` on every body evaluation, so a literal `.now` there would make the
    /// Activity screen's relative timestamp perpetually say "now" — this is computed once per
    /// repair instead.
    package private(set) var repairStartedAt: Date?
    package private(set) var totalCount = 0
    package private(set) var remainingCount = 0
    package private(set) var error: String?
    package private(set) var repairFailures = 0
    package private(set) var candidates: [String: [DedupCandidate]] = [:]
    /// Compact direct-owner data from the hash index, keyed by Cubby image
    /// shortcode. A grid photo resolves through its already-loaded match list,
    /// so rendering never issues one request per cell.
    package private(set) var directOwnersByImageID: [String: [String]] = [:]
    package private(set) var revision = 0
    /// Bumped by `markAnalysis`, coalesced (at most once per second or per 50 photos, whichever
    /// first) rather than once per photo. `.task(id:)` category-filter
    /// reloads and the "N of M analysed" caption key off this instead, so a background sweep
    /// classifying thousands of photos does not force those to refetch/re-render per photo.
    package private(set) var classifiedRevision = 0
    @ObservationIgnored private var classifiedPublishTask: Task<Void, Never>?

    @ObservationIgnored private var entries: [ImageCode: ImageHashEntry] = [:]
    @ObservationIgnored private var queries: [String: HashQuery] = [:]
    @ObservationIgnored private var serverCandidates: [String: [DedupCandidate]] = [:]
    @ObservationIgnored private var batchCandidates:
        [String: (query: HashQuery, candidates: [DedupCandidate])] = [:]
    @ObservationIgnored private var entriesRevision = 0
    @ObservationIgnored private var repairTask: Task<Void, Never>?
    @ObservationIgnored private var loadingTask: Task<Void, Never>?
    @ObservationIgnored private var registrationTask: Task<Void, Never>?
    /// Spaces background registration batches so they yield to interactive work.
    @ObservationIgnored private let registrationPause: @Sendable () async throws -> Void

    package init(
        registrationPause: @escaping @Sendable () async throws -> Void = {
            try await Task.sleep(for: .milliseconds(20))
        }
    ) {
        self.registrationPause = registrationPause
    }
    @ObservationIgnored private var pendingQueries: [String: HashQuery] = [:]
    @ObservationIgnored private var generation = UUID()
    @ObservationIgnored private var accountGeneration = UUID()
    @ObservationIgnored private var observers: [UUID: PhotoLibrarySessionAccess] = [:]
    /// The latest refresh's repair rows, held while no read-write session is active; the next
    /// read-write `acquire` starts them.
    @ObservationIgnored private var deferredRepair:
        (rows: [(id: ImageCode, url: URL)], client: CubbyClient, token: UUID)?
    /// Mirrors `PhotoLibraryStore.checked` for the ids this store has been asked about, so
    /// `PhotoGridCellState.derive` can tell "no match, confirmed" from "not looked at yet" without
    /// this store reading the library's set directly (which would reintroduce a whole-collection
    /// dependency for every cell).
    @ObservationIgnored private var checkedIDs: Set<String> = []
    @ObservationIgnored private var checkingIDs: Set<String> = []
    @ObservationIgnored private var cancelledCheckIDs: Set<String> = []
    @ObservationIgnored private var matchErrorsByID: [String: String] = [:]
    @ObservationIgnored private var cellStateBoxes: [String: PhotoGridCellStateBox] = [:]
    /// Populated by `PhotoLibraryStore`'s batch read on refresh and by the classification sweep as
    /// it finishes each photo (the badge tint; developer overlays' timing/label). Absent
    /// means "not looked at yet by either path".
    @ObservationIgnored private var analysisByID: [String: PhotoAssetSnapshot] = [:]
    /// Photos on a month's meal shelf.
    @ObservationIgnored private var mealFitIDs: Set<String> = []
    @ObservationIgnored private var uncoalescedClassifiedCount = 0
    @ObservationIgnored private var lastClassifiedRevisionBump = Date.distantPast

    package var coverage: String {
        if error != nil {
            return hasIndex
                ? "Cubby could not be refreshed. Showing previously known matches."
                : "Cubby could not be checked. Photos remain unchecked."
        }
        if !hasIndex { return isLoading ? "Checking Cubby…" : "Cubby has not been checked" }
        if remainingCount == 0 { return "Checked \(totalCount) Cubby images" }
        return
            "Checked \(totalCount - remainingCount) of \(totalCount) Cubby images. More matches may appear."
    }

    package func storedCandidates(for id: String) -> [DedupCandidate] {
        (candidates[id] ?? []).filter { !$0.id.rawValue.hasPrefix("draft:") }
    }

    package func hasKnownResult(for id: String) -> Bool {
        hasIndex && candidates[id] != nil
    }

    /// Direct owners backed by a strong local fingerprint match. Borrowed display
    /// images never enter the server summaries, and possible matches remain review-only.
    package func strongDirectOwnerShortcodes(for id: String) -> [String] {
        storedCandidates(for: id)
            .filter { $0.confidence == .strong }
            .flatMap { directOwnersByImageID[$0.id.rawValue] ?? [] }
    }

    package func possibleDirectOwnerShortcodes(for id: String) -> [String] {
        storedCandidates(for: id)
            .filter { $0.confidence == .possible }
            .flatMap { directOwnersByImageID[$0.id.rawValue] ?? [] }
    }

    package func owner(for shortcode: String) -> PhotoMatchOwner {
        PhotoMatchOwner(shortcode: shortcode, displayName: nil)
    }

    /// The photo's strong and possible owners with human-readable labels.
    package func owners(for localIdentifier: String) -> PhotoMatchOwners {
        PhotoMatchOwners(
            direct: PhotoGridBadge.owners(for: strongDirectOwnerShortcodes(for: localIdentifier)).map(owner),
            possible: PhotoGridBadge.owners(for: possibleDirectOwnerShortcodes(for: localIdentifier)).map(
                owner))
    }

    /// A value copy of the match results for off-main grid filtering. O(1): both dictionaries
    /// are copy-on-write. Reading it inside a view body observes every match change, so take it
    /// from `.onChange` or a model (`PhotoGridSnapshotModel.update`) instead.
    package var membershipSnapshot: PhotoMatchMembership {
        PhotoMatchMembership(candidates: candidates, directOwnersByImageID: directOwnersByImageID)
    }

    /// The per-id, `@Observable` box a grid cell reads instead of this store's dictionaries
    /// directly. Marks `id` checked-so-far as "unknown" the first time it is asked about, then
    /// `markChecked`/`registerBatch`/`refresh` refine it in place as real results arrive.
    package func cellStateBox(for id: String) -> PhotoGridCellStateBox {
        if let box = cellStateBoxes[id] { return box }
        let box = PhotoGridCellStateBox(state: computeCellState(for: id))
        cellStateBoxes[id] = box
        return box
    }

    /// Takes a value snapshot for inspector rendering. It deliberately does not register a query,
    /// refresh the server index, or touch the analysis cache.
    package func inspectorSnapshot(for localIdentifier: String) -> PhotoMatchInspectorSnapshot {
        PhotoMatchInspectorSnapshot(
            capturedAt: .now,
            gridState: computeCellState(for: localIdentifier),
            registeredQuery: queries[localIdentifier],
            candidates: storedCandidates(for: localIdentifier),
            entries: entries.values.sorted { $0.id.rawValue < $1.id.rawValue },
            entriesLoaded: entries.count,
            totalEntries: totalCount,
            remainingEntries: remainingCount,
            hasIndex: hasIndex,
            isLoading: isLoading,
            checked: checkedIDs.contains(localIdentifier),
            coverage: coverage,
            serverError: error,
            matchError: matchErrorsByID[localIdentifier])
    }

    /// Starts local/cloud fingerprint preparation for one photo before a `HashQuery` exists.
    package func markChecking(for id: String) {
        checkingIDs.insert(id)
        cancelledCheckIDs.remove(id)
        matchErrorsByID[id] = nil
        publishCellState(for: id)
    }

    /// Publishes a photo-local preparation failure without discarding a prior positive match.
    package func markUnavailable(for id: String, message: String) {
        checkingIDs.remove(id)
        cancelledCheckIDs.remove(id)
        matchErrorsByID[id] = message
        publishCellState(for: id)
    }

    /// Ends preparation neutrally: cancellation is neither a failure nor a known no-match.
    package func markCheckCancelled(for id: String) {
        guard checkingIDs.remove(id) != nil else { return }
        if pendingQueries[id] == nil, serverCandidates[id] == nil {
            queries[id] = nil
            checkedIDs.remove(id)
        }
        cancelledCheckIDs.insert(id)
        matchErrorsByID[id] = nil
        publishCellState(for: id)
    }

    /// Marks a batch ready for matching. Matching still has to publish a result for each ID.
    package func markChecked(_ ids: some Sequence<String>) {
        for id in ids where !checkedIDs.contains(id) {
            checkedIDs.insert(id)
            checkingIDs.insert(id)
            cancelledCheckIDs.remove(id)
            matchErrorsByID[id] = nil
            publishCellState(for: id)
        }
    }

    /// Publishes a batch of analysis snapshots into the per-id cell state (the badge tint; developer
    /// overlays' timing/label). Each cell's own box (`publishCellStates` below) updates
    /// immediately regardless of batch size — this call site is the only observer that needs a
    /// per-photo signal. `revision` itself is left untouched (a sweep classifying thousands of
    /// photos one at a time must not force every observer keyed on it — the ownership filter cache,
    /// the grid's `FilteredMonthAssetsCache` — to invalidate and re-render per photo); the coalesced
    /// `classifiedRevision` below is what the category chip filter and "N of M analysed" caption
    /// key off instead.
    package func markAnalysis(_ snapshots: [String: PhotoAssetSnapshot]) {
        guard !snapshots.isEmpty else { return }
        for (id, snapshot) in snapshots { analysisByID[id] = snapshot }
        publishCellStates(for: snapshots.keys)
        uncoalescedClassifiedCount += snapshots.count
        let remaining = 1 - Date().timeIntervalSince(lastClassifiedRevisionBump)
        if uncoalescedClassifiedCount >= 50 || remaining <= 0 {
            classifiedPublishTask?.cancel()
            publishClassifiedRevision()
        } else if classifiedPublishTask == nil {
            classifiedPublishTask = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(remaining)) } catch { return }
                guard !Task.isCancelled else { return }
                self?.publishClassifiedRevision()
            }
        }
    }

    private func publishClassifiedRevision() {
        classifiedPublishTask = nil
        classifiedRevision += 1
        uncoalescedClassifiedCount = 0
        lastClassifiedRevisionBump = Date()
    }

    /// The classifier's best labels for each of `ids` it has seen.
    package func topLabels(for ids: some Sequence<String>) -> [String: [PhotoLabelScore]] {
        var labels: [String: [PhotoLabelScore]] = [:]
        for id in ids { labels[id] = analysisByID[id]?.topLabels }
        return labels
    }

    /// A classified photo can legitimately have no labels. A hash-only snapshot is still unchecked.
    func classifiedLabels(for ids: some Sequence<String>) -> [String: [PhotoLabelScore]] {
        var labels: [String: [PhotoLabelScore]] = [:]
        for id in ids {
            if let snapshot = analysisByID[id], case .analysed = snapshot.status {
                labels[id] = snapshot.topLabels
            }
        }
        return labels
    }

    /// Marks the photos on a month's meal shelf, and only those, in the grid.
    package func markMealFits(_ ids: Set<String>) {
        let changed = mealFitIDs.symmetricDifference(ids)
        guard !changed.isEmpty else { return }
        mealFitIDs = ids
        publishCellStates(for: changed)
    }

    /// A PhotoKit edit or removal invalidates in-flight and published match evidence.
    package func invalidateMatches(for ids: some Sequence<String>) {
        let ids = Array(ids)
        guard !ids.isEmpty else { return }
        for id in ids {
            queries[id] = nil
            pendingQueries[id] = nil
            serverCandidates[id] = nil
            batchCandidates[id] = nil
            candidates[id] = nil
            checkedIDs.remove(id)
            checkingIDs.remove(id)
            cancelledCheckIDs.remove(id)
            matchErrorsByID[id] = nil
        }
        publishCellStates(for: ids)
        revision += 1
    }

    /// Only comparisons against the server image index may be used for durable sightings.
    package var sightingCandidates: [String: [DedupCandidate]] { serverCandidates }

    package func containsSightingMatch(for id: String, imageID: ImageCode, distance: Int) -> Bool {
        serverCandidates[id]?.contains {
            $0.id == imageID && $0.confidence == .strong && $0.distance == distance
        } == true
    }

    private func computeCellState(for id: String) -> PhotoGridCellState {
        let snapshot = analysisByID[id]
        let stored = storedCandidates(for: id)
        let matchError = matchErrorsByID[id] ?? error
        let possibleOwners = possibleDirectOwnerShortcodes(for: id)
        var state = PhotoGridCellState.derive(
            storedCandidates: stored,
            strongDirectOwnerShortcodes: strongDirectOwnerShortcodes(for: id),
            possibleDirectOwnerShortcodes: possibleOwners,
            hasKnownResult: hasKnownResult(for: id),
            isPending: !cancelledCheckIDs.contains(id)
                && (checkingIDs.contains(id) || queries[id] != nil || isLoading),
            indexIsComplete: hasIndex && remainingCount == 0 && !isRepairing,
            serverError: matchError,
            analysis: snapshot?.status ?? .pending,
            classifyMs: snapshot?.classifyMs,
            topLabel: snapshot?.topLabels.max(by: { $0.confidence < $1.confidence })?.identifier,
            possibleOwnerHint: PhotoMatchOwners.summary(PhotoGridBadge.owners(for: possibleOwners).map(owner))
        )
        state.fitsMeal = mealFitIDs.contains(id)
        return state
    }

    private func publishCellState(for id: String) {
        guard let box = cellStateBoxes[id] else { return }
        box.state = computeCellState(for: id)
    }

    private func publishCellStates(for ids: some Sequence<String>) {
        for id in ids { publishCellState(for: id) }
    }

    /// Whether any active session may write to the server (hash repair).
    private var allowsServerWrites: Bool { observers.values.contains(.readWrite) }

    /// Repair rows a refresh skipped because no read-write session was active.
    package var hasDeferredRepair: Bool { deferredRepair != nil }
    /// Whether a background hash-repair task is currently scheduled.
    package var hasActiveRepairTask: Bool { repairTask != nil }

    package func acquire(_ id: UUID, access: PhotoLibrarySessionAccess) {
        observers[id] = access
        if access == .readWrite { startDeferredRepair() }
        schedulePendingRegistrations()
    }

    package func release(_ id: UUID) {
        observers.removeValue(forKey: id)
        if observers.isEmpty {
            repairTask?.cancel()
            registrationTask?.cancel()
            registrationTask = nil
        } else if !allowsServerWrites {
            // Only read-only sessions remain: no server writes, so stop an in-flight repair.
            repairTask?.cancel()
        }
    }

    private func startDeferredRepair() {
        guard let deferred = deferredRepair, allowsRepair, allowsServerWrites else { return }
        deferredRepair = nil
        guard deferred.token == generation, loadingTask == nil else { return }
        repairTask?.cancel()
        repairTask = Task { [weak self] in
            await self?.repair(deferred.rows, client: deferred.client, token: deferred.token)
        }
    }

    package func reset() {
        accountGeneration = UUID()
        generation = UUID()
        repairTask?.cancel(); loadingTask?.cancel(); registrationTask?.cancel()
        repairTask = nil; loadingTask = nil; registrationTask = nil
        deferredRepair = nil
        entries = [:]; queries = [:]
        pendingQueries = [:]
        serverCandidates = [:]; batchCandidates = [:]; candidates = [:]
        directOwnersByImageID = [:]
        checkedIDs = []; checkingIDs = []; cancelledCheckIDs = []; matchErrorsByID = [:]
        cellStateBoxes = [:]
        analysisByID = [:]
        mealFitIDs = []
        classifiedPublishTask?.cancel()
        classifiedPublishTask = nil
        uncoalescedClassifiedCount = 0; lastClassifiedRevisionBump = .distantPast
        entriesRevision += 1
        hasIndex = false; isLoading = false; isRepairing = false; repairStartedAt = nil
        totalCount = 0; remainingCount = 0; repairFailures = 0; error = nil
        observers = [:]
        revision += 1
        classifiedRevision += 1
    }

    package func refresh(
        client: CubbyClient, priorityIDs: Set<String>? = nil, scheduleRepair: Bool = true
    ) async {
        if let loadingTask { await loadingTask.value; return }
        repairTask?.cancel(); registrationTask?.cancel()
        isRepairing = false
        repairStartedAt = nil
        registrationTask = nil
        deferredRepair = nil
        let token = UUID()
        generation = token
        let task = Task { [weak self] in
            guard let self, generation == token, !Task.isCancelled else { return }
            isLoading = true; error = nil
            publishCellStates(for: cellStateBoxes.keys)
            do {
                let document = try await client.imageHashIndex()
                guard generation == token, !Task.isCancelled else { return }
                guard let checkedRevision = Int(exactly: document.algorithmRevision) else {
                    throw UnsupportedNativeResponse(
                        context: "image hash algorithm revision",
                        raw: .number(document.algorithmRevision))
                }
                _ = try HashIndex(entries: [], algorithmRevision: checkedRevision)
                let items = try document.items.map(ImageHashEntry.init)
                // What the queries already holding a server result were matched against.
                let previousDigests = entries.mapValues(\.matchDigest)
                entries = Dictionary(uniqueKeysWithValues: items.map { ($0.id, $0) })
                directOwnersByImageID = Dictionary(
                    uniqueKeysWithValues: items.map { ($0.id.rawValue, $0.directOwnerShortcodes) })
                entriesRevision += 1
                totalCount = items.count
                remainingCount = document.repair.count
                hasIndex = true
                publishCellStates(for: cellStateBoxes.keys)
                // A query that already has a server result (seeded from the saved cache, or
                // matched earlier this session) only needs the entries that changed since then —
                // re-matching every registered photo against the whole index on each refresh
                // (after every import, too) was a full library x index pass once results persist.
                let delta = PhotoMatchDelta(previous: previousDigests, current: items)
                let known = queries.filter { serverCandidates[$0.key] != nil }
                if !delta.isEmpty, !known.isEmpty {
                    let stored = serverCandidates.filter { known[$0.key] != nil }
                    let updated = try await Self.apply(delta, to: stored, queries: known)
                    guard generation == token, !Task.isCancelled else { return }
                    publishServerMatches(updated, for: known, replacing: true)
                }
                let unknown = queries.filter { known[$0.key] == nil }
                let querySnapshot = unknown.filter { priorityIDs?.contains($0.key) ?? true }
                let matched = try await Self.match(entries: items, queries: querySnapshot)
                guard generation == token, !Task.isCancelled else { return }
                publishServerMatches(matched, for: querySnapshot, replacing: true)
                pendingQueries = pendingQueries.filter { id, query in
                    queries[id] == query && serverCandidates[id] == nil
                }
                if let priorityIDs {
                    for (id, query) in unknown where !priorityIDs.contains(id) && queries[id] == query {
                        pendingQueries[id] = query
                    }
                }
                revision += 1
                if allowsRepair && scheduleRepair {
                    let repairs = document.repair.compactMap { row in
                        URL(string: row.originalUrl).map { (id: row.id, url: $0) }
                    }
                    if allowsServerWrites {
                        repairTask = Task {
                            await self.repair(repairs, client: client, token: token)
                        }
                    } else if !repairs.isEmpty {
                        // Read-only (or no) sessions: hold the rows for the next read-write one.
                        deferredRepair = (repairs, client, token)
                    }
                }
            } catch is CancellationError {} catch {
                guard generation == token else { return }
                self.error = error.userMessage
                Diagnostics.report(error, context: "photos.index")
                publishCellStates(for: cellStateBoxes.keys)
            }
        }
        loadingTask = task
        await task.value
        if generation == token {
            isLoading = false
            loadingTask = nil
            publishCellStates(for: cellStateBoxes.keys)
            schedulePendingRegistrations()
        }
    }

    package func register(id: String, query: HashQuery) async {
        if queries[id] == query, hasKnownResult(for: id) {
            checkingIDs.remove(id)
            cancelledCheckIDs.remove(id)
            matchErrorsByID[id] = nil
            publishCellState(for: id)
            return
        }
        if queries[id] != query {
            serverCandidates[id] = nil
            batchCandidates[id] = nil
            if candidates.removeValue(forKey: id) != nil { revision += 1 }
        }
        queries[id] = query
        pendingQueries[id] = query
        checkingIDs.insert(id)
        cancelledCheckIDs.remove(id)
        matchErrorsByID[id] = nil
        publishCellState(for: id)
        schedulePendingRegistrations()
    }

    /// Returns the server results it published (empty when there is no index yet or the batch
    /// was cancelled), so the library scan can persist them.
    @discardableResult
    package func registerBatch(_ additions: [String: HashQuery]) async -> [String: [DedupCandidate]] {
        await registerBatch(additions, reviewCandidates: [:])
    }

    private func registerBatch(
        _ proposed: [String: HashQuery], reviewCandidates: [String: [DedupCandidate]], queued: Bool = false
    ) async -> [String: [DedupCandidate]] {
        let additions =
            queued
            ? proposed.filter { id, query in pendingQueries[id] == query && queries[id] == query }
            : proposed
        guard !additions.isEmpty, !Task.isCancelled else { return [:] }
        var invalidated = false
        for (id, query) in additions {
            if queries[id] != query {
                serverCandidates[id] = nil
                batchCandidates[id] = nil
                if candidates.removeValue(forKey: id) != nil { invalidated = true }
            }
            queries[id] = query
            checkingIDs.insert(id)
            cancelledCheckIDs.remove(id)
            matchErrorsByID[id] = nil
        }
        publishCellStates(for: additions.keys)
        if invalidated { revision += 1 }
        let account = accountGeneration
        while accountGeneration == account, !Task.isCancelled {
            if let loadingTask {
                await loadingTask.waitUnlessCancelled()
            }
            guard accountGeneration == account, !Task.isCancelled, hasIndex else { return [:] }
            let token = generation
            let entryVersion = entriesRevision
            let entrySnapshot = Array(entries.values)
            let querySnapshot = additions.filter { queries[$0.key] == $0.value }
            do {
                let matched = try await Self.match(entries: entrySnapshot, queries: querySnapshot)
                guard accountGeneration == account, !Task.isCancelled else { return [:] }
                if generation != token || entriesRevision != entryVersion { continue }
                for (id, query) in querySnapshot where queries[id] == query {
                    if let review = reviewCandidates[id] {
                        batchCandidates[id] = (query, review)
                    }
                }
                publishServerMatches(matched, for: querySnapshot, replacing: true)
                revision += 1
                return querySnapshot.reduce(into: [:]) { published, element in
                    if queries[element.key] == element.value {
                        published[element.key] = matched[element.key] ?? []
                    }
                }
            } catch {
                return [:]
            }
        }
        return [:]
    }

    /// Installs results already known to be current for `entries` (the saved cache, brought up to
    /// date by `PhotoMatchDelta`) without matching anything: one publish and one `revision` bump
    /// for the whole set.
    package func seedServerMatches(_ seeded: [String: (query: HashQuery, candidates: [DedupCandidate])]) {
        guard !seeded.isEmpty else { return }
        for (id, value) in seeded {
            queries[id] = value.query
            pendingQueries[id] = nil
        }
        publishServerMatches(seeded.mapValues(\.candidates), for: seeded.mapValues(\.query), replacing: true)
        revision += 1
    }

    /// The index as matching currently sees it, and the revision that identifies it — a caller
    /// that matches off the main actor compares the revision before publishing.
    package var indexSnapshot: (entries: [ImageHashEntry], revision: Int) {
        (Array(entries.values), entriesRevision)
    }

    package func isCurrentIndex(_ revision: Int) -> Bool { hasIndex && entriesRevision == revision }

    /// Returns once every queued background registration has been matched.
    package func registrationsDrained() async {
        while !Task.isCancelled, let registrationTask {
            await registrationTask.waitUnlessCancelled()
        }
    }

    private func schedulePendingRegistrations() {
        guard loadingTask == nil, registrationTask == nil, !pendingQueries.isEmpty else { return }
        let token = generation
        registrationTask = Task { [weak self] in
            guard let pause = self?.registrationPause else { return }
            do {
                try await pause()
            } catch {
                return
            }
            guard let self, generation == token, !Task.isCancelled else { return }
            let additions = Dictionary(
                uniqueKeysWithValues: pendingQueries.prefix(32).map { ($0.key, $0.value) })
            _ = await registerBatch(additions, reviewCandidates: [:], queued: true)
            if generation == token {
                for (id, query) in additions where pendingQueries[id] == query {
                    pendingQueries[id] = nil
                }
                registrationTask = nil
                schedulePendingRegistrations()
            }
        }
    }

    package func check(
        _ items: [PhotoSelectionItem], client: CubbyClient,
        preparedQueries: [String: HashQuery] = [:],
        refreshIndex: Bool = true,
        status: (String) -> Void = { _ in }
    ) async throws {
        let account = accountGeneration
        if refreshIndex || !hasIndex {
            status("Refreshing Cubby photos…")
            await refresh(client: client, priorityIDs: Set(items.map(\.id)))
        }
        guard accountGeneration == account, !Task.isCancelled else { throw CancellationError() }
        guard hasIndex, !refreshIndex || error == nil else {
            throw PhotoCheckFailure.indexUnavailable(error)
        }
        var batch: [ImageHashEntry] = []
        var additions: [String: HashQuery] = [:]
        var reviewCandidates: [String: [DedupCandidate]] = [:]
        for (offset, item) in items.enumerated() {
            status("Checking selected photo \(offset + 1) of \(items.count)…")
            let query: HashQuery
            if let prepared = preparedQueries[item.id] {
                query = prepared
            } else {
                query = try await item.query()
            }
            guard accountGeneration == account, !Task.isCancelled else { throw CancellationError() }
            additions[item.id] = query
            let previous = try await Self.match(entries: batch, queries: [item.id: query])[item.id] ?? []
            guard accountGeneration == account, !Task.isCancelled else { throw CancellationError() }
            reviewCandidates[item.id] = previous
            // Draft codes only live in the review; they resolve to a prior item after its upload.
            batch.append(
                ImageHashEntry(
                    id: item.existingImageID ?? ImageCode("draft:\(item.id)"),
                    perceptualHash: query.perceptualHash, sourceFingerprint: query.sourceFingerprint,
                    width: item.preview.width, height: item.preview.height))
        }
        status("Comparing selected photos with Cubby…")
        let published = await registerBatch(additions, reviewCandidates: reviewCandidates)
        guard accountGeneration == account, !Task.isCancelled, published.count == additions.count
        else { throw CancellationError() }
    }

    /// `rows` are the images the server could not hash itself, with their source URLs.
    private func repair(_ rows: [(id: ImageCode, url: URL)], client: CubbyClient, token: UUID) async {
        guard generation == token, !Task.isCancelled, !rows.isEmpty else { return }
        isRepairing = true; repairFailures = 0
        repairStartedAt = .now
        defer {
            if generation == token {
                isRepairing = false
                repairStartedAt = nil
                publishCellStates(for: cellStateBoxes.keys)
            }
        }
        for offset in stride(from: 0, to: rows.count, by: 50) {
            guard !Task.isCancelled, generation == token else { return }
            let batch = Array(rows[offset..<min(offset + 50, rows.count)])
            let results = await Self.fetchHashes(batch)
            guard !Task.isCancelled, generation == token else { return }
            let updates = results.compactMap { $0 }
            repairFailures += results.count - updates.count
            guard !updates.isEmpty else { continue }
            do {
                let written = try await client.setPerceptualHashes(updates)
                guard !Task.isCancelled, generation == token else { return }
                var added: [ImageHashEntry] = []
                for update in written.items {
                    guard let old = entries[update.id] else { continue }
                    let entry = ImageHashEntry(
                        id: old.id, perceptualHash: try PerceptualHash64(hex: update.perceptualHash),
                        sourceFingerprint: old.sourceFingerprint, width: old.width, height: old.height,
                        directOwnerShortcodes: old.directOwnerShortcodes)
                    entries[old.id] = entry
                    added.append(entry)
                }
                entriesRevision += 1
                let querySnapshot = queries
                let matches = try await Self.match(entries: added, queries: querySnapshot)
                guard generation == token, !Task.isCancelled else { return }
                publishServerMatches(matches, for: querySnapshot, replacing: false)
                remainingCount = entries.values.filter { $0.perceptualHash == nil }.count
                publishCellStates(for: cellStateBoxes.keys)
                repairFailures += written.unavailable.count
                revision += 1
            } catch is CancellationError { return } catch {
                guard generation == token, !Task.isCancelled else { return }
                repairFailures += updates.count
                Diagnostics.report(error, context: "photos.repair")
            }
        }
    }

    nonisolated private static func merged(_ left: [DedupCandidate], _ right: [DedupCandidate])
        -> [DedupCandidate]
    {
        HashIndex.ranked(Set(left + right))
    }

    private func publishServerMatches(
        _ matches: [String: [DedupCandidate]],
        for querySnapshot: [String: HashQuery],
        replacing: Bool
    ) {
        // Mutated in place through one `inout` access: copying both whole-library dictionaries
        // per batch (the previous `var next… = …` form) was O(library) work on every publish.
        Self.update(&candidates) { candidates in
            for (id, query) in querySnapshot where queries[id] == query {
                let found = matches[id] ?? []
                let server = replacing ? found : Self.merged(serverCandidates[id] ?? [], found)
                serverCandidates[id] = server
                let evidence = batchCandidates[id]
                let batch = evidence?.query == query ? evidence?.candidates ?? [] : []
                candidates[id] = batch.isEmpty ? server : Self.merged(server, batch)
                checkedIDs.insert(id)
                checkingIDs.remove(id)
                cancelledCheckIDs.remove(id)
                matchErrorsByID[id] = nil
            }
        }
        publishCellStates(for: querySnapshot.keys)
    }

    private static func update<Value>(_ value: inout Value, _ body: (inout Value) -> Void) {
        body(&value)
    }

    nonisolated private static func match(
        entries: [ImageHashEntry], queries: [String: HashQuery]
    ) async throws -> [String: [DedupCandidate]] {
        let pairs = Array(queries)
        guard !pairs.isEmpty else { return [:] }
        let lanes = max(1, min(ProcessInfo.processInfo.activeProcessorCount - 1, pairs.count / 16))
        let chunkSize = 2_048
        let task = Task.detached(priority: .utility) {
            let index = HashIndex(entries: entries)
            return try await withThrowingTaskGroup(of: [(String, [DedupCandidate])].self) { group in
                let perLane = (pairs.count + lanes - 1) / lanes
                for lane in 0..<lanes {
                    let start = lane * perLane
                    let end = min(pairs.count, start + perLane)
                    guard start < end else { continue }
                    let slice = Array(pairs[start..<end])
                    group.addTask(priority: .utility) {
                        var part: [(String, [DedupCandidate])] = []
                        part.reserveCapacity(slice.count)
                        var offset = 0
                        while offset < slice.count {
                            try Task.checkCancellation()
                            let upper = min(slice.count, offset + chunkSize)
                            let batch = slice[offset..<upper]
                            let results = index.candidatesBatch(for: batch.map(\.value))
                            for (pair, found) in zip(batch, results) {
                                part.append((pair.key, found))
                            }
                            offset = upper
                        }
                        return part
                    }
                }
                var result: [String: [DedupCandidate]] = [:]
                result.reserveCapacity(pairs.count)
                for try await part in group {
                    for (id, found) in part { result[id] = found }
                }
                return result
            }
        }
        return try await withTaskCancellationHandler {
            try await task.value
        } onCancel: {
            task.cancel()
        }
    }

    package nonisolated static func apply(
        _ delta: PhotoMatchDelta, to stored: [String: [DedupCandidate]], queries: [String: HashQuery]
    ) async throws -> [String: [DedupCandidate]] {
        try await parallelMap(queries) { id, query in delta.apply(to: stored[id] ?? [], query: query) }
    }

    /// Spreads per-query work over the cores (one left for the UI) at utility priority: a cold
    /// library scan is ~90k queries against the whole index, which pinned one core before.
    nonisolated private static func parallelMap(
        _ queries: [String: HashQuery],
        _ transform: @escaping @Sendable (String, HashQuery) -> [DedupCandidate]
    ) async throws -> [String: [DedupCandidate]] {
        let pairs = Array(queries)
        let lanes = max(1, min(ProcessInfo.processInfo.activeProcessorCount - 1, pairs.count / 16))
        let task = Task.detached(priority: .utility) {
            try await withThrowingTaskGroup(of: [(String, [DedupCandidate])].self) { group in
                for lane in 0..<lanes {
                    group.addTask(priority: .utility) {
                        var part: [(String, [DedupCandidate])] = []
                        for index in stride(from: lane, to: pairs.count, by: lanes) {
                            try Task.checkCancellation()
                            part.append((pairs[index].key, transform(pairs[index].key, pairs[index].value)))
                        }
                        return part
                    }
                }
                var result: [String: [DedupCandidate]] = [:]
                result.reserveCapacity(pairs.count)
                for try await part in group {
                    for (id, found) in part { result[id] = found }
                }
                return result
            }
        }
        return try await withTaskCancellationHandler {
            try await task.value
        } onCancel: {
            task.cancel()
        }
    }

    /// A missing hash is nil, so the caller can count what it could not repair.
    nonisolated private static func fetchHashes(_ rows: [(id: ImageCode, url: URL)]) async
        -> [ImageHashUpdate?]
    {
        await rows.concurrentMap(limit: 4) { row in
            do {
                let (file, response) = try await URLSession.cubbyShared.download(
                    from: ImageTransform.hashSource(row.url))
                defer { try? FileManager.default.removeItem(at: file) }
                guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode)
                else { return nil }
                let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                guard size > 0, size <= PhotoFile.maximumByteCount else { return nil }
                return ImageHashUpdate(
                    id: row.id, perceptualHash: try PerceptualHash64.compute(fileURL: file))
            } catch { return nil }
        }
    }
}

nonisolated enum PhotoCheckFailure: LocalizedError {
    case indexUnavailable(String?)
    var errorDescription: String? {
        switch self {
        case .indexUnavailable(let detail): detail ?? "Could not check Cubby. Please retry."
        }
    }
}

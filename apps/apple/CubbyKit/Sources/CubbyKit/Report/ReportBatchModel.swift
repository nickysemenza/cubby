import CubbyAPI
import Foundation
import Observation

/// How a record page's non-paged report slots are partitioned across request tiers, matching
/// web's `usePageLoads`:
/// - `eager`: open/primary sections and figures — loaded with the page and polled while live.
/// - `closedEvidence`: closed `evidence` sections without `loadOnOpen` — loaded in their own
///   batch beside the rest so slow or failed reports never block figures or main content, never
///   polled while closed, and hidden when empty.
/// - `onOpening`: `loadOnOpen` sections (e.g. a Run's operations history and telemetry) — read
///   only once the member opens the fold or tab.
public struct ReportSlotPlan: Equatable, Sendable {
    public struct DeferredSection: Equatable, Sendable {
        public let sectionID: String
        public let slots: [ReportSlot]

        public init(sectionID: String, slots: [ReportSlot]) {
            self.sectionID = sectionID
            self.slots = slots
        }
    }

    public let eager: [ReportSlot]
    public let closedEvidence: [ReportSlot]
    public let onOpening: [DeferredSection]

    public init(
        eager: [ReportSlot],
        closedEvidence: [ReportSlot] = [],
        onOpening: [DeferredSection] = []
    ) {
        self.eager = eager
        self.closedEvidence = closedEvidence
        self.onOpening = onOpening
    }

    public var isEmpty: Bool {
        eager.isEmpty && closedEvidence.isEmpty && onOpening.isEmpty
    }

    public func isOnOpening(_ slot: ReportSlot) -> Bool {
        onOpening.contains { $0.slots.contains(slot) }
    }

    public func onOpeningSectionID(for slot: ReportSlot) -> String? {
        onOpening.first { $0.slots.contains(slot) }?.sectionID
    }
}

/// The Run slots one detail screen polls together as ONE batched read (`entityReport.getMany`),
/// derived from the Run's declared `presentation.page` sections within the server's 1...16 limit.
/// Cursor-paged reports (`run.changes`, `run.ai-usage`), closed evidence reports, and `loadOnOpen`
/// sections stay out of the eager batch so each tier loads on its own clock.
public enum RunReportBatch {
    /// The server's `entityReport.getMany` upper bound (`packages/schemas/src/entity-report.ts`).
    public static let maxBatchSize = 16

    /// Cursor-paged Run reports that must load on their own `ReportSlotModel` rather than the
    /// shared batch so `Load more` keeps working and later pages survive polls.
    public static let pagedSlots: Set<ReportSlot> = [
        .runChanges, .runAiUsage,
    ]

    /// Partitions `descriptor`'s non-paged report slots into `eager`, `closedEvidence`, and
    /// `onOpening` tiers, preserving declaration order and deduplicating slots across tiers
    /// (matching web's `usePageLoads`).
    public static func slotPlan(
        for descriptor: EntityDescriptor = EntityCatalog[.run]
    ) -> ReportSlotPlan {
        let sections = descriptor.presentation.page.sections
        let onOpeningSections = sections.filter { $0.loadOnOpen != nil }
        let withPage = sections.filter { $0.loadOnOpen == nil }
        let asideSections = withPage.filter { $0.weight == .evidence && ($0.folded || $0.tab) }
        let firstSections = withPage.filter { !($0.weight == .evidence && ($0.folded || $0.tab)) }

        var seen = Set<ReportSlot>()
        func collect(_ group: [RecordPageSection]) -> [ReportSlot] {
            var result: [ReportSlot] = []
            // A figure's report counts too: a figure section does not repeat it in `draws`.
            let outputs = group.flatMap { DetailPagePlanner.sectionShows($0) + $0.draws + $0.reads }
            for output in outputs {
                guard output.hasPrefix("report:") else { continue }
                let rawSlot = String(output.dropFirst("report:".count))
                guard !rawSlot.isEmpty else { continue }
                let slot = ReportSlot(rawValue: rawSlot)
                guard !pagedSlots.contains(slot), seen.insert(slot).inserted else { continue }
                result.append(slot)
            }
            return result
        }

        let eager = collect(firstSections)
        let closedEvidence = collect(asideSections)
        let onOpening = onOpeningSections.compactMap { section -> ReportSlotPlan.DeferredSection? in
            let slots = collect([section])
            return slots.isEmpty ? nil : .init(sectionID: section.id, slots: slots)
        }
        return ReportSlotPlan(eager: eager, closedEvidence: closedEvidence, onOpening: onOpening)
    }

    /// Derives the distinct eager batchable report slots from `descriptor.presentation.page.sections`,
    /// preserving declaration order and excluding cursor-paged, closed-evidence, and `loadOnOpen`
    /// slots. `ReportBatchModel` splits batches larger than `maxBatchSize` into sequential chunks.
    public static func batchableSlots(
        for descriptor: EntityDescriptor = EntityCatalog[.run]
    ) -> [ReportSlot] {
        slotPlan(for: descriptor).eager
    }

    /// Splits `slots` into chunks within the server's `REPORT_BATCH_LIMIT` (`maxBatchSize`).
    public static func chunked(
        _ slots: [ReportSlot],
        limit: Int = maxBatchSize
    ) -> [[ReportSlot]] {
        let size = max(1, limit)
        guard !slots.isEmpty else { return [] }
        return stride(from: 0, to: slots.count, by: size).map { start in
            Array(slots[start..<min(start + size, slots.count)])
        }
    }

    public static var slots: [ReportSlot] { batchableSlots() }

    public static func contains(_ slot: ReportSlot) -> Bool {
        slots.contains(slot)
    }
}

/// One polled read for all of a record's batched slots. The slot models read their report from
/// here; this alone fetches, polls while the record is live, and tells the screen when the
/// record shows a different status than the server reports.
@MainActor @Observable
public final class ReportBatchModel: PolledReadOwner {
    public private(set) var presentations: [ReportSlot: ReportPresentation] = [:]
    /// The `ReportSetting` each presentation in `presentations` was actually read with, updated
    /// atomically alongside `presentations` so callers dividing a scaled server value (such as
    /// `weightGrams`) never divide by a pending `setting` before its reread lands.
    private var presentationSettings: [ReportSlot: ReportSetting?] = [:]
    public private(set) var isLoaded = false
    public var isLoading: Bool { poll.isLoading }
    /// The last whole-batch read failure, kept whole so the app reports the cause, not its text.
    public private(set) var loadFailure: (any Error)?
    /// Per-slot failures from `entityReport.getMany` (`ReportSlotFailure`) or targeted subset
    /// retry transport errors (kept whole so `Diagnostics.expectedOutcome` still recognizes them).
    public private(set) var slotFailures: [ReportSlot: any Error] = [:]
    public var loadError: String? { loadFailure?.userMessage }
    public private(set) var live = false
    /// The record's status as of the last read: a screen whose own header follows the record
    /// (a Run detail) reads it here instead of polling the record separately.
    public private(set) var status: String?
    /// Counts completed reads, so a screen can re-read what it draws beside the reports (a photo
    /// Run's review) on the same clock.
    public private(set) var revision = 0
    /// When the read behind `status` was sent, so a screen can tell it from a newer record read.
    public private(set) var readAt: ContinuousClock.Instant?

    public let id: String
    public let slots: [ReportSlot]
    /// Optional member setting (e.g. recipe scale and line choices) forwarded to `entityReport.getMany`.
    public var setting: ReportSetting?
    /// The status the detail screen currently shows; set again after the record reloads.
    public var shownStatus: String?
    /// Supplies the app's current `entityMutationRevision` so a closed-evidence batch knows
    /// whether its loaded data is still current when opened or revisited.
    @ObservationIgnored public var currentMutationRevision: (@MainActor () -> Int?)?
    /// The mutation revision that was current when the last successful full load started.
    public private(set) var loadedMutationRevision: Int?
    @ObservationIgnored public var onRecordStale: (@MainActor () -> Void)?

    @ObservationIgnored private let service: any ReportServing
    @ObservationIgnored private let skipRefreshOnRetainWhenLoaded: Bool
    @ObservationIgnored private var lastRefreshedMutationRevision: Int?
    private let poll: PolledRead
    var pollTask: Task<Void, Never>? { poll.pollTask }
    var queuedLoads: Int { poll.queuedLoads }

    public init(
        id: String, slots: [ReportSlot] = RunReportBatch.slots, shownStatus: String? = nil,
        setting: ReportSetting? = nil,
        skipRefreshOnRetainWhenLoaded: Bool = false,
        service: any ReportServing,
        waitForNextPoll: (@Sendable () async throws -> Void)? = nil
    ) {
        self.id = id
        self.slots = slots
        self.shownStatus = shownStatus
        self.setting = setting
        self.skipRefreshOnRetainWhenLoaded = skipRefreshOnRetainWhenLoaded
        self.service = service
        poll = PolledRead(waitForNextPoll: waitForNextPoll ?? PolledRead.defaultPause)
        poll.owner = self
    }

    public func contains(_ slot: ReportSlot) -> Bool { slots.contains(slot) }

    /// Whether the batch's last successful full load matches the app's latest mutation revision.
    public var isCurrentForLatestMutation: Bool {
        guard let current = currentMutationRevision?() else { return true }
        return loadedMutationRevision == current
    }

    /// Reads the batch once without starting polling, or catches up if an entity mutation happened
    /// since the last load (used for closed-evidence batches on initial load and on return).
    public func loadOnce() async {
        if isLoading {
            await poll.waitForRead()
            guard !Task.isCancelled, isLoaded || loadFailure == nil else { return }
        }
        if isLoaded {
            guard let current = currentMutationRevision?(), loadedMutationRevision != current else { return }
            await refresh(forMutationRevision: current)
            return
        }
        await refresh()
    }

    public func presentation(for slot: ReportSlot) -> ReportPresentation? { presentations[slot] }

    /// The failure for `slot`: a per-slot failure from `entityReport.getMany`, else the batch's
    /// transport failure. Sibling slots that succeeded return nil.
    public func failure(for slot: ReportSlot) -> (any Error)? {
        slotFailures[slot] ?? loadFailure
    }

    public func failureMessage(for slot: ReportSlot) -> String? {
        failure(for: slot)?.userMessage
    }

    /// The setting the server actually used to produce `presentation(for: slot)`, or `nil` if it
    /// was read with default settings (e.g. 1× scale).
    public func presentationSetting(for slot: ReportSlot) -> ReportSetting? {
        presentationSettings[slot] ?? nil
    }

    /// Reads the batch, splitting requests into chunks of at most `RunReportBatch.maxBatchSize`
    /// (`REPORT_BATCH_LIMIT`). Concurrent refreshes requested while one is in flight coalesce into
    /// one follow-up read, so a change made just before (an action) is never hidden behind a stale
    /// poll and multiple callers never trigger duplicate reads.
    /// Updates `setting` (such as a recipe's scale or line decisions) and rereads every slot in the
    /// batch when it changed.
    public func setSetting(_ next: ReportSetting?) async {
        guard setting != next else { return }
        setting = next
        await refresh()
    }

    /// Refreshes the batch at most once for a given `entityMutationRevision`. Multiple mounted
    /// slots and the enclosing record page all react to the same mutation; whoever arrives first
    /// triggers the one batch read and the rest skip redundant reads.
    public func refresh(forMutationRevision revision: Int) async {
        if let last = lastRefreshedMutationRevision, revision <= last { return }
        let previous = lastRefreshedMutationRevision
        lastRefreshedMutationRevision = revision
        await refresh()
        if loadFailure != nil, lastRefreshedMutationRevision == revision {
            lastRefreshedMutationRevision = previous
        }
    }

    public func refresh() async {
        await poll.refresh { [self] in
            let sentAt = ContinuousClock.now
            let requestSetting = setting
            let requestMutationRevision = currentMutationRevision?()
            do {
                var next: [ReportSlot: ReportPresentation] = [:]
                var nextSettings: [ReportSlot: ReportSetting?] = [:]
                var nextFailures: [ReportSlot: any Error] = [:]
                var fresh: [ReportPresentation] = []
                for chunk in RunReportBatch.chunked(slots) {
                    let output = try await service.reportsWithFailures(
                        slots: chunk, id: id, setting: requestSetting)
                    try Task.checkCancellation()
                    for (slot, report) in output.reports {
                        let presentation = ReportPresentation(report)
                        next[slot] = presentation
                        nextSettings[slot] = requestSetting
                        fresh.append(presentation)
                    }
                    for failure in output.failures {
                        nextFailures[failure.slot] = failure
                        // Keep a previously loaded presentation visible behind a failed refresh.
                        if next[failure.slot] == nil, let prior = presentations[failure.slot] {
                            next[failure.slot] = prior
                            nextSettings[failure.slot] = presentationSettings[failure.slot] ?? nil
                        }
                    }
                }
                presentations = next
                presentationSettings = nextSettings
                slotFailures = nextFailures
                // Derive liveness and status solely from reports returned in this response;
                // a failed slot's carried-over presentation never keeps a finished run polling.
                live = fresh.contains { $0.live }
                if !fresh.isEmpty {
                    if let status = fresh.compactMap(\.status).first {
                        self.status = status
                        if poll.isStale(status, shown: shownStatus) { onRecordStale?() }
                    }
                    readAt = sentAt
                }
                loadFailure = nil
                if let requestMutationRevision {
                    loadedMutationRevision = requestMutationRevision
                    lastRefreshedMutationRevision = max(
                        lastRefreshedMutationRevision ?? requestMutationRevision,
                        requestMutationRevision)
                }
                isLoaded = true
                revision += 1
                if live {
                    poll.startPolling(skipInitialRefresh: true)
                }
            } catch {
                guard !Task.isCancelled, !error.isCancellation else { return }
                loadFailure = error
            }
        }
    }

    /// Retries only the requested `subset` of slots (or the full batch when a whole-batch error
    /// occurred or the batch has not loaded yet), leaving healthy sibling slots untouched.
    public func refresh(slots subset: [ReportSlot]) async {
        let wanted = slots.filter { subset.contains($0) }
        guard !wanted.isEmpty else { return }
        if !isLoaded || loadFailure != nil || wanted.count == slots.count {
            await refresh()
            return
        }
        await poll.read { [self] in
            let sentAt = ContinuousClock.now
            let requestSetting = setting
            do {
                var next = presentations
                var nextSettings = presentationSettings
                var nextFailures = slotFailures
                var fresh: [ReportPresentation] = []
                for slot in wanted { nextFailures.removeValue(forKey: slot) }
                for chunk in RunReportBatch.chunked(wanted) {
                    let output = try await service.reportsWithFailures(
                        slots: chunk, id: id, setting: requestSetting)
                    try Task.checkCancellation()
                    for (slot, report) in output.reports {
                        let presentation = ReportPresentation(report)
                        next[slot] = presentation
                        nextSettings[slot] = requestSetting
                        fresh.append(presentation)
                    }
                    for failure in output.failures {
                        nextFailures[failure.slot] = failure
                    }
                }
                presentations = next
                presentationSettings = nextSettings
                slotFailures = nextFailures
                live = next.contains { nextFailures[$0.key] == nil && $0.value.live }
                if !fresh.isEmpty {
                    if let status = fresh.compactMap(\.status).first {
                        self.status = status
                        if poll.isStale(status, shown: shownStatus) { onRecordStale?() }
                    }
                    readAt = sentAt
                }
                revision += 1
                if live {
                    poll.startPolling(skipInitialRefresh: true)
                }
            } catch {
                guard !Task.isCancelled, !error.isCancellation else { return }
                for slot in wanted {
                    slotFailures[slot] = error
                }
            }
        }
    }

    // MARK: Polling

    /// Keeps the batch fresh until the matching `release()`; the loop polls only while the
    /// record is `live`. Skips an initial reread on open only when already loaded, healthy, and
    /// current for the latest mutation revision.
    public func retain() {
        let skip =
            skipRefreshOnRetainWhenLoaded
            && isLoaded
            && loadFailure == nil
            && slotFailures.isEmpty
            && isCurrentForLatestMutation
        poll.retain(skipInitialRefresh: skip)
    }

    public func release() { poll.release() }

    /// Keeps the batch fresh for the calling task's lifetime (a screen's `.task`). When
    /// `preloaded` is true, joins any in-flight initial read and skips a duplicate immediate
    /// refresh if the batch is already loaded, healthy, and current for the latest mutation.
    public func hold(preloaded: Bool = false) async {
        if preloaded {
            if isLoading {
                await poll.waitForRead()
                guard !Task.isCancelled else { return }
            }
            let skip =
                isLoaded
                && loadFailure == nil
                && slotFailures.isEmpty
                && isCurrentForLatestMutation
            await poll.hold(skipInitialRefresh: skip)
            return
        }
        await poll.hold()
    }

    /// Starts the loop if a reader is waiting and none runs: after the record's status changes
    /// (a stopped run resumed) or an action ran.
    public func restartPolling() { poll.startPolling() }
}

/// Manages a record detail screen's tiered report batches (`eager`, `closedEvidence`, and
/// per-section `loadOnOpen`); the screen owns the store, so batches end with it.
@MainActor @Observable
public final class ReportBatchStore {
    public let plan: ReportSlotPlan
    private var eagerBatches: [String: ReportBatchModel] = [:]
    private var closedEvidenceBatches: [String: ReportBatchModel] = [:]
    /// Keyed by `"\(id)|\(sectionID)"`.
    private var onOpeningBatches: [String: ReportBatchModel] = [:]
    /// Supplies the app's current `entityMutationRevision` to every batch created by this store.
    @ObservationIgnored public var currentMutationRevision: (@MainActor () -> Int)?
    /// Called when the eager batch reports a status the screen's record does not show.
    /// Closed evidence and `loadOnOpen` batches never trigger `onRecordStale`.
    @ObservationIgnored public var onRecordStale: (() -> Void)?

    public init(plan: ReportSlotPlan = RunReportBatch.slotPlan()) {
        self.plan = plan
    }

    public convenience init(descriptor: EntityDescriptor) {
        self.init(plan: RunReportBatch.slotPlan(for: descriptor))
    }

    public func contains(_ slot: ReportSlot) -> Bool {
        plan.eager.contains(slot)
            || plan.closedEvidence.contains(slot)
            || plan.isOnOpening(slot)
    }

    /// The eager batch (`first`) for `id`: loads with the page, polls while live, and syncs
    /// Run status.
    public func batch(service: any ReportServing, id: String, shownStatus: String?)
        -> ReportBatchModel
    {
        if let existing = eagerBatches[id] {
            existing.shownStatus = shownStatus
            return existing
        }
        let batch = ReportBatchModel(
            id: id, slots: plan.eager, shownStatus: shownStatus, service: service)
        batch.currentMutationRevision = { [weak self] in self?.currentMutationRevision?() }
        batch.onRecordStale = { [weak self] in self?.onRecordStale?() }
        eagerBatches[id] = batch
        return batch
    }

    /// The separate closed-evidence batch (`aside`) for `id`, or nil if none declared.
    /// Loads once beside the page without polling while closed and never syncs Run status.
    public func closedEvidenceBatch(service: any ReportServing, id: String) -> ReportBatchModel? {
        guard !plan.closedEvidence.isEmpty else { return nil }
        if let existing = closedEvidenceBatches[id] { return existing }
        let batch = ReportBatchModel(
            id: id, slots: plan.closedEvidence, skipRefreshOnRetainWhenLoaded: true,
            service: service)
        batch.currentMutationRevision = { [weak self] in self?.currentMutationRevision?() }
        closedEvidenceBatches[id] = batch
        return batch
    }

    /// The deferred `loadOnOpen` batch for one section, created only when that section opens.
    public func onOpeningBatch(
        for sectionID: String, service: any ReportServing, id: String
    ) -> ReportBatchModel? {
        guard let deferred = plan.onOpening.first(where: { $0.sectionID == sectionID }) else {
            return nil
        }
        let key = "\(id)|\(sectionID)"
        if let existing = onOpeningBatches[key] { return existing }
        let batch = ReportBatchModel(id: id, slots: deferred.slots, service: service)
        batch.currentMutationRevision = { [weak self] in self?.currentMutationRevision?() }
        onOpeningBatches[key] = batch
        return batch
    }

    /// Resolves (and lazily creates for `loadOnOpen`) the batch that owns `slot`.
    public func batch(
        for slot: ReportSlot, service: any ReportServing, id: String, shownStatus: String?
    ) -> ReportBatchModel? {
        if plan.eager.contains(slot) {
            return batch(service: service, id: id, shownStatus: shownStatus)
        }
        if plan.closedEvidence.contains(slot) {
            return closedEvidenceBatch(service: service, id: id)
        }
        if let sectionID = plan.onOpeningSectionID(for: slot) {
            return onOpeningBatch(for: sectionID, service: service, id: id)
        }
        return nil
    }

    /// Returns the already-created batch owning `slot` without instantiating a deferred
    /// `loadOnOpen` batch.
    public func existingBatch(for slot: ReportSlot, id: String) -> ReportBatchModel? {
        if plan.eager.contains(slot) { return eagerBatches[id] }
        if plan.closedEvidence.contains(slot) { return closedEvidenceBatches[id] }
        if let sectionID = plan.onOpeningSectionID(for: slot) {
            return onOpeningBatches["\(id)|\(sectionID)"]
        }
        return nil
    }

    /// Refreshes closed-evidence and already-opened `loadOnOpen` batches for `id`, leaving
    /// still-unopened `loadOnOpen` sections untouched.
    public func refreshLoadedSecondary(id: String, mutationRevision: Int? = nil) async {
        var targets: [ReportBatchModel] = []
        if let aside = closedEvidenceBatches[id] { targets.append(aside) }
        let prefix = "\(id)|"
        for (key, batch) in onOpeningBatches where key.hasPrefix(prefix) {
            targets.append(batch)
        }
        await withDiscardingTaskGroup { group in
            for target in targets {
                group.addTask {
                    if let mutationRevision {
                        await target.refresh(forMutationRevision: mutationRevision)
                    } else {
                        await target.refresh()
                    }
                }
            }
        }
    }
}

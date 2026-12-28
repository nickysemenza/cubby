import CubbyAPI
import Foundation
import Observation

/// The Run slots one detail screen polls together as ONE batched read (`entityReport.getMany`),
/// derived from the Run's declared `presentation.page` sections within the server's 1...16 limit.
/// Cursor-paged reports (`run.changes`, `run.ai-usage`) stay out of the batch so each loads and
/// pages independently and preserves later pages across polls.
public enum RunReportBatch {
    /// The server's `entityReport.getMany` upper bound (`packages/schemas/src/entity-report.ts`).
    public static let maxBatchSize = 16

    /// Cursor-paged Run reports that must load on their own `ReportSlotModel` rather than the
    /// shared batch so `Load more` keeps working and later pages survive polls.
    public static let pagedSlots: Set<ReportSlot> = [
        .runChanges, .runAiUsage,
    ]

    /// Derives the distinct batchable report slots from `descriptor.presentation.page.sections`,
    /// preserving declaration order and excluding cursor-paged slots. `ReportBatchModel` splits
    /// batches larger than `maxBatchSize` (`REPORT_BATCH_LIMIT`) into sequential chunks.
    public static func batchableSlots(
        for descriptor: EntityDescriptor = EntityCatalog[.run]
    ) -> [ReportSlot] {
        var seen = Set<ReportSlot>()
        var result: [ReportSlot] = []
        // A figure's report counts too: a figure section does not repeat it in `draws`.
        let outputs = descriptor.presentation.page.sections.flatMap {
            DetailPagePlanner.sectionShows($0) + $0.draws + $0.reads
        }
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
        !pagedSlots.contains(slot) && slots.contains(slot)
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
    /// Per-slot failures returned alongside succeeded reports in `entityReport.getMany`.
    public private(set) var slotFailures: [ReportSlot: ReportSlotFailure] = [:]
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
    /// Optional member setting (e.g. recipe scale and line choices) forwarded to `entityReport.getMany`.
    public var setting: ReportSetting?
    /// The status the detail screen currently shows; set again after the record reloads.
    public var shownStatus: String?
    @ObservationIgnored public var onRecordStale: (@MainActor () -> Void)?

    @ObservationIgnored private let service: any ReportServing
    @ObservationIgnored private let slots: [ReportSlot]
    @ObservationIgnored private var lastRefreshedMutationRevision: Int?
    private let poll: PolledRead
    var pollTask: Task<Void, Never>? { poll.pollTask }
    var queuedLoads: Int { poll.queuedLoads }

    public init(
        id: String, slots: [ReportSlot] = RunReportBatch.slots, shownStatus: String? = nil,
        setting: ReportSetting? = nil,
        service: any ReportServing,
        waitForNextPoll: (@Sendable () async throws -> Void)? = nil
    ) {
        self.id = id
        self.slots = slots
        self.shownStatus = shownStatus
        self.setting = setting
        self.service = service
        poll = PolledRead(waitForNextPoll: waitForNextPoll ?? PolledRead.defaultPause)
        poll.owner = self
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
        lastRefreshedMutationRevision = revision
        await refresh()
    }

    public func refresh() async {
        await poll.refresh { [self] in
            let sentAt = ContinuousClock.now
            let requestSetting = setting
            do {
                var next: [ReportSlot: ReportPresentation] = [:]
                var nextSettings: [ReportSlot: ReportSetting?] = [:]
                var nextFailures: [ReportSlot: ReportSlotFailure] = [:]
                for chunk in RunReportBatch.chunked(slots) {
                    let output = try await service.reportsWithFailures(
                        slots: chunk, id: id, setting: requestSetting)
                    try Task.checkCancellation()
                    for (slot, report) in output.reports {
                        next[slot] = ReportPresentation(report)
                        nextSettings[slot] = requestSetting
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
                live = next.values.contains { $0.live }
                if let status = next.values.compactMap(\.status).first {
                    self.status = status
                    if poll.isStale(status, shown: shownStatus) { onRecordStale?() }
                }
                loadFailure = nil
                readAt = sentAt
                isLoaded = true
                revision += 1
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
                for slot in wanted { nextFailures.removeValue(forKey: slot) }
                for chunk in RunReportBatch.chunked(wanted) {
                    let output = try await service.reportsWithFailures(
                        slots: chunk, id: id, setting: requestSetting)
                    try Task.checkCancellation()
                    for (slot, report) in output.reports {
                        next[slot] = ReportPresentation(report)
                        nextSettings[slot] = requestSetting
                    }
                    for failure in output.failures {
                        nextFailures[failure.slot] = failure
                    }
                }
                presentations = next
                presentationSettings = nextSettings
                slotFailures = nextFailures
                live = next.values.contains { $0.live }
                if let status = next.values.compactMap(\.status).first {
                    self.status = status
                    if poll.isStale(status, shown: shownStatus) { onRecordStale?() }
                }
                readAt = sentAt
                revision += 1
            } catch {
                guard !Task.isCancelled, !error.isCancellation else { return }
                for slot in wanted {
                    slotFailures[slot] = ReportSlotFailure(slot: slot, message: error.userMessage)
                }
            }
        }
    }

    // MARK: Polling

    /// Keeps the batch fresh until the matching `release()`; the loop polls only while the
    /// record is `live`.
    public func retain() { poll.retain() }

    public func release() { poll.release() }

    /// Keeps the batch fresh for the calling task's lifetime (a screen's `.task`).
    public func hold() async { await poll.hold() }

    /// Starts the loop if a reader is waiting and none runs: after the record's status changes
    /// (a stopped run resumed) or an action ran.
    public func restartPolling() { poll.startPolling() }
}

/// One batch per record on a detail screen; the screen owns the store, so batches end with it.
@MainActor
public final class ReportBatchStore {
    /// The slots one read answers for: a Run's unless the page is another entity's.
    public let slots: [ReportSlot]
    private var batches: [String: ReportBatchModel] = [:]
    /// Called when the server reports a status the screen's record does not show.
    public var onRecordStale: (() -> Void)?

    public init(slots: [ReportSlot] = RunReportBatch.slots) { self.slots = slots }

    public func contains(_ slot: ReportSlot) -> Bool { slots.contains(slot) }

    public func batch(service: any ReportServing, id: String, shownStatus: String?)
        -> ReportBatchModel
    {
        if let existing = batches[id] {
            existing.shownStatus = shownStatus
            return existing
        }
        let batch = ReportBatchModel(
            id: id, slots: slots, shownStatus: shownStatus, service: service)
        batch.onRecordStale = { [weak self] in self?.onRecordStale?() }
        batches[id] = batch
        return batch
    }
}

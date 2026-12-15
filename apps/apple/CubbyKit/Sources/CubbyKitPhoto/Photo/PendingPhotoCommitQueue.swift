import CubbyKitCore
import Foundation
import Observation
import Synchronization

/// What a queued commit applies once its Undo window closes.
public enum PendingPhotoCommitWork: Codable, Sendable, Hashable {
    /// One confirmed review group (any destinations, create drafts, unattached uploads).
    case group(PhotoImportCommitPayload)
    /// A single-record attach (camera "Add to…", a detail screen) with optional follow-up
    /// presentation metadata the app applies after the images are attached.
    case attach(PhotoRecordAttachPayload)

    public var payload: PhotoImportCommitPayload {
        switch self {
        case .group(let payload): payload
        case .attach(let attach): attach.payload
        }
    }
}

/// A single-record attach: the frozen commit for one destination plus what the member asked the
/// record to show afterwards.
public struct PhotoRecordAttachPayload: Codable, Sendable, Hashable {
    public let payload: PhotoImportCommitPayload
    public let entity: EntityKey
    public let recordID: String
    /// The client id whose committed image should become the record's cover, if any.
    public let coverClientID: String?
    /// Subject-lift metadata for the cover: the lifted cutout's local file (already prepared on
    /// device) and whether the background was removed.
    public let subjectLift: SubjectLiftMetadata?

    public struct SubjectLiftMetadata: Codable, Sendable, Hashable {
        public let liftedFileURL: URL
        public let removesBackground: Bool

        public init(liftedFileURL: URL, removesBackground: Bool) {
            self.liftedFileURL = liftedFileURL
            self.removesBackground = removesBackground
        }
    }

    public init(
        payload: PhotoImportCommitPayload, entity: EntityKey, recordID: String, coverClientID: String? = nil,
        subjectLift: SubjectLiftMetadata? = nil
    ) {
        self.payload = payload
        self.entity = entity
        self.recordID = recordID
        self.coverClientID = coverClientID
        self.subjectLift = subjectLift
    }
}

/// One queued commit's durable record: its frozen work, the commit journal (which chunks the
/// server confirmed, which drafts it created, whether a chunk is ambiguous) and its phase.
public struct PendingPhotoCommitRecord: Codable, Sendable, Hashable, Identifiable {
    public enum StoredPhase: String, Codable, Sendable {
        /// Waiting out the Undo window, or committing without having sent anything yet.
        case pending
        /// A commit request was sent; the journal says whether its outcome is known.
        case sent
        case failed
    }

    public let id: String
    public let title: String
    public let createdAt: Date
    public let work: PendingPhotoCommitWork
    public var journal: PhotoImportCommitTransaction.Journal
    public var phase: StoredPhase
    public var failureMessage: String?

    public init(id: String, title: String, createdAt: Date, work: PendingPhotoCommitWork) {
        self.id = id
        self.title = title
        self.createdAt = createdAt
        self.work = work
        self.journal = PhotoImportCommitTransaction.Journal(payload: work.payload)
        self.phase = .pending
    }
}

/// Journals queued commits as one JSON file per job. Writes are atomic; a job's file is removed
/// only once its commit is confirmed or the member undid or discarded it.
public struct PendingPhotoCommitStore: Sendable {
    public let directory: URL

    public init(directory: URL) {
        self.directory = directory
    }

    private func url(for id: String) -> URL {
        directory.appendingPathComponent("\(id).json")
    }

    public func save(_ record: PendingPhotoCommitRecord) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try JSONEncoder.cubby().encode(record).write(to: url(for: record.id), options: .atomic)
    }

    public func remove(_ id: String) {
        try? FileManager.default.removeItem(at: url(for: id))
    }

    public func loadAll() -> [PendingPhotoCommitRecord] {
        guard
            let urls = try? FileManager.default.contentsOfDirectory(
                at: directory, includingPropertiesForKeys: nil)
        else { return [] }
        return urls.filter { $0.pathExtension == "json" }
            .compactMap {
                try? JSONDecoder.cubby().decode(PendingPhotoCommitRecord.self, from: Data(contentsOf: $0))
            }
            .sorted { $0.createdAt < $1.createdAt }
    }
}

/// The app-owned queue behind per-group commits. A confirmed group is held for a short Undo
/// window, then committed in the background — independent of the sheet that confirmed it, so
/// dismissing the sheet never cancels the commit. Every job is journaled on disk before anything
/// is sent; an ambiguous outcome is kept as `.needsReconciliation` and only ever settled by an
/// explicit `reconcile(jobID:)`, never by re-sending.
@MainActor
@Observable
public final class PendingPhotoCommitQueue {
    public enum Phase: Sendable, Equatable {
        case undoWindow(deadline: Date)
        case committing
        case committed(PhotoImportCommitResult)
        /// The server may have applied the commit; only `reconcile(jobID:)` may settle it.
        case needsReconciliation(String)
        /// A definite failure; `retry(jobID:)` sends it again, `discard(jobID:)` drops it.
        case failed(String)
        /// Recovered after relaunch without ever being sent: waits for an explicit `retry`.
        case interrupted

        public var isActive: Bool {
            switch self {
            case .undoWindow, .committing: true
            default: false
            }
        }
    }

    public struct Job: Identifiable, Sendable, Equatable {
        public let id: String
        public let title: String
        public let work: PendingPhotoCommitWork
        public internal(set) var phase: Phase
        public var photoCount: Int { work.payload.items.count }
    }

    public enum Mode: Sendable {
        case commit
        case reconcile
    }

    /// Runs one commit or reconciliation for a journal, reporting every journal change.
    public typealias Perform =
        @Sendable (
            _ journal: PhotoImportCommitTransaction.Journal, _ mode: Mode,
            _ onJournal: @escaping @Sendable (PhotoImportCommitTransaction.Journal) -> Void
        ) async throws -> PhotoImportCommitResult

    /// Applies an attach job's follow-up (cover, subject lift) after its images are committed.
    public typealias AttachFollowUp =
        @Sendable (PhotoRecordAttachPayload, PhotoImportCommitResult) async throws -> Void

    public static let defaultUndoWindow: Duration = .seconds(4)

    public private(set) var jobs: [Job] = []
    public let undoWindow: Duration
    /// Called on the main actor after each job's commit is confirmed (refresh affected records).
    public var onCommitted: (@MainActor (Job, PhotoImportCommitResult) -> Void)?

    private let store: PendingPhotoCommitStore?
    private let sleep: @Sendable (Duration) async throws -> Void
    private let now: @Sendable () -> Date
    private let perform: Perform
    private let attachFollowUp: AttachFollowUp?
    private let reportError: @Sendable (any Error, String) -> Void
    private var tasks: [String: Task<Void, Never>] = [:]
    private var records: [String: PendingPhotoCommitRecord] = [:]

    public init(
        store: PendingPhotoCommitStore?,
        undoWindow: Duration = PendingPhotoCommitQueue.defaultUndoWindow,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        now: @escaping @Sendable () -> Date = { Date() },
        attachFollowUp: AttachFollowUp? = nil,
        reportError: @escaping @Sendable (any Error, String) -> Void = { _, _ in },
        perform: @escaping Perform
    ) {
        self.reportError = reportError
        self.store = store
        self.undoWindow = undoWindow
        self.sleep = sleep
        self.now = now
        self.attachFollowUp = attachFollowUp
        self.perform = perform
    }

    /// The production queue: each job commits through a `PhotoImportCommitTransaction`.
    public convenience init(
        client: CubbyClient, store: PendingPhotoCommitStore?,
        undoWindow: Duration = PendingPhotoCommitQueue.defaultUndoWindow,
        attachFollowUp: AttachFollowUp? = nil,
        reportError: @escaping @Sendable (any Error, String) -> Void = { _, _ in }
    ) {
        self.init(
            store: store, undoWindow: undoWindow, attachFollowUp: attachFollowUp, reportError: reportError
        ) { journal, mode, onJournal in
            let transaction = PhotoImportCommitTransaction(
                journal: journal, client: client, onJournal: onJournal)
            switch mode {
            case .commit: return try await transaction.commit()
            case .reconcile: return try await transaction.reconcile()
            }
        }
    }

    /// The newest job still inside its Undo window — what the Undo toast shows.
    public var activeUndo: Job? {
        jobs.last { if case .undoWindow = $0.phase { true } else { false } }
    }

    public var hasActiveWork: Bool { jobs.contains { $0.phase.isActive } }
    public var jobsNeedingAttention: [Job] {
        jobs.filter {
            switch $0.phase {
            case .needsReconciliation, .failed, .interrupted: true
            default: false
            }
        }
    }

    public func job(_ id: String) -> Job? { jobs.first { $0.id == id } }

    /// Queues `work` behind the Undo window and returns its job id. The journal is on disk before
    /// this returns.
    @discardableResult
    public func enqueue(_ work: PendingPhotoCommitWork, title: String, id: String? = nil) -> String {
        let id = id ?? work.payload.id
        let record = PendingPhotoCommitRecord(id: id, title: title, createdAt: now(), work: work)
        records[id] = record
        persist(record)
        let deadline = now().addingTimeInterval(Self.seconds(undoWindow))
        upsert(Job(id: id, title: title, work: work, phase: .undoWindow(deadline: deadline)))
        let sleep = sleep
        let window = undoWindow
        tasks[id] = Task { [weak self] in
            do {
                try await sleep(window)
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            await self?.run(id, mode: .commit)
        }
        return id
    }

    /// Cancels a job still inside its Undo window. Returns `false` once the commit has started.
    @discardableResult
    public func undo(jobID: String) -> Bool {
        guard let job = job(jobID), case .undoWindow = job.phase else { return false }
        tasks.removeValue(forKey: jobID)?.cancel()
        jobs.removeAll { $0.id == jobID }
        records.removeValue(forKey: jobID)
        store?.remove(jobID)
        return true
    }

    /// Skips the rest of a job's Undo window.
    public func commitNow(jobID: String) {
        guard let job = job(jobID), case .undoWindow = job.phase else { return }
        tasks.removeValue(forKey: jobID)?.cancel()
        tasks[jobID] = Task { [weak self] in await self?.run(jobID, mode: .commit) }
    }

    /// Re-checks an ambiguous commit without resending it.
    public func reconcile(jobID: String) {
        guard let job = job(jobID), case .needsReconciliation = job.phase, tasks[jobID] == nil else { return }
        tasks[jobID] = Task { [weak self] in await self?.run(jobID, mode: .reconcile) }
    }

    /// Sends a definitely failed or interrupted job again. Never applies to an ambiguous job.
    public func retry(jobID: String) {
        guard let job = job(jobID), tasks[jobID] == nil else { return }
        switch job.phase {
        case .failed, .interrupted:
            tasks[jobID] = Task { [weak self] in await self?.run(jobID, mode: .commit) }
        default:
            return
        }
    }

    /// Drops a finished, failed or interrupted job and its journal. An ambiguous job is kept:
    /// discarding it would forget a commit that may have applied.
    public func discard(jobID: String) {
        guard let job = job(jobID), tasks[jobID] == nil else { return }
        if case .needsReconciliation = job.phase { return }
        if job.phase.isActive { return }
        jobs.removeAll { $0.id == jobID }
        records.removeValue(forKey: jobID)
        store?.remove(jobID)
    }

    /// Restores journaled jobs after relaunch. A job whose request was sent with an unknown
    /// outcome comes back as `.needsReconciliation`; a job never sent comes back `.interrupted`
    /// (the member may have meant to undo it), and nothing is resent automatically.
    public func recover() {
        guard let store else { return }
        for record in store.loadAll() where records[record.id] == nil {
            records[record.id] = record
            let phase: Phase
            if record.journal.isComplete {
                store.remove(record.id)
                records.removeValue(forKey: record.id)
                continue
            } else if record.journal.ambiguousClientIDs != nil {
                phase = .needsReconciliation("Cubby could not confirm whether these photos were added.")
            } else if record.phase == .failed {
                phase = .failed(record.failureMessage ?? "These photos were not added.")
            } else {
                phase = .interrupted
            }
            upsert(Job(id: record.id, title: record.title, work: record.work, phase: phase))
        }
    }

    /// Waits for every running job to settle (tests, app suspension).
    public func waitUntilIdle() async {
        while let (id, task) = tasks.first {
            await task.value
            if tasks[id] == task { tasks.removeValue(forKey: id) }
        }
    }

    // MARK: Running

    private func run(_ id: String, mode: Mode) async {
        guard var record = records[id] else {
            tasks.removeValue(forKey: id)
            return
        }
        setPhase(.committing, for: id)
        record.phase = .sent
        record.failureMessage = nil
        records[id] = record
        persist(record)
        let store = store
        let snapshot = record
        let latest = Mutex<PhotoImportCommitTransaction.Journal?>(nil)
        let onJournal: @Sendable (PhotoImportCommitTransaction.Journal) -> Void = { journal in
            latest.withLock { $0 = journal }
            var updated = snapshot
            updated.journal = journal
            updated.phase = .sent
            try? store?.save(updated)
        }
        do {
            let result = try await perform(record.journal, mode, onJournal)
            if case .attach(let attach) = record.work, let attachFollowUp {
                do {
                    try await attachFollowUp(attach, result)
                } catch {
                    reportError(error, "photos.commitQueue.attachFollowUp")
                }
            }
            tasks.removeValue(forKey: id)
            records.removeValue(forKey: id)
            store?.remove(id)
            setPhase(.committed(result), for: id)
            if let job = job(id) { onCommitted?(job, result) }
        } catch let failure as PhotoImportCommitFailure where failure.needsReconciliation {
            tasks.removeValue(forKey: id)
            if let journal = latest.withLock({ $0 }) { record.journal = journal }
            if record.journal.ambiguousClientIDs == nil {
                // The chunk that stopped was settled as definitely not applied or mixed.
                record.journal.ambiguousClientIDs = record.journal.payload.items
                    .map(\.clientID)
                    .filter { !record.journal.committedClientIDs.contains($0) }
            }
            record.phase = .sent
            record.failureMessage = failure.localizedDescription
            records[id] = record
            persist(record)
            setPhase(.needsReconciliation(failure.localizedDescription), for: id)
        } catch {
            tasks.removeValue(forKey: id)
            if let journal = latest.withLock({ $0 }) { record.journal = journal }
            record.journal.ambiguousClientIDs = nil
            record.phase = .failed
            record.failureMessage = Self.message(for: error)
            records[id] = record
            persist(record)
            setPhase(.failed(Self.message(for: error)), for: id)
        }
    }

    private func setPhase(_ phase: Phase, for id: String) {
        guard let index = jobs.firstIndex(where: { $0.id == id }) else { return }
        jobs[index].phase = phase
    }

    private func upsert(_ job: Job) {
        if let index = jobs.firstIndex(where: { $0.id == job.id }) {
            jobs[index] = job
        } else {
            jobs.append(job)
        }
    }

    private func persist(_ record: PendingPhotoCommitRecord) {
        do {
            try store?.save(record)
        } catch {
            reportError(error, "photos.commitQueue.persist")
        }
    }

    private static func message(for error: any Error) -> String {
        if let localized = error as? any LocalizedError, let description = localized.errorDescription,
            !description.isEmpty
        {
            return description
        }
        return "These photos were not added."
    }

    private static func seconds(_ duration: Duration) -> TimeInterval {
        let parts = duration.components
        return TimeInterval(parts.seconds) + TimeInterval(parts.attoseconds) / 1e18
    }
}

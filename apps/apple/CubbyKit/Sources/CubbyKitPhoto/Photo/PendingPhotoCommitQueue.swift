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

/// A local copy of one unconfirmed photo, kept beside its job so a Retry after the server
/// expired the staged upload can stage it again — even after relaunch. The path is relative to
/// the store directory because an iOS app container moves between launches.
public struct PhotoImportRestageSource: Codable, Sendable, Hashable {
    public let relativePath: String
    public let filename: String
    public let contentType: String
    public let size: Int
    public let width: Int
    public let height: Int
    public let capturedAt: Date?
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
        /// Some chunks are confirmed and the rest were never sent; Continue sends only the rest.
        case partial
    }

    public let id: String
    public let title: String
    public let createdAt: Date
    public let work: PendingPhotoCommitWork
    public var journal: PhotoImportCommitTransaction.Journal
    public var phase: StoredPhase
    public var failureMessage: String?
    /// Local copies of the photos, by client id, for restaging expired uploads.
    public var sources: [String: PhotoImportRestageSource]
    /// Staged images the server reported expired; the next Retry stages fresh copies first.
    public var expiredImageIDs: [ImageCode]?

    public init(
        id: String, title: String, createdAt: Date, work: PendingPhotoCommitWork,
        sources: [String: PhotoImportRestageSource] = [:]
    ) {
        self.id = id
        self.title = title
        self.createdAt = createdAt
        self.work = work
        self.journal = PhotoImportCommitTransaction.Journal(payload: work.payload)
        self.phase = .pending
        self.sources = sources
    }
}

/// Journals queued commits as one JSON file per job. Writes are atomic; a job's file (and its
/// local photo copies) is removed only once its commit is confirmed or the member undid or
/// discarded it.
public struct PendingPhotoCommitStore: Sendable {
    public let directory: URL

    public init(directory: URL) {
        self.directory = directory
    }

    private func url(for id: String) -> URL {
        directory.appendingPathComponent("\(id).json")
    }

    private func filesDirectory(for id: String) -> URL {
        directory.appendingPathComponent("files", isDirectory: true).appendingPathComponent(
            id, isDirectory: true)
    }

    public func save(_ record: PendingPhotoCommitRecord) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try JSONEncoder.cubby().encode(record).write(to: url(for: record.id), options: .atomic)
    }

    @discardableResult
    public func remove(
        _ id: String, reportError: (any Error, String) -> Void = { _, _ in }
    ) -> Bool {
        do {
            try removeIfPresent(url(for: id))
        } catch {
            reportError(error, "photos.commitQueue.removeJournal")
            return false
        }
        do {
            try removeIfPresent(filesDirectory(for: id))
        } catch {
            reportError(error, "photos.commitQueue.removeFiles")
        }
        return true
    }

    private func removeIfPresent(_ url: URL) throws {
        do {
            try FileManager.default.removeItem(at: url)
        } catch let error as CocoaError where error.code == .fileNoSuchFile {
            // A job can already have been removed.
        }
    }

    fileprivate func containsJournal(_ id: String) -> Bool {
        FileManager.default.fileExists(atPath: url(for: id).path)
    }

    /// Keeps an independent copy of each photo beside job `id`.
    public func retain(_ files: [String: PhotoFile], for id: String) throws -> [String:
        PhotoImportRestageSource]
    {
        guard !files.isEmpty else { return [:] }
        let folder = filesDirectory(for: id)
        try FileManager.default.createDirectory(
            at: folder.deletingLastPathComponent(), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        var retained = false
        defer { if !retained { try? removeIfPresent(folder) } }
        var sources: [String: PhotoImportRestageSource] = [:]
        for (index, entry) in files.sorted(by: { $0.key < $1.key }).enumerated() {
            let name = "\(index)"
            let destination = folder.appendingPathComponent(name)
            try FileManager.default.copyItem(at: entry.value.url, to: destination)
            let file = entry.value
            sources[entry.key] = PhotoImportRestageSource(
                relativePath: "files/\(id)/\(name)", filename: file.filename, contentType: file.contentType,
                size: file.size, width: file.width, height: file.height, capturedAt: file.capturedAt)
        }
        retained = true
        return sources
    }

    public func file(for source: PhotoImportRestageSource) throws -> PhotoFile {
        try PhotoFile(
            url: directory.appendingPathComponent(source.relativePath), filename: source.filename,
            contentType: source.contentType, size: source.size, width: source.width, height: source.height,
            capturedAt: source.capturedAt)
    }

    /// Adopts job journals with their retained bytes. A conflicting job stays in its original
    /// store. Keep the originals until all journal moves succeed so a rollback has its sources.
    public func adopt(_ other: PendingPhotoCommitStore) throws {
        let files = FileManager.default
        guard other.directory.standardizedFileURL != directory.standardizedFileURL,
            files.fileExists(atPath: other.directory.path)
        else { return }
        guard files.fileExists(atPath: directory.path) else {
            try files.createDirectory(
                at: directory.deletingLastPathComponent(), withIntermediateDirectories: true)
            try files.moveItem(at: other.directory, to: directory)
            return
        }

        let incoming = try other.journalURLs()
        var moves: [String] = []
        var redundant: [String] = []
        for url in incoming {
            let id = url.deletingPathExtension().lastPathComponent
            if containsJournal(id) {
                let source = try read(url)
                let destination = try read(self.url(for: id))
                guard source.id == id, destination.id == id,
                    source.work == destination.work, source.journal == destination.journal,
                    source.phase == destination.phase, source.expiredImageIDs == destination.expiredImageIDs,
                    source.sources.isEmpty, destination.sources.isEmpty,
                    !files.fileExists(atPath: other.filesDirectory(for: id).path)
                else { throw CocoaError(.fileWriteFileExists, userInfo: [NSURLErrorKey: self.url(for: id)]) }
                redundant.append(id)
            } else {
                let destination = filesDirectory(for: id)
                if files.fileExists(atPath: destination.path) {
                    // A previous attempt may have copied bytes before it could move the journal.
                    // Reuse only a byte-for-byte match of the entire owned directory.
                    guard
                        files.contentsEqual(
                            atPath: other.filesDirectory(for: id).path, andPath: destination.path)
                    else { throw CocoaError(.fileWriteFileExists, userInfo: [NSURLErrorKey: destination]) }
                }
                moves.append(id)
            }
        }

        try files.createDirectory(
            at: directory.appendingPathComponent("files", isDirectory: true),
            withIntermediateDirectories: true)
        var copied: [URL] = []
        var moved: [String] = []
        do {
            for id in moves {
                let source = other.filesDirectory(for: id)
                let destination = filesDirectory(for: id)
                if files.fileExists(atPath: source.path), !files.fileExists(atPath: destination.path) {
                    let staging = destination.deletingLastPathComponent()
                        .appendingPathComponent(".adopting-\(UUID().uuidString)", isDirectory: true)
                    defer { try? removeIfPresent(staging) }
                    try files.copyItem(at: source, to: staging)
                    try files.moveItem(at: staging, to: destination)
                    copied.append(destination)
                }
                try files.moveItem(at: other.url(for: id), to: url(for: id))
                moved.append(id)
            }
        } catch {
            // If moving a journal back fails, leave its destination bytes intact.
            for id in moved.reversed() {
                try? files.moveItem(at: url(for: id), to: other.url(for: id))
            }
            for folder in copied where !containsJournal(folder.lastPathComponent) {
                try? removeIfPresent(folder)
            }
            throw error
        }
        for id in redundant { try other.removeIfPresent(other.url(for: id)) }
        for id in moves { try other.removeIfPresent(other.filesDirectory(for: id)) }
    }

    private func journalURLs() throws -> [URL] {
        do {
            return try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
                .filter { $0.pathExtension == "json" }
        } catch let error as CocoaError
            where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile
        {
            return []
        }
    }

    private func read(_ url: URL) throws -> PendingPhotoCommitRecord {
        try JSONDecoder.cubby().decode(PendingPhotoCommitRecord.self, from: Data(contentsOf: url))
    }

    public func loadAll(
        reportError: (any Error, String) -> Void = { _, _ in }
    ) -> [PendingPhotoCommitRecord] {
        let urls: [URL]
        do {
            urls = try journalURLs()
        } catch {
            reportError(error, "photos.commitQueue.listJournals: \(directory.path)")
            return []
        }
        return urls.compactMap { url in
            do { return try read(url) } catch {
                reportError(error, "photos.commitQueue.readJournal: \(url.path)")
                return nil
            }
        }.sorted { $0.createdAt < $1.createdAt }
    }

}

/// The app-owned queue behind per-group commits. A confirmed group is held for a short Undo
/// window, then committed in the background — independent of the sheet that confirmed it, so
/// dismissing the sheet never cancels the commit. Every job is journaled on disk before anything
/// is sent; an ambiguous outcome is kept as `.needsReconciliation` and only ever settled by an
/// explicit `reconcile(jobID:)`, never by re-sending.
///
/// Two jobs that would create the same draft (the same source record and capture day, handed off
/// in separate taps) never both create it: the later job waits for the earlier one, then attaches
/// to the record it created. If the earlier job is undone or discarded the later one creates it.
@MainActor
@Observable
public final class PendingPhotoCommitQueue {
    public enum Phase: Sendable, Equatable {
        case undoWindow(deadline: Date)
        /// Waiting for an earlier job that creates the same record to settle.
        case waiting(onJobID: String)
        case committing
        case committed(PhotoImportCommitResult)
        /// The server may have applied the commit; only `reconcile(jobID:)` may settle it.
        case needsReconciliation(String)
        /// Some photos are confirmed; the rest were never sent. `retry(jobID:)` continues.
        case partiallyCommitted(committed: Int, total: Int)
        /// A definite failure; `retry(jobID:)` sends it again, `discard(jobID:)` drops it.
        case failed(String)
        /// Recovered after relaunch without ever being sent: waits for an explicit `retry`.
        case interrupted

        public var isActive: Bool {
            switch self {
            case .undoWindow, .committing, .waiting: true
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

    /// Runs one commit or reconciliation for a journal, reporting every journal change. The sink
    /// throws when the journal could not be written durably.
    public typealias Perform =
        @Sendable (
            _ journal: PhotoImportCommitTransaction.Journal, _ mode: Mode,
            _ onJournal: @escaping @Sendable (PhotoImportCommitTransaction.Journal) throws -> Void
        ) async throws -> PhotoImportCommitResult

    /// Stages fresh copies of photos whose staged uploads expired.
    public typealias Restage =
        @Sendable ([PhotoStagingSession.Item]) async throws -> [String: PhotoStagedImage]

    /// Applies an attach job's follow-up (cover, subject lift) after its images are committed.
    public typealias AttachFollowUp =
        @Sendable (PhotoRecordAttachPayload, PhotoImportCommitResult) async throws -> Void

    public static let defaultUndoWindow: Duration = .seconds(4)

    public private(set) var jobs: [Job] = []
    public let undoWindow: Duration
    /// Called on the main actor after each job's whole commit is confirmed.
    public var onCommitted: (@MainActor (Job, PhotoImportCommitResult) -> Void)?
    /// Called when part of a job is confirmed and the rest waits for Continue.
    public var onPartiallyCommitted: (@MainActor (Job, PhotoImportCommitResult) -> Void)?

    private var store: PendingPhotoCommitStore?
    private let sleep: @Sendable (Duration) async throws -> Void
    private let now: @Sendable () -> Date
    private let perform: Perform
    private let restage: Restage?
    private let attachFollowUp: AttachFollowUp?
    private let reportError: @Sendable (any Error, String) -> Void
    private var tasks: [String: Task<Void, Never>] = [:]
    private var records: [String: PendingPhotoCommitRecord] = [:]
    private var suspended = false
    /// Jobs cancelled by `suspend`, which may still write their journal once more.
    private var stopping: [Task<Void, Never>] = []
    private var discardedIDs: Set<String> = []
    private var pendingJournalSaves: Set<String> = []
    /// Records this queue's jobs created, by draft, kept after their jobs finish so a later tap
    /// on the same source and day attaches to the record instead of creating another.
    private var createdDrafts: [DraftKey: String] = [:]

    public init(
        store: PendingPhotoCommitStore?,
        undoWindow: Duration = PendingPhotoCommitQueue.defaultUndoWindow,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        now: @escaping @Sendable () -> Date = { Date() },
        restage: Restage? = nil,
        attachFollowUp: AttachFollowUp? = nil,
        reportError: @escaping @Sendable (any Error, String) -> Void = { _, _ in },
        perform: @escaping Perform
    ) {
        self.reportError = reportError
        self.store = store
        self.undoWindow = undoWindow
        self.sleep = sleep
        self.now = now
        self.restage = restage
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
            store: store, undoWindow: undoWindow,
            restage: { items in try await PhotoStagingSession(client: client).stageIfNeeded(items) },
            attachFollowUp: attachFollowUp, reportError: reportError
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
            case .needsReconciliation, .failed, .interrupted, .partiallyCommitted: true
            default: false
            }
        }
    }

    public func job(_ id: String) -> Job? { jobs.first { $0.id == id } }

    /// The confirmed client ids of an unfinished job (a partial commit), for returning only the
    /// unconfirmed photos to editing when it is discarded.
    public func confirmedClientIDs(of jobID: String) -> Set<String> {
        records[jobID]?.journal.committedClientIDs ?? []
    }

    /// The record each confirmed create draft of an unfinished job made, by draft id.
    public func createdDestinations(of jobID: String) -> [String: String] {
        records[jobID]?.journal.createdDestinations ?? [:]
    }

    /// Queues `work` behind the Undo window and returns its job id. The journal is on disk before
    /// this returns. `files` are the photos' local files, kept so an expired upload can be staged
    /// again on Retry.
    @discardableResult
    public func enqueue(
        _ work: PendingPhotoCommitWork, title: String, id: String? = nil, files: [String: PhotoFile] = [:]
    ) -> String {
        let id = id ?? work.payload.id
        if job(id)?.work == work { return id }
        do { return try enqueuePersisted(work, title: title, id: id, files: files) } catch {
            reportError(error, "photos.commitQueue.enqueue")
            return id
        }
    }

    /// Accepts new work only after its sources and journal are ready. Callers can release the
    /// original selection after this succeeds.
    @discardableResult
    public func enqueuePersisted(
        _ work: PendingPhotoCommitWork, title: String, id: String? = nil, files: [String: PhotoFile] = [:]
    ) throws -> String {
        let id = id ?? work.payload.id
        guard !suspended else { throw CancellationError() }
        guard job(id) == nil, records[id] == nil, store?.containsJournal(id) != true else {
            throw CocoaError(.fileWriteFileExists)
        }
        let sources = try store?.retain(files, for: id) ?? [:]
        var record = PendingPhotoCommitRecord(
            id: id, title: title, createdAt: now(), work: work, sources: sources)
        // A record another job already created (an earlier tap on the same source and day)
        // is attached to instead of created again.
        record.journal.createdDestinations.merge(knownCreatedDestinations(for: record)) { current, _ in
            current
        }
        do {
            try store?.save(record)
        } catch {
            if !sources.isEmpty { store?.remove(id, reportError: reportError) }
            throw error
        }
        records[id] = record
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
        guard remove(jobID) else {
            setPhase(.interrupted, for: jobID)
            return false
        }
        resumeWaiters()
        return true
    }

    /// Skips the rest of a job's Undo window.
    public func commitNow(jobID: String) {
        guard let job = job(jobID), case .undoWindow = job.phase else { return }
        setPhase(.committing, for: jobID)
        tasks.removeValue(forKey: jobID)?.cancel()
        tasks[jobID] = Task { [weak self] in await self?.run(jobID, mode: .commit) }
    }

    /// Re-checks an ambiguous commit without resending it.
    public func reconcile(jobID: String) {
        guard let job = job(jobID), case .needsReconciliation = job.phase, tasks[jobID] == nil else { return }
        tasks[jobID] = Task { [weak self] in await self?.run(jobID, mode: .reconcile) }
    }

    /// Sends a definitely failed, interrupted or partly confirmed job again — only the photos
    /// the server has not confirmed. Never applies to an ambiguous job.
    public func retry(jobID: String) {
        guard let job = job(jobID), tasks[jobID] == nil else { return }
        switch job.phase {
        case .failed, .interrupted, .partiallyCommitted:
            tasks[jobID] = Task { [weak self] in await self?.run(jobID, mode: .commit) }
        default:
            return
        }
    }

    /// Drops a finished, failed, interrupted or partly confirmed job and its journal. An
    /// ambiguous job is kept: discarding it would forget a commit that may have applied.
    public func discard(jobID: String) {
        guard let job = job(jobID), tasks[jobID] == nil else { return }
        if case .needsReconciliation = job.phase { return }
        if job.phase.isActive { return }
        if remove(jobID) { resumeWaiters() }
    }

    /// Restores journaled jobs after relaunch. A job whose request was sent with an unknown
    /// outcome comes back as `.needsReconciliation`; a job never sent comes back `.interrupted`
    /// (the member may have meant to undo it), and nothing is resent automatically.
    public func recover() {
        guard let store else { return }
        suspended = false
        var readFailed = false
        let loaded = store.loadAll { error, context in
            readFailed = true
            reportError(error, context)
        }.filter { records[$0.id] == nil }
        for record in loaded { records[record.id] = record }
        // Propagate created destinations from every loaded journal — including already-completed
        // ones — before deleting completed journals, so a waiting sibling never recreates a record
        // after a crash between journal save and propagation.
        var propagated: Set<String> = []
        for record in records.values where propagateCreatedDestinations(from: record) {
            propagated.insert(record.id)
        }
        for original in loaded {
            guard let record = records[original.id] else { continue }
            let phase: Phase
            if record.journal.isComplete {
                if !readFailed, propagated.contains(record.id),
                    store.remove(record.id, reportError: reportError)
                {
                    records.removeValue(forKey: record.id)
                }
                continue
            } else if record.journal.ambiguousClientIDs != nil {
                phase = .needsReconciliation("Cubby could not confirm whether these photos were added.")
            } else if record.phase == .failed {
                phase = .failed(record.failureMessage ?? "These photos were not added.")
            } else if !record.journal.committedClientIDs.isEmpty {
                phase = .partiallyCommitted(
                    committed: record.journal.committedClientIDs.count,
                    total: record.journal.payload.items.count)
            } else {
                phase = .interrupted
            }
            upsert(Job(id: record.id, title: record.title, work: record.work, phase: phase))
        }
        jobs.sort { first, second in
            let a = records[first.id]?.createdAt ?? .distantFuture
            let b = records[second.id]?.createdAt ?? .distantFuture
            return a == b ? first.id < second.id : a < b
        }
    }

    /// Stops every job without sending more (sign-out, account or server switch). When
    /// `discardPersisted` is true (explicit sign-out, where the session credential is revoked),
    /// removes persisted journals and local file copies for this session so they are not stranded.
    public func suspend(discardPersisted: Bool = false) {
        suspended = true
        for task in tasks.values { task.cancel() }
        stopping += tasks.values
        if discardPersisted, let store {
            discardedIDs.formUnion(records.keys)
            discardedIDs.formUnion(store.loadAll(reportError: reportError).map(\.id))
            removeDiscarded()
        }
        tasks = [:]
        jobs = []
        records = [:]
        createdDrafts = [:]
        pendingJournalSaves = []
    }

    private func removeDiscarded() {
        for id in discardedIDs { store?.remove(id, reportError: reportError) }
    }

    /// After `suspend`, waits until no cancelled job can write its journal again, so another queue
    /// may open the same directory. A discarded queue removes what those last writes left.
    public func waitUntilStopped() async {
        while let task = stopping.popLast() { await task.value }
        removeDiscarded()
    }

    /// Moves this queue's jobs and journals to `destination` and picks up what is already kept
    /// there. Waits for running jobs first, because each writes to the store it started with.
    /// Returns `false` when the queue was suspended meanwhile.
    public func move(to destination: PendingPhotoCommitStore) async throws -> Bool {
        while !tasks.isEmpty { await waitUntilIdle() }
        guard !suspended, let store else { return false }
        do {
            try destination.adopt(store)
        } catch {
            // A failed rollback can leave an already published journal at the destination.
            // Do not let the old queue recreate that journal or commit the same work.
            for id in records.keys where !store.containsJournal(id) && destination.containsJournal(id) {
                records.removeValue(forKey: id)
                jobs.removeAll { $0.id == id }
            }
            throw error
        }
        self.store = destination
        recover()
        return true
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
        guard !suspended, !Task.isCancelled, var record = records[id] else { return }
        if mode == .commit {
            record.journal.createdDestinations.merge(knownCreatedDestinations(for: record)) { current, _ in
                current
            }
            records[id] = record
        }
        if mode == .commit, let blocker = blockingJob(for: id) {
            tasks.removeValue(forKey: id)
            setPhase(.waiting(onJobID: blocker), for: id)
            return
        }
        setPhase(.committing, for: id)
        record.phase = .sent
        record.failureMessage = nil
        if mode == .commit, let expired = record.expiredImageIDs, !expired.isEmpty {
            do {
                record.journal = try await restaged(record, expired: Set(expired))
                guard !suspended, !Task.isCancelled else { return }
                record.expiredImageIDs = nil
            } catch {
                guard !suspended, !Task.isCancelled else { return }
                records[id] = record
                fail(id, record: &record, message: Self.message(for: error))
                return
            }
        }
        if mode == .commit {
            record.journal.createdDestinations.merge(knownCreatedDestinations(for: record)) { current, _ in
                current
            }
        }
        records[id] = record
        do {
            // Fail closed: nothing is sent until the record is durable.
            try store?.save(record)
        } catch {
            reportError(error, "photos.commitQueue.persist")
            let message = PhotoImportCommitFailure.journalNotPersisted("").localizedDescription
            if record.journal.ambiguousClientIDs != nil || pendingJournalSaves.contains(id) {
                // Never demote an already-ambiguous commit to `.failed`, which would allow Discard
                // to forget a commit the server may have applied.
                tasks.removeValue(forKey: id)
                record.phase = .sent
                record.failureMessage = message
                records[id] = record
                setPhase(.needsReconciliation(message), for: id)
            } else {
                fail(id, record: &record, message: message)
            }
            return
        }
        let store = store
        let report = reportError
        let snapshot = record
        let latest = Mutex<PhotoImportCommitTransaction.Journal?>(nil)
        let onJournal: @Sendable (PhotoImportCommitTransaction.Journal) throws -> Void = { journal in
            var updated = snapshot
            updated.journal = journal
            updated.phase = .sent
            do {
                try store?.save(updated)
            } catch {
                report(error, "photos.commitQueue.persist")
                throw error
            }
            // Only a durable journal becomes the queue's view, so a failed pre-send write never
            // looks like an ambiguous send.
            latest.withLock { $0 = journal }
        }
        do {
            let result: PhotoImportCommitResult
            if pendingJournalSaves.remove(id) != nil {
                result = record.journal.result
            } else {
                result = try await perform(record.journal, mode, onJournal)
            }
            guard !suspended else { return }
            if let journal = latest.withLock({ $0 }) { record.journal = journal }
            record.journal.committedClientIDs.formUnion(result.committedClientIDs)
            record.journal.createdDestinations.merge(result.createdDestinations) { current, _ in current }
            record.journal.ambiguousClientIDs = nil
            // The transaction's last write is best effort after the server has replied. Keep
            // the completed proof before applying follow-up or dropping the in-flight journal.
            if latest.withLock({ $0 }) != record.journal {
                do {
                    try store?.save(record)
                } catch {
                    reportError(error, "photos.commitQueue.persist")
                    tasks.removeValue(forKey: id)
                    pendingJournalSaves.insert(id)
                    records[id] = record
                    setPhase(
                        .needsReconciliation("Cubby could not save the confirmed photo import. Try again."),
                        for: id)
                    return
                }
            }
            let propagated = propagateCreatedDestinations(from: record)
            guard record.journal.isComplete else {
                tasks.removeValue(forKey: id)
                // Only part of the group is confirmed (a reconciled chunk of a larger group): keep
                // the journal so Continue sends just the photos that were never submitted.
                record.phase = .partial
                records[id] = record
                persist(record)
                setPhase(
                    .partiallyCommitted(
                        committed: record.journal.committedClientIDs.count,
                        total: record.journal.payload.items.count),
                    for: id)
                if let job = job(id) { onPartiallyCommitted?(job, record.journal.result) }
                resumeWaiters()
                return
            }
            let complete = record.journal.result
            if case .attach(let attach) = record.work, let attachFollowUp {
                do {
                    try await attachFollowUp(attach, complete)
                } catch {
                    reportError(error, "photos.commitQueue.attachFollowUp")
                }
            }
            guard !suspended, !Task.isCancelled else { return }
            tasks.removeValue(forKey: id)
            if propagated, store?.remove(id, reportError: reportError) != false {
                records.removeValue(forKey: id)
            } else {
                records[id] = record
                persist(record)
            }
            setPhase(.committed(complete), for: id)
            if let job = job(id) { onCommitted?(job, complete) }
            resumeWaiters()
        } catch {
            guard !suspended else { return }
            tasks.removeValue(forKey: id)
            if let journal = latest.withLock({ $0 }) { record.journal = journal }
            _ = propagateCreatedDestinations(from: record)
            if let expired = error as? PhotoImportCommitFailure,
                case .stagedImagesExpired(let missing) = expired
            {
                record.expiredImageIDs = missing
                record.journal.ambiguousClientIDs = nil
            }
            if record.journal.ambiguousClientIDs != nil {
                // A chunk is durably marked in flight: only reconciliation may settle it.
                let message =
                    (error as? LocalizedError)?.errorDescription
                    ?? "Cubby could not confirm whether these photos were added."
                record.phase = .sent
                record.failureMessage = message
                records[id] = record
                persist(record)
                setPhase(.needsReconciliation(message), for: id)
            } else {
                // Nothing is in flight (refused before sending, or definitely not applied).
                fail(id, record: &record, message: Self.message(for: error))
            }
            // Earlier chunks may have committed before the later chunk failed; release their
            // locks, camera ownership and optimistic previews now instead of stranding them.
            if !record.journal.committedClientIDs.isEmpty, let job = job(id) {
                onPartiallyCommitted?(job, record.journal.result)
            }
            resumeWaiters()
        }
    }

    private func fail(_ id: String, record: inout PendingPhotoCommitRecord, message: String) {
        tasks.removeValue(forKey: id)
        record.phase = .failed
        record.failureMessage = message
        records[id] = record
        persist(record)
        setPhase(.failed(message), for: id)
    }

    /// Stages fresh copies of the job's expired, unconfirmed photos from its local copies.
    private func restaged(
        _ record: PendingPhotoCommitRecord, expired: Set<ImageCode>
    ) async throws -> PhotoImportCommitTransaction.Journal {
        let stale = record.journal.payload.items.filter {
            expired.contains($0.staged.imageID) && !record.journal.committedClientIDs.contains($0.clientID)
        }
        guard !stale.isEmpty else { return record.journal }
        guard let restage, let store else {
            throw PhotoImportCommitFailure.stagedImagesExpired(Array(expired))
        }
        let items = try stale.map { item -> PhotoStagingSession.Item in
            guard let source = record.sources[item.clientID] else {
                throw PhotoImportCommitFailure.stagedImagesExpired(Array(expired))
            }
            if case .reuse = item.restageChoice {
                // The explicitly selected existing image is gone. Do not substitute another.
                throw PhotoImportCommitFailure.stagedImagesExpired(Array(expired))
            }
            return PhotoStagingSession.Item(
                clientID: item.clientID, file: try store.file(for: source), analysis: item.analysis,
                duplicateChoice: item.restageChoice)
        }
        let fresh = try await restage(items)
        return record.journal.replacingStaged(fresh)
    }

    // MARK: Shared create drafts

    private struct DraftKey: Hashable {
        let draftID: String
        let routeID: String
    }

    /// Drafts of `record` that still have unconfirmed photos and no created record yet.
    private func unresolvedDrafts(_ record: PendingPhotoCommitRecord) -> Set<DraftKey> {
        let pendingDrafts = Set(
            record.journal.payload.items
                .filter { !record.journal.committedClientIDs.contains($0.clientID) }
                .compactMap(\.createDraftID))
        return Set(
            record.journal.payload.drafts
                .filter {
                    pendingDrafts.contains($0.draftID)
                        && record.journal.createdDestinations[$0.draftID] == nil
                }
                .map { DraftKey(draftID: $0.draftID, routeID: $0.routeID) })
    }

    /// The earliest unfinished job that would create one of `id`'s drafts too.
    private func blockingJob(for id: String) -> String? {
        guard let record = records[id], let index = jobs.firstIndex(where: { $0.id == id }) else {
            return nil
        }
        let drafts = unresolvedDrafts(record)
        guard !drafts.isEmpty else { return nil }
        if let uncertain = jobs.first(where: { job in
            guard job.id != id, let other = records[job.id], other.journal.ambiguousClientIDs != nil else {
                return false
            }
            return !drafts.isDisjoint(with: unresolvedDrafts(other))
        }) {
            return uncertain.id
        }
        for earlier in jobs[..<index] {
            guard let other = records[earlier.id] else { continue }
            if !drafts.isDisjoint(with: unresolvedDrafts(other)) { return earlier.id }
        }
        return nil
    }

    /// Records other unfinished jobs already created for `record`'s drafts.
    private func knownCreatedDestinations(for record: PendingPhotoCommitRecord) -> [String: String] {
        let drafts = Set(
            record.journal.payload.drafts.map { DraftKey(draftID: $0.draftID, routeID: $0.routeID) })
        var known: [String: String] = [:]
        for (key, created) in createdDrafts where drafts.contains(key) { known[key.draftID] = created }
        for other in records.values {
            for draft in other.journal.payload.drafts
            where drafts.contains(DraftKey(draftID: draft.draftID, routeID: draft.routeID)) {
                if let created = other.journal.createdDestinations[draft.draftID] {
                    known[draft.draftID] = created
                }
            }
        }
        return known
    }

    /// Hands every record `record` created to other unfinished jobs sharing that draft, durably,
    /// so they attach to it instead of creating it again (also after relaunch).
    private func propagateCreatedDestinations(from record: PendingPhotoCommitRecord) -> Bool {
        let created = record.journal.payload.drafts.compactMap { draft -> (DraftKey, String)? in
            record.journal.createdDestinations[draft.draftID].map {
                (DraftKey(draftID: draft.draftID, routeID: draft.routeID), $0)
            }
        }
        guard !created.isEmpty else { return true }
        var savedAll = true
        for (key, createdID) in created where createdDrafts[key] == nil { createdDrafts[key] = createdID }
        for (otherID, var other) in records where otherID != record.id {
            var changed = false
            for (key, createdID) in created
            where other.journal.createdDestinations[key.draftID] == nil
                && other.journal.payload.drafts.contains(where: {
                    $0.draftID == key.draftID && $0.routeID == key.routeID
                })
            {
                other.journal.createdDestinations[key.draftID] = createdID
                changed = true
            }
            guard changed else { continue }
            if job(otherID)?.phase == .committing {
                savedAll = false
                continue
            }
            do {
                try store?.save(other)
                records[otherID] = other
            } catch {
                reportError(error, "photos.commitQueue.persist")
                savedAll = false
            }
        }
        return savedAll
    }

    /// Starts every waiting job whose blocker has settled.
    private func resumeWaiters() {
        guard !suspended else { return }
        for job in jobs {
            guard case .waiting = job.phase, tasks[job.id] == nil, records[job.id] != nil else { continue }
            if let blocker = blockingJob(for: job.id) {
                setPhase(.waiting(onJobID: blocker), for: job.id)
                continue
            }
            let id = job.id
            setPhase(.committing, for: id)
            tasks[id] = Task { [weak self] in await self?.run(id, mode: .commit) }
        }
    }

    private func remove(_ id: String) -> Bool {
        if let record = records[id], !propagateCreatedDestinations(from: record) { return false }
        guard store?.remove(id, reportError: reportError) != false else { return false }
        jobs.removeAll { $0.id == id }
        records.removeValue(forKey: id)
        return true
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

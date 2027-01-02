import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto

/// Records each `perform` call and answers with a scripted result.
private final class PerformScript: Sendable {
    let calls = Mutex<[PendingPhotoCommitQueue.Mode]>([])
    let results = Mutex<[Result<PhotoImportCommitResult, PhotoImportCommitFailure>]>([])

    func push(_ result: Result<PhotoImportCommitResult, PhotoImportCommitFailure>) {
        results.withLock { $0.append(result) }
    }

    var perform: PendingPhotoCommitQueue.Perform {
        { [self] journal, mode, onJournal in
            calls.withLock { $0.append(mode) }
            var sent = journal
            sent.ambiguousClientIDs = journal.payload.items.map(\.clientID)
            try onJournal(sent)
            let next = results.withLock {
                $0.isEmpty ? .success(PhotoImportCommitResult()) : $0.removeFirst()
            }
            return try next.get()
        }
    }
}

@MainActor
@Suite("Pending photo commit queue", .serialized)
struct PendingPhotoCommitQueueTests {
    private func payload(id: String = "job-1") -> PhotoImportCommitPayload {
        PhotoImportCommitPayload(
            id: id, deviceID: nil,
            items: [
                PhotoImportCommitItem(
                    clientID: "c1",
                    staged: PhotoStagedImage(imageID: ImageCode("IMG-1"), reusedExisting: false),
                    routeID: "product-self", sourceEntity: .product, sourceID: "PRD-0001",
                    destination: .existing(candidateID: "PRD-0001"), reuseExisting: false,
                    replaceConfirmed: false,
                    analysis: analysis("c1"))
            ], drafts: [])
    }

    private func temporaryStore() -> PendingPhotoCommitStore {
        PendingPhotoCommitStore(
            directory: FileManager.default.temporaryDirectory.appendingPathComponent(
                "pending-commits-\(UUID().uuidString)", isDirectory: true))
    }

    @Test func undoInsideTheWindowCancelsTheCommitAndItsJournal() async throws {
        let window = Gate()
        let script = PerformScript()
        let store = temporaryStore()
        defer { try? FileManager.default.removeItem(at: store.directory) }
        let queue = PendingPhotoCommitQueue(
            store: store, sleep: { _ in try await window.pass() }, perform: script.perform)

        let id = queue.enqueue(.group(payload()), title: "Add to Sample")
        await window.arrivals()
        #expect(queue.undoableJobs.map(\.id) == [id])
        #expect(store.loadAll().map(\.id) == [id])

        #expect(queue.undo(jobID: id))
        window.open()
        await queue.waitUntilIdle()

        #expect(script.calls.withLock { $0.isEmpty })
        #expect(queue.jobs.isEmpty)
        #expect(queue.undoableJobs.isEmpty)
        #expect(store.loadAll().isEmpty)
    }

    @Test func afterTheWindowTheCommitRunsOnceInTheBackground() async throws {
        let window = Gate()
        let script = PerformScript()
        let store = temporaryStore()
        defer { try? FileManager.default.removeItem(at: store.directory) }
        script.push(.success(PhotoImportCommitResult(committedClientIDs: ["c1"])))
        let queue = PendingPhotoCommitQueue(
            store: store, sleep: { _ in try await window.pass() }, perform: script.perform)
        var committed: [String] = []
        queue.onCommitted = { job, _ in committed.append(job.id) }

        let id = queue.enqueue(.group(payload()), title: "Add to Sample")
        await window.arrivals()
        window.release()
        await queue.waitUntilIdle()

        #expect(script.calls.withLock { $0 } == [.commit])
        #expect(
            queue.job(id)?.phase
                == .committed(
                    PhotoImportCommitResult(
                        committedClientIDs: ["c1"], committedImageIDs: ["c1": ImageCode("IMG-1")])))
        #expect(committed == [id])
        #expect(!queue.undo(jobID: id))
        #expect(store.loadAll().isEmpty)
    }

    /// An ambiguous outcome stays on disk as needing reconciliation; relaunch recovers it without
    /// resending, and only `reconcile(jobID:)` settles it.
    @Test func anAmbiguousOutcomeIsRetainedAndOnlyReconciled() async throws {
        let script = PerformScript()
        let store = temporaryStore()
        defer { try? FileManager.default.removeItem(at: store.directory) }
        script.push(.failure(.commitOutcomeUncertain([ImageCode("IMG-1")])))
        let queue = PendingPhotoCommitQueue(store: store, sleep: { _ in }, perform: script.perform)

        let id = queue.enqueue(.group(payload()), title: "Add to Sample")
        await queue.waitUntilIdle()
        guard case .needsReconciliation = queue.job(id)?.phase else {
            Issue.record("expected needsReconciliation, got \(String(describing: queue.job(id)?.phase))")
            return
        }
        queue.discard(jobID: id)
        #expect(queue.job(id) != nil)
        #expect(store.loadAll().first?.journal.ambiguousClientIDs == ["c1"])

        // Relaunch: the recovered job waits for reconciliation and nothing is resent.
        let relaunched = PendingPhotoCommitQueue(store: store, sleep: { _ in }, perform: script.perform)
        relaunched.recover()
        guard case .needsReconciliation = relaunched.job(id)?.phase else {
            Issue.record("expected recovered needsReconciliation")
            return
        }
        relaunched.retry(jobID: id)
        await relaunched.waitUntilIdle()
        #expect(script.calls.withLock { $0 } == [.commit])

        script.push(.success(PhotoImportCommitResult(committedClientIDs: ["c1"])))
        relaunched.reconcile(jobID: id)
        await relaunched.waitUntilIdle()
        #expect(script.calls.withLock { $0 } == [.commit, .reconcile])
        #expect(
            relaunched.job(id)?.phase
                == .committed(
                    PhotoImportCommitResult(
                        committedClientIDs: ["c1"], committedImageIDs: ["c1": ImageCode("IMG-1")])))
        #expect(store.loadAll().isEmpty)
    }

    @Test func aJobNeverSentRecoversAsInterruptedInsteadOfCommitting() async throws {
        let window = Gate()
        let script = PerformScript()
        let store = temporaryStore()
        defer {
            window.open()
            try? FileManager.default.removeItem(at: store.directory)
        }
        let queue = PendingPhotoCommitQueue(
            store: store, sleep: { _ in try await window.pass() }, perform: script.perform)
        let id = queue.enqueue(.group(payload()), title: "Add to Sample")
        await window.arrivals()

        let relaunched = PendingPhotoCommitQueue(store: store, sleep: { _ in }, perform: script.perform)
        relaunched.recover()
        #expect(relaunched.job(id)?.phase == .interrupted)
        await relaunched.waitUntilIdle()
        #expect(script.calls.withLock { $0.isEmpty })
        _ = queue.undo(jobID: id)
    }

    @Test func adoptedJobsMoveWithTheirPhotosAndNeverReplaceOnesAlreadyThere() async throws {
        let from = temporaryStore()
        let to = temporaryStore()
        defer {
            try? FileManager.default.removeItem(at: from.directory)
            try? FileManager.default.removeItem(at: to.directory)
        }
        func keep(_ id: String, title: String, in store: PendingPhotoCommitStore) throws {
            try store.save(
                PendingPhotoCommitRecord(
                    id: id, title: title, createdAt: Date(timeIntervalSince1970: 0),
                    work: .group(payload(id: id)), sources: [:]))
        }
        try keep("both", title: "Earlier", in: from)
        try keep("moved", title: "Moved", in: from)
        try keep("both", title: "Here", in: to)
        let photo = from.directory.appendingPathComponent("files/moved/0")
        try FileManager.default.createDirectory(
            at: photo.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("synthetic".utf8).write(to: photo)

        try to.adopt(from)
        #expect(Set(to.loadAll().map(\.title)) == ["Here", "Moved"])
        #expect(
            FileManager.default.fileExists(
                atPath: to.directory.appendingPathComponent("files/moved/0").path))
        #expect(from.loadAll().isEmpty)
    }

    @Test func adoptionPreservesBothFilesWhenAnOrphanConflictsWithTheIncomingJob() throws {
        let from = temporaryStore()
        let to = temporaryStore()
        defer {
            try? FileManager.default.removeItem(at: from.directory)
            try? FileManager.default.removeItem(at: to.directory)
        }
        let file = try PhotoFile.materialize(
            ImageEncoding.encode(TestImages.canvas(width: 32, height: 24, subject: false), as: .jpeg),
            filename: "incoming.jpg")
        let sources = try from.retain(["c1": file], for: "job-1")
        try from.save(
            .init(id: "job-1", title: "Incoming", createdAt: .now, work: .group(payload()), sources: sources))
        let orphan = to.directory.appendingPathComponent("files/job-1/0")
        try FileManager.default.createDirectory(
            at: orphan.deletingLastPathComponent(), withIntermediateDirectories: true)
        let otherBytes = Data("other synthetic bytes".utf8)
        try otherBytes.write(to: orphan)

        #expect(throws: CocoaError.self) { try to.adopt(from) }
        #expect(to.loadAll().isEmpty)
        #expect(from.loadAll().map(\.id) == ["job-1"])
        let source = try #require(sources["c1"])
        #expect(try Data(contentsOf: from.file(for: source).url) == Data(contentsOf: file.url))
        #expect(try Data(contentsOf: orphan) == otherBytes)
    }

    @Test func duplicateEnqueueKeepsTheFirstUndoWindowAndCommitNowStartsOnce() async throws {
        let window = Gate()
        let store = temporaryStore()
        defer {
            window.open()
            try? FileManager.default.removeItem(at: store.directory)
        }
        let script = PerformScript()
        script.push(.success(.init(committedClientIDs: ["c1"])))
        let queue = PendingPhotoCommitQueue(
            store: store, sleep: { _ in try await window.pass() }, perform: script.perform)
        let id = queue.enqueue(.group(payload()), title: "First")
        await window.arrivals()
        let phase = queue.job(id)?.phase

        #expect(queue.enqueue(.group(payload()), title: "Duplicate") == id)
        #expect(throws: CocoaError.self) {
            try queue.enqueuePersisted(.group(payload(id: "other")), title: "Conflicting", id: id)
        }
        #expect(queue.job(id)?.phase == phase)
        #expect(store.loadAll().first?.title == "First")
        queue.commitNow(jobID: id)
        queue.commitNow(jobID: id)
        await queue.waitUntilIdle()
        #expect(script.calls.withLock { $0.count } == 1)
    }

    @Test func recoveryReportsMalformedJournalAndRecoversReadableWork() throws {
        let store = temporaryStore()
        defer { try? FileManager.default.removeItem(at: store.directory) }
        let id = "job-1"
        try store.save(.init(id: id, title: "Valid", createdAt: .now, work: .group(payload())))
        try Data("{".utf8).write(to: store.directory.appendingPathComponent("malformed.json"))
        let failures = Mutex<[String]>([])
        let queue = PendingPhotoCommitQueue(
            store: store, reportError: { _, context in failures.withLock { $0.append(context) } },
            perform: PerformScript().perform)

        queue.recover()
        #expect(queue.job(id)?.phase == .interrupted)
        #expect(failures.withLock { $0.count == 1 && $0[0].hasSuffix("malformed.json") })
    }

    /// The next session opens the same journals, so it waits for a cancelled commit's last write.
    @Test func aDiscardedQueueLeavesNoJournalFromALateWrite() async throws {
        let sending = Gate()
        let store = temporaryStore()
        defer { try? FileManager.default.removeItem(at: store.directory) }
        let queue = PendingPhotoCommitQueue(store: store, sleep: { _ in }) { journal, _, onJournal in
            await sending.hold()
            try onJournal(journal)
            return PhotoImportCommitResult()
        }
        queue.enqueue(.group(payload()), title: "Add to Sample")
        await sending.arrivals()
        queue.suspend(discardPersisted: true)
        sending.open()
        await queue.waitUntilStopped()
        #expect(store.loadAll().isEmpty)
    }

    // MARK: Regressions

    private func analysis(_ id: String) -> PhotoLocalAnalysis {
        PhotoLocalAnalysis(
            id: id, analyzedAt: Date(timeIntervalSince1970: 0), sha256: "sha-\(id)", capturedAt: nil,
            contentType: "image/jpeg", width: 32, height: 24, classifications: [], recognizedText: [],
            featurePrint: PhotoFeaturePrint(revision: "1", data: Data()),
            provenance: PhotoAnalysisProvenance(source: .files, filename: "\(id).jpg"))
    }

    /// `count` photos that all create one Garden entry from a synthetic bed.
    private func createPayload(id: String, count: Int, draftID: String = "bed-day")
        -> PhotoImportCommitPayload
    {
        PhotoImportCommitPayload(
            id: id, deviceID: nil,
            items: (0..<count).map { index in
                PhotoImportCommitItem(
                    clientID: "\(id)-\(index)",
                    staged: PhotoStagedImage(imageID: ImageCode("IMG-\(id)-\(index)"), reusedExisting: false),
                    routeID: "location-new-garden-entry", sourceEntity: .location, sourceID: "LOC-0001",
                    destination: .create(draftID: draftID), reuseExisting: false, replaceConfirmed: false,
                    analysis: analysis("\(id)-\(index)"))
            },
            drafts: [
                PhotoImportCommitDraft(
                    draftID: draftID, routeID: "location-new-garden-entry", capturedAt: nil,
                    body: ["observedOn": .string("2026-06-10")])
            ])
    }

    @Test(arguments: [true, false])
    func adoptedAmbiguousCreateBlocksRetryOfTheSameDraft(ambiguousIsOlder: Bool) async throws {
        let credentialStore = temporaryStore()
        let accountStore = temporaryStore()
        defer {
            try? FileManager.default.removeItem(at: credentialStore.directory)
            try? FileManager.default.removeItem(at: accountStore.directory)
        }
        let retry = createPayload(id: "retry", count: 1)
        let uncertain = createPayload(id: "uncertain", count: 1)
        let earlier = Date(timeIntervalSince1970: 10)
        let later = Date(timeIntervalSince1970: 20)
        try credentialStore.save(
            .init(
                id: retry.id, title: "Retry", createdAt: ambiguousIsOlder ? later : earlier,
                work: .group(retry), sources: [:]))
        var other = PendingPhotoCommitRecord(
            id: uncertain.id, title: "Uncertain", createdAt: ambiguousIsOlder ? earlier : later,
            work: .group(uncertain), sources: [:])
        other.journal.ambiguousClientIDs = uncertain.items.map(\.clientID)
        try accountStore.save(other)
        let queue = PendingPhotoCommitQueue(store: credentialStore, sleep: { _ in }) { _, _, _ in
            Issue.record("Retry sent a create before reconciling the adopted job")
            throw CancellationError()
        }
        queue.recover()
        #expect(try await queue.move(to: accountStore))
        queue.retry(jobID: retry.id)
        await queue.waitUntilIdle()
        #expect(queue.job(retry.id)?.phase == .waiting(onJobID: uncertain.id))
    }

    /// Check status on a 101-photo group confirms only the ambiguous first chunk: the job keeps
    /// its journal and offers Continue for the one photo never sent, instead of being dropped.
    @Test func aPartialReconcileKeepsTheUnsentRemainderResumable() async throws {
        let store = temporaryStore()
        defer { try? FileManager.default.removeItem(at: store.directory) }
        let payload = createPayload(id: "big", count: 101)
        let first100 = payload.items.prefix(100).map(\.clientID)
        let seen = Mutex<[(PendingPhotoCommitQueue.Mode, PhotoImportCommitTransaction.Journal)]>([])
        let queue = PendingPhotoCommitQueue(store: store, sleep: { _ in }) { journal, mode, onJournal in
            seen.withLock { $0.append((mode, journal)) }
            switch mode {
            case .commit where journal.committedClientIDs.isEmpty:
                var sent = journal
                sent.ambiguousClientIDs = first100
                try onJournal(sent)
                throw PhotoImportCommitFailure.commitOutcomeUncertain([])
            case .reconcile:
                return PhotoImportCommitResult(
                    committedClientIDs: first100, createdDestinations: ["bed-day": "GDE-NEW1"])
            case .commit:
                return PhotoImportCommitResult(
                    committedClientIDs: payload.items.map(\.clientID),
                    createdDestinations: ["bed-day": "GDE-NEW1"])
            }
        }
        var partial: PhotoImportCommitResult?
        queue.onPartiallyCommitted = { _, result in partial = result }
        var committed: [String] = []
        queue.onCommitted = { job, _ in committed.append(job.id) }

        let id = queue.enqueue(.group(payload), title: "Add to bed")
        await queue.waitUntilIdle()
        guard case .needsReconciliation = queue.job(id)?.phase else {
            Issue.record("expected needsReconciliation, got \(String(describing: queue.job(id)?.phase))")
            return
        }

        queue.reconcile(jobID: id)
        await queue.waitUntilIdle()
        #expect(queue.job(id)?.phase == .partiallyCommitted(committed: 100, total: 101))
        #expect(partial?.committedClientIDs.count == 100)
        #expect(committed.isEmpty)
        let stored = try #require(store.loadAll().first)
        #expect(stored.journal.committedClientIDs.count == 100)
        #expect(stored.journal.createdDestinations == ["bed-day": "GDE-NEW1"])
        #expect(stored.journal.ambiguousClientIDs == nil)

        // Relaunch keeps it resumable, and Continue resumes from the confirmed journal.
        let relaunched = PendingPhotoCommitQueue(store: store, sleep: { _ in }) { journal, mode, _ in
            seen.withLock { $0.append((mode, journal)) }
            return PhotoImportCommitResult(
                committedClientIDs: payload.items.map(\.clientID),
                createdDestinations: journal.createdDestinations)
        }
        relaunched.recover()
        #expect(relaunched.job(id)?.phase == .partiallyCommitted(committed: 100, total: 101))
        relaunched.retry(jobID: id)
        await relaunched.waitUntilIdle()
        let resumed = try #require(seen.withLock { $0.last })
        #expect(resumed.0 == .commit)
        #expect(resumed.1.committedClientIDs.count == 100)
        #expect(
            resumed.1.payload.items.map(\.clientID).filter {
                !resumed.1.committedClientIDs.contains($0)
            } == ["big-100"])
        guard case .committed = relaunched.job(id)?.phase else {
            Issue.record("expected committed")
            return
        }
        #expect(store.loadAll().isEmpty)
    }

    /// A journal that can't be written fails the job closed: nothing is sent.
    @Test func anUnwritableJournalNeverSends() async throws {
        let blocker = FileManager.default.temporaryDirectory.appendingPathComponent(
            "not-a-dir-\(UUID().uuidString)")
        try Data("x".utf8).write(to: blocker)
        defer { try? FileManager.default.removeItem(at: blocker) }
        let store = PendingPhotoCommitStore(directory: blocker.appendingPathComponent("pending"))
        let script = PerformScript()
        let queue = PendingPhotoCommitQueue(store: store, sleep: { _ in }, perform: script.perform)

        #expect(throws: CocoaError.self) {
            try queue.enqueuePersisted(.group(payload()), title: "Add to Sample")
        }
        await queue.waitUntilIdle()

        #expect(script.calls.withLock { $0.isEmpty })
        #expect(queue.jobs.isEmpty)
    }

    /// Two taps that create the same Garden entry (same bed, same day) never create it twice:
    /// the later job waits, then attaches to the record the earlier job created.
    @Test(.timeLimit(.minutes(1)))
    func aSecondJobForTheSameDraftAttachesToTheFirstJobsRecord() async throws {
        let gate = Gate()
        let store = temporaryStore()
        defer {
            gate.open()
            try? FileManager.default.removeItem(at: store.directory)
        }
        let journals = Mutex<[String: PhotoImportCommitTransaction.Journal]>([:])
        let queue = PendingPhotoCommitQueue(store: store, sleep: { _ in }) { journal, _, _ in
            journals.withLock { $0[journal.payload.id] = journal }
            if journal.payload.id == "first" { try await gate.pass() }
            let created = journal.createdDestinations["bed-day"] ?? "GDE-NEW1"
            return PhotoImportCommitResult(
                committedClientIDs: journal.payload.items.map(\.clientID),
                createdDestinations: ["bed-day": created])
        }
        let first = queue.enqueue(.group(createPayload(id: "first", count: 2)), title: "First")
        let second = queue.enqueue(.group(createPayload(id: "second", count: 1)), title: "Second")
        await gate.arrivals()
        // The second job's (instant) window ends while the first is still committing.
        await observe(until: { queue.job(second)?.phase == .waiting(onJobID: first) })
        #expect(queue.job(second)?.phase == .waiting(onJobID: first))
        #expect(journals.withLock { $0["second"] } == nil)

        gate.open()
        await queue.waitUntilIdle()
        let secondJournal = try #require(journals.withLock { $0["second"] })
        #expect(secondJournal.createdDestinations == ["bed-day": "GDE-NEW1"])
        guard case .committed = queue.job(second)?.phase else {
            Issue.record(
                "expected the second job committed, got \(String(describing: queue.job(second)?.phase))")
            return
        }
    }

    /// A later tap on the same bed and day after the first job already landed attaches too.
    @Test func aJobEnqueuedAfterTheFirstLandedStillAttaches() async throws {
        let store = temporaryStore()
        defer { try? FileManager.default.removeItem(at: store.directory) }
        let journals = Mutex<[String: PhotoImportCommitTransaction.Journal]>([:])
        let queue = PendingPhotoCommitQueue(store: store, sleep: { _ in }) { journal, _, _ in
            journals.withLock { $0[journal.payload.id] = journal }
            return PhotoImportCommitResult(
                committedClientIDs: journal.payload.items.map(\.clientID),
                createdDestinations: ["bed-day": journal.createdDestinations["bed-day"] ?? "GDE-NEW1"])
        }
        queue.enqueue(.group(createPayload(id: "first", count: 1)), title: "First")
        await queue.waitUntilIdle()
        queue.enqueue(.group(createPayload(id: "second", count: 1)), title: "Second")
        await queue.waitUntilIdle()
        #expect(journals.withLock { $0["second"]?.createdDestinations } == ["bed-day": "GDE-NEW1"])
    }

    /// Undoing the first job promotes the waiting one: it creates the record itself.
    @Test func undoingTheFirstJobLetsTheSecondCreate() async throws {
        let window = Gate()
        let store = temporaryStore()
        defer {
            window.open()
            try? FileManager.default.removeItem(at: store.directory)
        }
        let journals = Mutex<[String: PhotoImportCommitTransaction.Journal]>([:])
        let queue = PendingPhotoCommitQueue(
            store: store, sleep: { _ in try await window.pass() }
        ) { journal, _, _ in
            journals.withLock { $0[journal.payload.id] = journal }
            return PhotoImportCommitResult(committedClientIDs: journal.payload.items.map(\.clientID))
        }
        let first = queue.enqueue(.group(createPayload(id: "first", count: 1)), title: "First")
        let second = queue.enqueue(.group(createPayload(id: "second", count: 1)), title: "Second")
        await window.arrivals(2)
        #expect(queue.undo(jobID: first))
        window.open()
        await queue.waitUntilIdle()
        let secondJournal = try #require(journals.withLock { $0["second"] })
        #expect(secondJournal.createdDestinations.isEmpty)
        #expect(journals.withLock { $0["first"] } == nil)
        guard case .committed = queue.job(second)?.phase else {
            Issue.record("expected committed")
            return
        }
    }

    @Test(arguments: [false, true])
    func suspensionDuringRestageDoesNotRepopulateTheQueue(throwsOnResume: Bool) async throws {
        let store = temporaryStore()
        let restaging = Gate()
        defer {
            restaging.open()
            try? FileManager.default.removeItem(at: store.directory)
        }
        let file = try PhotoFile.materialize(
            ImageEncoding.encode(TestImages.canvas(width: 32, height: 24, subject: false), as: .jpeg),
            filename: "c1.jpg")
        let queue = PendingPhotoCommitQueue(
            store: store, sleep: { _ in },
            restage: { _ in
                await restaging.hold()
                if throwsOnResume { throw CancellationError() }
                return ["c1": .init(imageID: ImageCode("IMG-FRESH"), reusedExisting: false)]
            },
            perform: { _, _, _ in
                throw PhotoImportCommitFailure.stagedImagesExpired([ImageCode("IMG-1")])
            })
        let id = try queue.enqueuePersisted(.group(payload()), title: "Retry", files: ["c1": file])
        await queue.waitUntilIdle()
        let before = try #require(store.loadAll().first)
        #expect(before.expiredImageIDs == [ImageCode("IMG-1")])
        queue.retry(jobID: id)
        await restaging.arrivals()

        queue.suspend()
        restaging.open()
        await queue.waitUntilStopped()

        #expect(queue.jobs.isEmpty)
        #expect(queue.confirmedClientIDs(of: id).isEmpty)
        #expect(store.loadAll() == [before])
    }

    /// When the server reports the staged upload expired, Retry stages a fresh copy from the
    /// job's own local file and commits against it.
    @Test func retryRestagesExpiredImagesFromTheJobsLocalCopy() async throws {
        let store = temporaryStore()
        defer { try? FileManager.default.removeItem(at: store.directory) }
        let file = try PhotoFile.materialize(
            try ImageEncoding.encode(TestImages.canvas(width: 32, height: 24, subject: false), as: .jpeg),
            filename: "c1.jpg")
        let sourceBytes = try Data(contentsOf: file.url)
        let expectedRestageURL = store.directory.appendingPathComponent("files/job-1/0")
        let restaged = Mutex<[PhotoStagingSession.Item]>([])
        let sent = Mutex<[PhotoImportCommitTransaction.Journal]>([])
        let queue = PendingPhotoCommitQueue(
            store: store, sleep: { _ in },
            restage: { items in
                restaged.withLock { $0 = items }
                let retained = try #require(items.first?.file.url)
                #expect(retained == expectedRestageURL)
                #expect(try Data(contentsOf: retained) == sourceBytes)
                return ["c1": PhotoStagedImage(imageID: ImageCode("IMG-FRESH"), reusedExisting: false)]
            }
        ) { journal, _, _ in
            sent.withLock { $0.append(journal) }
            if journal.payload.items.first?.staged.imageID == ImageCode("IMG-1") {
                throw PhotoImportCommitFailure.stagedImagesExpired([ImageCode("IMG-1")])
            }
            return PhotoImportCommitResult(committedClientIDs: ["c1"])
        }
        let id = queue.enqueue(.group(payload()), title: "Add to Sample", files: ["c1": file])
        await queue.waitUntilIdle()
        guard case .failed = queue.job(id)?.phase else {
            Issue.record("expected failed, got \(String(describing: queue.job(id)?.phase))")
            return
        }
        #expect(store.loadAll().first?.expiredImageIDs == [ImageCode("IMG-1")])

        queue.retry(jobID: id)
        await queue.waitUntilIdle()
        #expect(restaged.withLock { $0.map(\.clientID) } == ["c1"])
        #expect(sent.withLock { $0.last?.payload.items.first?.staged.imageID } == ImageCode("IMG-FRESH"))
        guard case .committed = queue.job(id)?.phase else {
            Issue.record("expected committed, got \(String(describing: queue.job(id)?.phase))")
            return
        }
        #expect(store.loadAll().isEmpty)
    }
}

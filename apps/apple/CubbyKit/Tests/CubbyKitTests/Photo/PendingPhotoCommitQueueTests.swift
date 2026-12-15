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
            onJournal(sent)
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
        let analysis = PhotoLocalAnalysis(
            id: "c1", analyzedAt: Date(timeIntervalSince1970: 0), sha256: "sha-c1", capturedAt: nil,
            contentType: "image/jpeg", width: 32, height: 24, classifications: [], recognizedText: [],
            featurePrint: PhotoFeaturePrint(revision: "1", data: Data()),
            provenance: PhotoAnalysisProvenance(source: .files, filename: "c1.jpg"))
        return PhotoImportCommitPayload(
            id: id, deviceID: nil,
            items: [
                PhotoImportCommitItem(
                    clientID: "c1",
                    staged: PhotoStagedImage(imageID: ImageCode("IMG-1"), reusedExisting: false),
                    routeID: "product-self", sourceEntity: .product, sourceID: "PRD-0001",
                    destination: .existing(candidateID: "PRD-0001"), reuseExisting: false,
                    replaceConfirmed: false,
                    analysis: analysis)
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
        let queue = PendingPhotoCommitQueue(
            store: store, sleep: { _ in try await window.pass() }, perform: script.perform)

        let id = queue.enqueue(.group(payload()), title: "Add to Sample")
        await window.arrivals()
        #expect(queue.activeUndo?.id == id)
        #expect(store.loadAll().map(\.id) == [id])

        #expect(queue.undo(jobID: id))
        window.open()
        await queue.waitUntilIdle()

        #expect(script.calls.withLock { $0.isEmpty })
        #expect(queue.jobs.isEmpty)
        #expect(queue.activeUndo == nil)
        #expect(store.loadAll().isEmpty)
    }

    @Test func afterTheWindowTheCommitRunsOnceInTheBackground() async throws {
        let window = Gate()
        let script = PerformScript()
        let store = temporaryStore()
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
        #expect(queue.job(id)?.phase == .committed(PhotoImportCommitResult(committedClientIDs: ["c1"])))
        #expect(committed == [id])
        #expect(!queue.undo(jobID: id))
        #expect(store.loadAll().isEmpty)
    }

    /// An ambiguous outcome stays on disk as needing reconciliation; relaunch recovers it without
    /// resending, and only `reconcile(jobID:)` settles it.
    @Test func anAmbiguousOutcomeIsRetainedAndOnlyReconciled() async throws {
        let script = PerformScript()
        let store = temporaryStore()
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
        #expect(relaunched.job(id)?.phase == .committed(PhotoImportCommitResult(committedClientIDs: ["c1"])))
        #expect(store.loadAll().isEmpty)
    }

    @Test func aJobNeverSentRecoversAsInterruptedInsteadOfCommitting() async throws {
        let window = Gate()
        let script = PerformScript()
        let store = temporaryStore()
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
}

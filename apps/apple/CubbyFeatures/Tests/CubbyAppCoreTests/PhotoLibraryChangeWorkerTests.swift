import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyPhotoServices

/// Tracks which thread ran `deinit` on a synthetic fetch-result handle, modeling
/// `PHFetchResult` / `-[PHBatchFetchingArray dealloc]` without touching PhotoKit.
nonisolated private final class TrackedFetchResult: @unchecked Sendable {
    let label: String
    private let onDeinit: @Sendable (String, Bool) -> Void

    init(label: String, onDeinit: @escaping @Sendable (String, Bool) -> Void) {
        self.label = label
        self.onDeinit = onDeinit
    }

    deinit {
        onDeinit(label, Thread.isMainThread)
    }
}

nonisolated private enum SyntheticChange: Sendable {
    case noOp
    case incremental(
        nextLabel: String,
        removed: [String] = [],
        inserted: [String] = [],
        changed: [String] = []
    )
    case nonIncremental
}

@MainActor
@Suite("PhotoLibraryChangeWorker", .timeLimit(.minutes(1)))
struct PhotoLibraryChangeWorkerTests {
    @Test func diffsAndReleasesOldFetchResultsOffMainThreadInFIFOOrder() async throws {
        let deallocated = Mutex<[(label: String, onMainThread: Bool)]>([])
        let diffThreads = Mutex<[Bool]>([])
        let initialDeallocated = Gate()
        let firstNextDeallocated = Gate()

        let worker = PhotoLibraryChangeWorker<TrackedFetchResult, SyntheticChange, String>(
            label: "test.photo-changes.fifo"
        ) { _, change in
            diffThreads.withLock { $0.append(Thread.isMainThread) }
            switch change {
            case .noOp:
                return .noChanges
            case .nonIncremental:
                return .requiresFullRefresh
            case .incremental(let nextLabel, let removed, let inserted, let changed):
                let next = TrackedFetchResult(label: nextLabel) { label, isMain in
                    deallocated.withLock { $0.append((label, isMain)) }
                    if label == "snap-1" { firstNextDeallocated.open() }
                }
                return .incremental(
                    next: next,
                    step: .init(
                        removed: removed,
                        inserted: inserted,
                        changed: changed,
                        invalidatedIDs: changed + removed,
                        removedIDs: Set(removed)))
            }
        }

        let generation = UUID()
        worker.prepare(generation: generation)
        // Construct and install inside a nested scope so the main thread drops its local ref
        // before the replacement runs; only the worker holds the strong reference when replaced.
        do {
            let initial = TrackedFetchResult(label: "snap-0") { label, isMain in
                deallocated.withLock { $0.append((label, isMain)) }
                if label == "snap-0" { initialDeallocated.open() }
            }
            worker.install(initial, generation: generation)
        }
        // Flush installation before enqueuing changes so `snap-0` is owned only by the worker.
        _ = await worker.drainPendingChanges(expectedGeneration: generation, maxCount: 200)

        worker.enqueue(.noOp)
        worker.enqueue(.incremental(nextLabel: "snap-1", inserted: ["asset-a"]))
        worker.enqueue(.incremental(nextLabel: "snap-2", removed: ["asset-a"], changed: ["asset-b"]))

        let outcome = await worker.drainPendingChanges(expectedGeneration: generation, maxCount: 200)
        try await initialDeallocated.pass()
        try await firstNextDeallocated.pass()

        guard case .incremental(let steps) = outcome else {
            Issue.record("Expected incremental steps, got \(outcome)")
            return
        }
        try #require(steps.count == 2)
        #expect(steps[0].inserted == ["asset-a"])
        #expect(steps[1].removed == ["asset-a"])
        #expect(steps[1].changed == ["asset-b"])
        #expect(steps[1].invalidatedIDs == ["asset-b", "asset-a"])
        #expect(steps[1].removedIDs == ["asset-a"])

        // Every diff ran off the main thread.
        let sawMainDiff = diffThreads.withLock { $0.contains(true) }
        #expect(!sawMainDiff)
        #expect(diffThreads.withLock { $0.count } == 3)

        // Both superseded snapshots (`snap-0` and `snap-1`) deallocated off the main thread.
        let records = deallocated.withLock { $0 }
        #expect(records.contains { $0.label == "snap-0" && !$0.onMainThread })
        #expect(records.contains { $0.label == "snap-1" && !$0.onMainThread })
    }

    @Test func nonIncrementalChangeReleasesSnapshotOffMainThread() async throws {
        let deallocated = Mutex<[(label: String, onMainThread: Bool)]>([])
        let released = Gate()

        let worker = PhotoLibraryChangeWorker<TrackedFetchResult, SyntheticChange, String>(
            label: "test.photo-changes.refresh"
        ) { _, change in
            switch change {
            case .nonIncremental: .requiresFullRefresh
            case .noOp: .noChanges
            case .incremental: .requiresFullRefresh
            }
        }

        let generation = UUID()
        worker.prepare(generation: generation)
        do {
            let initial = TrackedFetchResult(label: "snap-non-inc") { label, isMain in
                deallocated.withLock { $0.append((label, isMain)) }
                released.open()
            }
            worker.install(initial, generation: generation)
        }
        _ = await worker.drainPendingChanges(expectedGeneration: generation, maxCount: 200)

        worker.enqueue(.nonIncremental)
        let outcome = await worker.drainPendingChanges(expectedGeneration: generation, maxCount: 200)
        try await released.pass()

        guard case .requiresFullRefresh = outcome else {
            Issue.record("Expected full refresh fallback, got \(outcome)")
            return
        }
        let records = deallocated.withLock { $0 }
        try #require(records.count == 1)
        #expect(records[0].label == "snap-non-inc")
        #expect(!records[0].onMainThread)
    }

    @Test func overflowQueueAndWorkerDeinitReleaseSnapshotsOffMainThread() async throws {
        let deallocated = Mutex<[(label: String, onMainThread: Bool)]>([])
        let overflowReleased = Gate()
        let deinitReleased = Gate()

        let worker = PhotoLibraryChangeWorker<TrackedFetchResult, SyntheticChange, String>(
            label: "test.photo-changes.overflow"
        ) { _, _ in .noChanges }

        let gen1 = UUID()
        worker.prepare(generation: gen1)
        do {
            let snap = TrackedFetchResult(label: "snap-overflow") { label, isMain in
                deallocated.withLock { $0.append((label, isMain)) }
                overflowReleased.open()
            }
            worker.install(snap, generation: gen1)
        }
        _ = await worker.drainPendingChanges(expectedGeneration: gen1, maxCount: 2)

        worker.enqueue(.noOp)
        worker.enqueue(.noOp)
        worker.enqueue(.noOp)
        let outcome = await worker.drainPendingChanges(expectedGeneration: gen1, maxCount: 2)
        try await overflowReleased.pass()
        guard case .requiresFullRefresh = outcome else {
            Issue.record("Expected full refresh when queue exceeds maxCount")
            return
        }

        // Verify releasing the worker itself from @MainActor still drops its snapshot off-main.
        do {
            let shortLived = PhotoLibraryChangeWorker<TrackedFetchResult, SyntheticChange, String>(
                label: "test.photo-changes.deinit"
            ) { _, _ in .noChanges }
            let gen2 = UUID()
            shortLived.prepare(generation: gen2)
            do {
                let snap = TrackedFetchResult(label: "snap-deinit") { label, isMain in
                    deallocated.withLock { $0.append((label, isMain)) }
                    deinitReleased.open()
                }
                shortLived.install(snap, generation: gen2)
            }
            _ = await shortLived.drainPendingChanges(expectedGeneration: gen2, maxCount: 10)
        }
        try await deinitReleased.pass()

        let records = deallocated.withLock { $0 }
        #expect(records.contains { $0.label == "snap-overflow" && !$0.onMainThread })
        #expect(records.contains { $0.label == "snap-deinit" && !$0.onMainThread })
    }
}

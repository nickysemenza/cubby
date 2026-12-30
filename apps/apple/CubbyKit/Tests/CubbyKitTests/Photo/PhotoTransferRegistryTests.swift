import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKitPhoto

/// `PhotoImportBackgroundUpload` coalescing: every waiter on one transfer key is resumed, and
/// cancelling one waiter never strands or cancels the others.
@Suite("PhotoTransferRegistry", .timeLimit(.minutes(1)))
struct PhotoTransferRegistryTests {
    private static let key = "/uploads/synthetic-object|/tmp/synthetic-photo.jpg"

    private struct Synthetic: Error, Equatable {}
    private struct MissingJoinsError: Error {
        let expected: Int
        let actual: Int
    }

    /// The registry counts a waiter before join returns. Wait for the test to record each result.
    private final class Claims: Sendable {
        let joins = Mutex<[UUID?]>([])
        private let arrived = Gate()

        var ids: [UUID] { joins.withLock { $0.compactMap { $0 } } }

        func recordJoin(_ transfer: UUID?) {
            joins.withLock { $0.append(transfer) }
            arrived.signal()
        }

        func recordFinished() {
            arrived.signal()
        }

        func waitForJoins(_ count: Int) async throws {
            await arrived.arrivals(count)
            try Task.checkCancellation()
            let actual = joins.withLock { $0.count }
            guard actual >= count else {
                throw MissingJoinsError(expected: count, actual: actual)
            }
        }
    }

    /// One `put`-shaped waiter: joins under a cancellation handler that leaves the registry.
    private static func waiter(
        _ registry: PhotoTransferRegistry, claims: Claims
    ) -> Task<Result<Void, any Error>, Never> {
        Task {
            let id = UUID()
            do {
                try await withTaskCancellationHandler {
                    try await withCheckedThrowingContinuation { continuation in
                        switch registry.join(key: key, waiter: id, continuation: continuation) {
                        case .finished(let result):
                            claims.recordFinished()
                            continuation.resume(with: result)
                        case .joined: claims.recordJoin(nil)
                        case .claimed(let transfer): claims.recordJoin(transfer)
                        }
                    }
                } onCancel: {
                    registry.leave(key: key, waiter: id)
                }
                return .success(())
            } catch {
                return .failure(error)
            }
        }
    }

    @Test func concurrentJoinersShareOneTransferAndCancellingOneLeavesTheOthers() async throws {
        let registry = PhotoTransferRegistry()
        let claims = Claims()
        let first = Self.waiter(registry, claims: claims)
        defer { first.cancel() }
        try await claims.waitForJoins(1)
        let second = Self.waiter(registry, claims: claims)
        defer { second.cancel() }
        let third = Self.waiter(registry, claims: claims)
        defer { third.cancel() }
        try await claims.waitForJoins(3)
        // Only one claim: the joiners never start a second transfer.
        let transfer = try #require(claims.ids.only)
        #expect(registry.attach(taskID: 7, key: Self.key, transfer: transfer) == .resume)

        second.cancel()
        let cancelled = await second.value
        #expect(throws: CancellationError.self) { try cancelled.get() }
        #expect(registry.waiterCount(key: Self.key) == 2)

        // Another task's completion for the same key (a superseded transfer) resolves nobody.
        registry.complete(key: Self.key, taskID: 99, result: .failure(URLError(.cancelled)))
        #expect(registry.waiterCount(key: Self.key) == 2)

        registry.complete(key: Self.key, taskID: 7, result: .success(()))
        await #expect(throws: Never.self) { try (await first.value).get() }
        await #expect(throws: Never.self) { try (await third.value).get() }
        #expect(registry.waiterCount(key: Self.key) == 0)
    }

    @Test func aStartedTransferOutlivesItsWaitersAndParksItsResult() async throws {
        let registry = PhotoTransferRegistry()
        let claims = Claims()
        let only = Self.waiter(registry, claims: claims)
        defer { only.cancel() }
        try await claims.waitForJoins(1)
        let transfer = try #require(claims.ids.only)
        #expect(registry.attach(taskID: 3, key: Self.key, transfer: transfer) == .resume)
        only.cancel()
        _ = await only.value
        registry.complete(key: Self.key, taskID: 3, result: .failure(Synthetic()))
        // A later put for the same key gets the parked result instead of re-uploading.
        let later = Self.waiter(registry, claims: claims)
        await #expect(throws: Synthetic.self) { try (await later.value).get() }
        #expect(claims.ids.count == 1)
    }

    @Test func aTransferAbandonedBeforeItStartsIsNotAttached() async throws {
        let registry = PhotoTransferRegistry()
        let claims = Claims()
        let only = Self.waiter(registry, claims: claims)
        defer { only.cancel() }
        try await claims.waitForJoins(1)
        let transfer = try #require(claims.ids.only)
        only.cancel()
        _ = await only.value
        #expect(registry.attach(taskID: 5, key: Self.key, transfer: transfer) == .abandoned)
    }

    @Test func aFailedSetupFailsEveryWaiter() async throws {
        let registry = PhotoTransferRegistry()
        let claims = Claims()
        let first = Self.waiter(registry, claims: claims)
        defer { first.cancel() }
        try await claims.waitForJoins(1)
        let second = Self.waiter(registry, claims: claims)
        defer { second.cancel() }
        try await claims.waitForJoins(2)
        let transfer = try #require(claims.ids.only)
        registry.failSetup(key: Self.key, transfer: transfer, error: Synthetic())
        await #expect(throws: Synthetic.self) { try (await first.value).get() }
        await #expect(throws: Synthetic.self) { try (await second.value).get() }
    }
}

extension Array {
    fileprivate var only: Element? { count == 1 ? first : nil }
}

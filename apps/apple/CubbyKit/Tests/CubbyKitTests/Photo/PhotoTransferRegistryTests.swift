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

    /// Transfers the waiters claimed, in order.
    private final class Claims: Sendable {
        let ids = Mutex<[UUID]>([])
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
                        case .finished(let result): continuation.resume(with: result)
                        case .joined: break
                        case .claimed(let transfer): claims.ids.withLock { $0.append(transfer) }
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

    private static func waitForWaiters(_ registry: PhotoTransferRegistry, _ count: Int) async {
        while registry.waiterCount(key: key) != count { await Task.yield() }
    }

    @Test func concurrentJoinersShareOneTransferAndCancellingOneLeavesTheOthers() async throws {
        let registry = PhotoTransferRegistry()
        let claims = Claims()
        let first = Self.waiter(registry, claims: claims)
        await Self.waitForWaiters(registry, 1)
        let second = Self.waiter(registry, claims: claims)
        let third = Self.waiter(registry, claims: claims)
        await Self.waitForWaiters(registry, 3)
        // Only one claim: the joiners never start a second transfer.
        let transfer = try #require(claims.ids.withLock { $0 }.only)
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
        await Self.waitForWaiters(registry, 1)
        let transfer = try #require(claims.ids.withLock { $0 }.only)
        #expect(registry.attach(taskID: 3, key: Self.key, transfer: transfer) == .resume)
        only.cancel()
        _ = await only.value
        registry.complete(key: Self.key, taskID: 3, result: .failure(Synthetic()))
        // A later put for the same key gets the parked result instead of re-uploading.
        let later = Self.waiter(registry, claims: claims)
        await #expect(throws: Synthetic.self) { try (await later.value).get() }
        #expect(claims.ids.withLock { $0.count } == 1)
    }

    @Test func aTransferAbandonedBeforeItStartsIsNotAttached() async throws {
        let registry = PhotoTransferRegistry()
        let claims = Claims()
        let only = Self.waiter(registry, claims: claims)
        await Self.waitForWaiters(registry, 1)
        let transfer = try #require(claims.ids.withLock { $0 }.only)
        only.cancel()
        _ = await only.value
        #expect(registry.attach(taskID: 5, key: Self.key, transfer: transfer) == .abandoned)
    }

    @Test func aFailedSetupFailsEveryWaiter() async throws {
        let registry = PhotoTransferRegistry()
        let claims = Claims()
        let first = Self.waiter(registry, claims: claims)
        await Self.waitForWaiters(registry, 1)
        let second = Self.waiter(registry, claims: claims)
        await Self.waitForWaiters(registry, 2)
        let transfer = try #require(claims.ids.withLock { $0 }.only)
        registry.failSetup(key: Self.key, transfer: transfer, error: Synthetic())
        await #expect(throws: Synthetic.self) { try (await first.value).get() }
        await #expect(throws: Synthetic.self) { try (await second.value).get() }
    }
}

extension Array {
    fileprivate var only: Element? { count == 1 ? first : nil }
}

#if os(iOS)
    import Foundation
    import Testing
    import UIKit

    @testable import Cubby

    @MainActor
    @Suite("Background upload event tracker", .timeLimit(.minutes(1)))
    struct BackgroundUploadEventTrackerTests {
        @Test func overlappingRegistrationsInvokeEveryCompletionAndEndSingleBackgroundTask() async {
            var nextTaskID = 100
            var begun: [UIBackgroundTaskIdentifier] = []
            var ended: [UIBackgroundTaskIdentifier] = []
            let tracker = BackgroundUploadEventTracker(
                beginTask: { _ in
                    nextTaskID += 1
                    let id = UIBackgroundTaskIdentifier(rawValue: nextTaskID)
                    begun.append(id)
                    return id
                },
                endTask: { ended.append($0) }
            )

            var completed: [Int] = []
            tracker.register { completed.append(1) }
            tracker.register { completed.append(2) }

            await tracker.settle(onExpire: {}) {}

            #expect(completed == [1, 2])
            #expect(begun.count == 1)
            #expect(ended == begun)
        }

        @Test func overlappingSettlesShareOneBackgroundTaskWithoutLeaking() async {
            var nextTaskID = 200
            var begun: [UIBackgroundTaskIdentifier] = []
            var ended: [UIBackgroundTaskIdentifier] = []
            let tracker = BackgroundUploadEventTracker(
                beginTask: { _ in
                    nextTaskID += 1
                    let id = UIBackgroundTaskIdentifier(rawValue: nextTaskID)
                    begun.append(id)
                    return id
                },
                endTask: { ended.append($0) }
            )

            let firstStarted = Gate()
            let releaseFirst = Gate()
            defer { releaseFirst.open() }

            var completed: [Int] = []
            tracker.register { completed.append(1) }

            let first = Task {
                await tracker.settle(onExpire: {}) {
                    firstStarted.signal()
                    await releaseFirst.hold()
                }
            }
            await firstStarted.arrivals(1)

            // A second delivery arrives and settles while the first settle is still in flight.
            tracker.register { completed.append(2) }
            await tracker.settle(onExpire: {}) {}

            // Neither completion fires nor is the task ended until both settles finish.
            #expect(begun.count == 1)
            #expect(ended.isEmpty)
            #expect(completed.isEmpty)

            releaseFirst.open()
            await first.value

            #expect(completed == [1, 2])
            #expect(ended == begun)
        }

        @Test func deliveryArrivingMidSettleWaitsForItsOwnSettle() async {
            var nextTaskID = 300
            var begun: [UIBackgroundTaskIdentifier] = []
            var ended: [UIBackgroundTaskIdentifier] = []
            let tracker = BackgroundUploadEventTracker(
                beginTask: { _ in
                    nextTaskID += 1
                    let id = UIBackgroundTaskIdentifier(rawValue: nextTaskID)
                    begun.append(id)
                    return id
                },
                endTask: { ended.append($0) }
            )

            var completed: [Int] = []
            tracker.register { completed.append(1) }

            await tracker.settle(onExpire: {}) {
                // Arrives before this settle ends, without its own settle having started yet.
                tracker.register { completed.append(2) }
            }

            #expect(completed == [1])
            #expect(begun.count == 1)
            #expect(ended == begun)

            await tracker.settle(onExpire: {}) {}
            #expect(completed == [1, 2])
            #expect(begun.count == 2)
            #expect(ended == begun)
        }

        @Test func expirationDrainsCompletionsAndEndsBackgroundTaskOnce() async {
            var nextTaskID = 400
            var expirationHandler: (@Sendable () -> Void)?
            var ended: [UIBackgroundTaskIdentifier] = []
            let tracker = BackgroundUploadEventTracker(
                beginTask: { onExpire in
                    nextTaskID += 1
                    expirationHandler = onExpire
                    return UIBackgroundTaskIdentifier(rawValue: nextTaskID)
                },
                endTask: { ended.append($0) }
            )

            @MainActor final class Counter {
                var value = 0
            }
            let started = Gate()
            let expired = Gate()
            let releaseWork = Gate()
            defer { releaseWork.open() }
            var completed = 0
            let expiredCalls = Counter()
            tracker.register { completed += 1 }

            let task = Task {
                await tracker.settle(
                    onExpire: {
                        expiredCalls.value += 1
                        expired.signal()
                    },
                    work: {
                        started.signal()
                        await releaseWork.hold()
                    })
            }
            await started.arrivals(1)
            expirationHandler?()
            await expired.arrivals(1)
            releaseWork.open()
            await task.value

            #expect(expiredCalls.value == 1)
            #expect(completed == 1)
            #expect(ended == [UIBackgroundTaskIdentifier(rawValue: 401)])
        }
    }
#endif

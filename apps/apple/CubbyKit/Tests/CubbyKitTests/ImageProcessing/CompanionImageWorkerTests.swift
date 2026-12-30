import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto

private typealias RenewalStub = StubURLProtocol<CompanionImageWorkerTests>

@Suite("CompanionImageWorker", .timeLimit(.minutes(1)))
struct CompanionImageWorkerTests {
    /// Field finding: a device that could never subscribe showed only "Disconnected —
    /// reconnecting", and an expected reconnect failure never reached diagnostics, so the reason
    /// was invisible on the device and in Sentry. A failed attempt now reports which step failed,
    /// the attempt number and the next try, and the first failure of a streak is reported.
    @Test func aFailedSubscriptionReportsItsStepAttemptAndNextTry() async throws {
        let activity = ActivityRecorder()
        let reported = Gate()
        let failed = Gate()
        let failures = Mutex<[String]>([])
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true,
            outbox: try outbox(), transport: QueuedCompanionTransport(commands: []),
            failureObserver: { error in
                failures.withLock { $0.append((error as? LocalizedError)?.errorDescription ?? "") }
                reported.signal()
            },
            activityObserver: {
                activity.record($0)
                if $0.connectionAttempt > 0 { failed.signal() }
            },
            execute: { try Self.failedResult($0) })
        await worker.start()
        await reported.arrivals()
        await failed.arrivals()
        let latest = try #require(activity.activity)
        #expect(latest.phase == .connecting)
        #expect(latest.connectionAttempt == 1)
        #expect(latest.nextConnectAt != nil)
        #expect(latest.lastError?.contains(" failed (") == true)
        #expect(failures.withLock { $0.first?.contains(" failed (") } == true)
        await worker.stop()
    }

    /// CUBBY-APPLE-7G/7K: the streak never reset after a greeting, so each routine drop of a
    /// healthy subscription was reported as attempt 1 and later drops backed off ever longer.
    @Test func aStableSubscriptionsDropStartsAFreshStreakAsABreadcrumb() {
        let start = ContinuousClock.now
        let drop = POSIXError(.ENOTCONN)
        var streak = CompanionReconnectStreak()
        // Failures before any greeting: the first of the streak reports, a greeting timeout after
        // it is rate-limited like any expected failure.
        #expect(streak.record(URLError(.timedOut), greetedAt: nil, now: start) == .capture)
        #expect(streak.record(CompanionOpenTimeout(limit: .seconds(15)), greetedAt: nil, now: start) == .none)
        #expect(streak.attempt == 2)
        // Greeted, served for an hour, then dropped: a breadcrumb, and the backoff starts over.
        #expect(streak.record(drop, greetedAt: start, now: start + .seconds(3600)) == .breadcrumb)
        #expect(streak.attempt == 1)
        #expect(AuthenticatedSocketSupport.reconnectDelay(attempt: streak.attempt) == .seconds(1))
        // Greeted, then dropped within the stable window: the streak continues and backs off.
        #expect(streak.record(drop, greetedAt: start, now: start + .seconds(5)) == .none)
        #expect(streak.attempt == 2)
        // A defect after a stable subscription is still an error.
        #expect(
            streak.record(URLError(.badServerResponse), greetedAt: start, now: start + .seconds(3600))
                == .capture)
    }

    /// Field finding: the opening protocol ping's pong never arrived from the hibernating
    /// doorbell, leaving the connection in its opening state forever.
    /// The first frame (the server's greeting, a ring or `ready`) now confirms the open, within a
    /// deadline that closes a socket which never greets.
    @Test func aSubscriptionThatNeverGreetsFailsAtTheDeadlineAndClosesTheSocket() async throws {
        // Like URLSession's receive, the pending frame ignores task cancellation: only closing the
        // socket ends it, so the wait returns only if the deadline closes the socket.
        let socket = Gate()
        let closed = Mutex(false)
        await #expect(throws: CompanionOpenTimeout.self) {
            try await awaitFirstFrame(
                within: .milliseconds(50),
                receive: { await socket.hold() },
                cancel: {
                    closed.withLock { $0 = true }
                    socket.open()
                })
        }
        #expect(closed.withLock { $0 })
    }

    @Test func aGreetingConfirmsTheSubscription() async throws {
        let greeting = try await awaitFirstFrame(
            within: .seconds(5),
            receive: {
                CompanionDoorbellFrame(.string(#"{"type":"ready","topic":"imageProcessing.work"}"#))
            },
            cancel: {})
        #expect(greeting == .ready)
        #expect(CompanionDoorbellFrame(.string(#"{"type":"ring","topic":"imageProcessing.work"}"#)) == .ring)
        // An unrecognized frame costs a pull, never work.
        #expect(CompanionDoorbellFrame(.data(Data("not json".utf8))) == .ring)
    }

    /// An idle reconnect greeted `ready` sends no pull once this worker pulled with its current
    /// hello. A ring, or a sync older than the server's Device sync interval, pulls again.
    @Test func aReadyGreetingPullsOnlyWithoutARecentSync() async throws {
        let clock = Mutex(ContinuousClock.now)
        let transport = QueuedCompanionTransport(commands: [])
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true,
            outbox: try outbox(), transport: transport, execute: { try Self.failedResult($0) },
            now: { clock.withLock { $0 } })
        await worker.start()
        await worker.greeted(by: .ready)
        await worker.drainIdle()
        #expect(await transport.pulls == 1)
        await worker.greeted(by: .ready)
        await worker.drainIdle()
        #expect(await transport.pulls == 1)
        await worker.greeted(by: .ring)
        await worker.drainIdle()
        #expect(await transport.pulls == 2)
        clock.withLock {
            $0 = $0.advanced(by: .milliseconds(SharedConstants.companionDeviceSyncMilliseconds))
        }
        await worker.greeted(by: .ready)
        await worker.drainIdle()
        #expect(await transport.pulls == 3)
        await worker.stop()
    }

    @Test func helloUsesTheSuppliedCreationHint() {
        let hello = ImageProcessingHello.companion(
            deviceID: UUID(), deviceName: "Kitchen phone", foreground: true,
            imageDescriptionAvailable: false, automaticWork: true)
        #expect(hello.deviceName == "Kitchen phone")
    }

    /// The CLI has no bundle version; its Device row must still name the build that registered it.
    @Test func helloReportsTheRunningExecutablesVersion() {
        let hello = ImageProcessingHello.companion(
            deviceID: UUID(), deviceName: "Synthetic Mac", foreground: true,
            imageDescriptionAvailable: false, automaticWork: true)
        #expect(hello.appVersion != "unknown")
        #expect(ClientIdentity.version(from: nil) == SharedConstants.appleMarketingVersion)
        #expect(ClientIdentity.version(from: ["CFBundleShortVersionString": "9.8.7"]) == "9.8.7")
    }

    /// A ring (or a new subscription) drains: pull until nothing is claimable, execute, record,
    /// then deliver through `imageProcessing.complete` and clear the outbox.
    @Test func aDrainPullsUntilEmptyAndDeliversEveryResult() async throws {
        let store = try outbox()
        let transport = QueuedCompanionTransport(commands: [
            try describeCommand(), try describeCommand(attempt: "00000000-0000-4000-8000-000000000003"),
        ])
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true,
            outbox: store, transport: transport, execute: { try Self.failedResult($0) })
        await worker.start()
        await worker.requestDrain()
        await transport.completions.arrivals(2)
        await worker.commandsIdle()
        #expect(await transport.pulls >= 2)
        #expect(try await store.pending().isEmpty)
        await worker.stop()
    }

    @Test func acknowledgedResultDoesNotReportLostLeaseWhileAnotherIsPending() async throws {
        let store = try outbox()
        for command in [
            try describeCommand(),
            try describeCommand(
                job: "00000000-0000-4000-8000-000000000003",
                attempt: "00000000-0000-4000-8000-000000000004"),
        ] {
            let result = try Self.failedResult(command)
            try await store.record(result, for: result.jobId)
        }
        let completion = Gate()
        let heartbeat = Gate()
        let warning = Gate()
        let failures = Mutex<[String]>([])
        let transport = QueuedCompanionTransport(
            commands: [], completionGate: completion, refuseDeliveredRenewals: true,
            renewal: .refused(reason: "lease_lost"))
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Synthetic Mac", foreground: true,
            maximumConcurrentCommands: 1, outbox: store, transport: transport,
            failureObserver: { error in
                guard error is CompanionLeaseRefused else { return }
                failures.withLock { $0.append(String(describing: error)) }
                warning.signal()
            },
            execute: { try Self.failedResult($0) },
            heartbeatPause: { try await heartbeat.pass() })
        await worker.start()
        await worker.requestDrain()
        await completion.arrivals()
        completion.release()
        await completion.arrivals(2)
        #expect(await transport.delivered.count == 1)
        #expect(try await store.pending().count == 1)
        await heartbeat.arrivals(2)
        let acknowledgedHeartbeat = try #require(
            await worker.deliveryHeartbeat(for: "00000000-0000-4000-8000-000000000001"))
        let pendingHeartbeat = try #require(
            await worker.deliveryHeartbeat(for: "00000000-0000-4000-8000-000000000003"))
        heartbeat.release(2)
        await warning.arrivals()
        await acknowledgedHeartbeat.value
        await pendingHeartbeat.value
        let recordedFailures = failures.withLock { $0 }
        try #require(recordedFailures.count == 1)
        #expect(recordedFailures[0].contains("00000000-0000-4000-8000-000000000003"))
        #expect(await transport.delivered.count == 1)
        completion.open()
        await worker.commandsIdle()
        #expect(try await store.pending().isEmpty)
        await worker.stop()
    }

    /// A renewal already sent can answer after the result was acknowledged. Its refusal is stale.
    @Test func acknowledgedResultIgnoresAnInFlightRenewalRefusal() async throws {
        let store = try outbox()
        let result = try Self.failedResult(try describeCommand())
        try await store.record(result, for: result.jobId)
        let completion = Gate()
        let heartbeat = Gate()
        let renewal = Gate()
        let failures = Mutex<[String]>([])
        let transport = QueuedCompanionTransport(
            commands: [], completionGate: completion, renewalGate: renewal,
            renewal: .refused(reason: "lease_lost"))
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Synthetic Mac", foreground: true,
            outbox: store, transport: transport,
            failureObserver: { error in
                if let refusal = error as? CompanionLeaseRefused {
                    failures.withLock { $0.append(refusal.jobID) }
                }
            },
            execute: { try Self.failedResult($0) },
            heartbeatPause: { try await heartbeat.pass() })
        await worker.start()
        await worker.requestDrain()
        await completion.arrivals()
        await heartbeat.arrivals()
        heartbeat.release()
        await renewal.arrivals()
        let heartbeatTask = try #require(await worker.deliveryHeartbeat(for: result.jobId))
        completion.open()
        await worker.commandsIdle()
        #expect(try await store.pending().isEmpty)
        renewal.open()
        await heartbeatTask.value
        await worker.stopAndReleaseClaims()
        #expect(failures.withLock { $0.isEmpty })
    }

    /// A slow completion response cannot occupy a compute slot or hold a pull behind replay.
    @Test func slowDeliveryDoesNotHoldComputeSlots() async throws {
        let store = try outbox()
        let completion = Gate()
        let heartbeat = Gate()
        let execution = Gate(open: true)
        let transport = QueuedCompanionTransport(
            commands: [
                try describeCommand(),
                try describeCommand(
                    job: "00000000-0000-4000-8000-000000000003",
                    attempt: "00000000-0000-4000-8000-000000000004"),
            ], completionGate: completion)
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Synthetic Mac", foreground: true,
            maximumConcurrentCommands: 1, outbox: store, transport: transport,
            execute: { command in
                execution.signal()
                return try Self.failedResult(command)
            }, heartbeatPause: { try await heartbeat.pass() })
        await worker.start()
        await worker.requestDrain()
        await completion.arrivals()
        await execution.arrivals(2)
        await worker.drainIdle()
        // The second execution ran while the first result's HTTP response was still held.
        #expect(await transport.delivered.isEmpty)
        #expect(execution.arrived == 2)
        await heartbeat.arrivals(2)
        heartbeat.release(2)
        await transport.renewals.arrivals(2)
        #expect(await transport.released.isEmpty)
        completion.open()
        await worker.commandsIdle()
        #expect(await transport.delivered.count == 2)
        #expect(try await store.pending().isEmpty)
        await worker.stop()
    }

    /// A single round trip fills the configured pool, even while all executions are blocked.
    @Test func aBatchRequestsFreeSlotsAndStartsEveryReturnedCommand() async throws {
        let activity = ActivityRecorder()
        let execution = Gate()
        let transport = QueuedCompanionTransport(commands: [
            try describeCommand(),
            try describeCommand(attempt: "00000000-0000-4000-8000-000000000003"),
            try describeCommand(attempt: "00000000-0000-4000-8000-000000000004"),
        ])
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Synthetic phone", foreground: true,
            maximumConcurrentCommands: 3, outbox: try outbox(), transport: transport,
            activityObserver: { activity.record($0) },
            execute: { command in
                try await execution.pass()
                return try Self.failedResult(command)
            })
        await worker.start()
        await worker.requestDrain()
        await execution.arrivals(3)
        await worker.drainIdle()
        #expect(await transport.requestedSlots == [3])
        #expect(activity.activity?.queueProgress?.completedCount == 0)
        #expect(activity.activity?.processingCount == 3)
        let firstSession = try #require(activity.activity?.queueProgress?.id)
        #expect(try await worker.drainState().outstandingCommands == 3)
        await worker.stopAndReleaseClaims()
        #expect(await transport.released.count == 3)
        #expect(activity.activity?.queueProgress == nil)
        await worker.commandsIdle()
        await worker.drainIdle()
        // Restart the same worker with another command; the old completion count cannot leak.
        await worker.start()
        await worker.startCommand(try describeCommand())
        await execution.arrivals(4)
        #expect(activity.activity?.queueProgress?.id != firstSession)
        #expect(activity.activity?.queueProgress?.completedCount == 0)
        await worker.stopAndReleaseClaims()
        await worker.commandsIdle()
        await worker.stop()
    }

    /// One slot pool: with every slot busy the worker does not pull, and widening the pool (the
    /// Settings stepper) pulls into the new slot at once, without a restart.
    @Test func pullsOnlyIntoAFreeSlotAndAWiderPoolPullsAtOnce() async throws {
        let execution = Gate()
        let transport = QueuedCompanionTransport(commands: [
            try describeCommand(), try describeCommand(attempt: "00000000-0000-4000-8000-000000000003"),
        ])
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true,
            maximumConcurrentCommands: 1, outbox: try outbox(), transport: transport,
            execute: { command in
                try? await execution.pass()
                return try Self.failedResult(command)
            })
        await worker.start()
        await worker.requestDrain()
        await execution.arrivals(1)
        await worker.drainIdle()
        #expect(await transport.pulls == 1)

        await worker.setMaximumConcurrentCommands(2)
        await execution.arrivals(2)
        execution.open()
        await worker.commandsIdle()
        await worker.stop()
    }

    /// Regression: a phone claimed a lift for every slot but ran one at a time, so the rest waited
    /// out their upload URLs and kept other devices from the work.
    @Test func claimsNoMoreLiftsThanItCanRun() async throws {
        let lift = Gate()
        let description = Gate()
        let first = try ImageProcessingCommand.syntheticLift(1)
        let transport = QueuedCompanionTransport(commands: [
            first, try .syntheticLift(2), try describeCommand(),
        ])
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Synthetic phone", foreground: true,
            maximumConcurrentCommands: 3, outbox: try outbox(), transport: transport,
            maximumConcurrentLifts: 1,
            execute: { command in
                try await (command.isSubjectLift ? lift : description).pass()
                return try Self.failedResult(command)
            })
        await worker.start()
        await worker.requestDrain()
        await lift.arrivals(1)
        await description.arrivals(1)
        await worker.drainIdle()
        // The free slot still asks for other work.
        #expect(await transport.requestedSlots == [3, 1])
        #expect(await transport.requestedLifts == [1, 0])
        #expect(lift.arrived == 1)

        lift.open()
        await lift.arrivals(2)
        let liftsAfterRecovery = await transport.requestedLifts.dropFirst(2)
        #expect(liftsAfterRecovery.contains(1))
        description.open()
        await worker.commandsIdle()
        await worker.stop()
    }

    /// Regression: a pull in flight when the subscription ended (iOS backgrounding, or here
    /// participation turning off) still started its job outside the window that asked for it.
    @Test func aBatchPulledAfterTheSubscriptionEndsIsReleased() async throws {
        let pullGate = Gate()
        let transport = QueuedCompanionTransport(
            commands: [
                try describeCommand(), try describeCommand(attempt: "00000000-0000-4000-8000-000000000003"),
            ], pullGate: pullGate)
        let executions = ExecutionCounter()
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true,
            maximumConcurrentCommands: 2, outbox: try outbox(), transport: transport,
            execute: { try await executions.run($0) })
        await worker.start()
        await worker.requestDrain()
        await pullGate.arrivals()
        await worker.setParticipating(false)
        pullGate.open()
        await transport.releases.arrivals(2)
        await worker.releasesIdle()
        #expect(await transport.released.count == 2)
        await worker.commandsIdle()
        #expect(await executions.count == 0)
        await worker.stop()
    }

    /// Regression: quitting during a pull awaited only releases already registered, so it
    /// finished before the pull's answer registered its claim's release and the claim stayed
    /// held until its lease expired.
    @Test func quittingDuringAPullReleasesItsClaimBeforeReturning() async throws {
        let pullGate = Gate()
        let stopped = Gate()
        let transport = QueuedCompanionTransport(commands: [try describeCommand()], pullGate: pullGate)
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true,
            outbox: try outbox(), transport: transport,
            activityObserver: { if $0.phase == .stopped { stopped.signal() } },
            execute: { try Self.failedResult($0) })
        await worker.start()
        await worker.requestDrain()
        await pullGate.arrivals()
        let drainSettleGate = Gate()
        let quitting = Task {
            await worker.stopAndReleaseClaims(drainSettle: { try? await drainSettleGate.pass() })
        }
        await stopped.arrivals()
        pullGate.open()
        await quitting.value
        #expect(await transport.released.map(\.jobID) == ["00000000-0000-4000-8000-000000000001"])
    }

    /// Regression: a drain whose delivery failed went idle, and with no more work no ring arrived,
    /// so the recorded result stayed pending and `companion --once` never settled.
    @Test func aFailedDeliveryIsRetriedWithoutAnotherRing() async throws {
        let transport = QueuedCompanionTransport(commands: [try describeCommand()], failingCompletions: 1)
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true,
            outbox: try outbox(), transport: transport, execute: { try Self.failedResult($0) })
        await worker.start()
        await worker.requestDrain()
        // Reaching the second `complete` is the assertion; the acknowledgement follows it.
        await transport.completions.arrivals()
        await worker.stop()
    }

    /// Refuses connections, so the subscription loop stays alive retrying while a test drives
    /// drains directly.
    private static let unreachable = URL(string: "http://127.0.0.1:9")!

    private func outbox() throws -> CompanionResultOutbox<ImageProcessingResult> {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(
            UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return CompanionResultOutbox<ImageProcessingResult>(
            fileURL: directory.appendingPathComponent("outbox.json"))
    }

    private func credentials(bearer: String?) throws -> CredentialProvider {
        let store = InMemorySessionTokenStore()
        if let bearer { try store.save(.bearer(bearer), for: "localhost:3000") }
        return CredentialProvider(host: "localhost:3000", store: store)
    }

    // MARK: - Participation off never opens a socket

    /// `platformAllowsConnection` folds `isParticipating` in, so `reconcileConnection()` returns
    /// before starting the connection loop, the only path to `runOneConnection` and a socket.
    @Test func participationOffNeverAttemptsAConnection() async throws {
        let worker = CompanionImageWorker(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: try credentials(bearer: "tok"),
            deviceID: UUID(),
            deviceName: "Test phone",
            foreground: true,
            isParticipating: false,
            outbox: try outbox())
        await worker.start()
        #expect(await !worker.isConnecting)
        await worker.stop()
    }

    /// No credential is saved, so `runOneConnection` throws `URLError.userAuthenticationRequired`
    /// before any network I/O — deterministic, and not on `AuthenticatedSocketSupport`'s expected
    /// reconnect-failure allowlist, so it reaches `failureObserver`.
    @Test func participatingWorkerAttemptsAConnectionAndSurfacesTheFailure() async throws {
        let failures = Gate()
        let worker = CompanionImageWorker(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: try credentials(bearer: nil),
            deviceID: UUID(),
            deviceName: "Test phone",
            foreground: true,
            isParticipating: true,
            outbox: try outbox(),
            failureObserver: { _ in failures.signal() })
        await worker.start()
        #expect(await worker.isConnecting)
        await failures.arrivals(1)
        await worker.stop()
    }

    // MARK: - Drain state

    /// Regression: the worker reports idle before it records the result, so `cubby companion`
    /// stopped on a stale "nothing pending" while a finished result was still unrecorded. Every
    /// drain-state read must count a finished command as outstanding, pending, or both until the server
    /// acknowledges it.
    @Test func drainStateCountsACommandUntilItsResultIsDurablyRecorded() async throws {
        let execution = Gate()
        let recording = Gate()
        let store = try outbox()
        let transport = QueuedCompanionTransport(
            commands: [], undeliverableJobs: ["00000000-0000-4000-8000-000000000001"])
        let worker = CompanionImageWorker(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true, isParticipating: false,
            outbox: store, transport: transport,
            execute: { command in
                try? await execution.pass()
                return try Self.failedResult(command)
            },
            recordResult: { result, key in
                await recording.hold()
                try await store.record(result, for: key)
            })
        await worker.start()
        await worker.startCommand(try describeCommand())
        await execution.arrivals(1)
        #expect(
            try await worker.drainState()
                == .init(connected: false, outstandingCommands: 1, pendingResults: 0))

        // Executed but not yet persisted: still counted, or shutdown would see nothing to wait for.
        execution.release()
        await recording.arrivals(1)
        #expect(
            try await worker.drainState()
                == .init(connected: false, outstandingCommands: 1, pendingResults: 0))

        // A concurrent replay must not prune the heartbeat transferred to the unfinished write.
        let replay = try Self.failedResult(
            try describeCommand(
                job: "00000000-0000-4000-8000-000000000003",
                attempt: "00000000-0000-4000-8000-000000000004"))
        try await store.record(replay, for: "synthetic-replay")
        await worker.setParticipating(true)
        await worker.requestDrain()
        await transport.completions.arrivals()
        #expect(
            await worker.deliveryHeartbeat(
                for: "00000000-0000-4000-8000-000000000001:00000000-0000-4000-8000-000000000002") != nil)
        recording.open()
        await worker.commandsIdle()
        #expect(
            try await worker.drainState()
                == .init(connected: false, outstandingCommands: 0, pendingResults: 1))
        await worker.stop()
    }

    /// Regression: `drainState()` read the command count before awaiting the outbox, so a command
    /// accepted during that await ran uncounted and shutdown cancelled it. A settled answer must
    /// also close acceptance, so nothing can start between "settled" and the caller's `stop()`.
    @Test func aSettledAnswerMeansNoCommandRunsUntilAcceptanceResumes() async throws {
        // Deterministic settled baseline: once pauseAcceptingIfSettled succeeds, a new command
        // must be rejected and never run.
        let deterministicExecutions = ExecutionCounter()
        let deterministicWorker = CompanionImageWorker(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true, isParticipating: false,
            outbox: try outbox(), transport: QueuedCompanionTransport(commands: [], delivers: false),
            execute: { try await deterministicExecutions.run($0) })
        #expect(try await deterministicWorker.pauseAcceptingIfSettled() == true)
        #expect(await deterministicWorker.startCommand(try describeCommand()) == .notStarted)
        await deterministicWorker.commandsIdle()
        #expect(await deterministicExecutions.count == 0)
        #expect(try await deterministicWorker.drainState().outstandingCommands == 0)

        for _ in 0..<100 {
            let executions = ExecutionCounter()
            let worker = CompanionImageWorker(
                baseURL: URL(string: "http://localhost:3000")!,
                credentials: try credentials(bearer: "tok"),
                deviceID: UUID(), deviceName: "Test phone", foreground: true, isParticipating: false,
                outbox: try outbox(), transport: QueuedCompanionTransport(commands: [], delivers: false),
                execute: { try await executions.run($0) })
            let command = try describeCommand()
            async let settled = worker.pauseAcceptingIfSettled()
            async let started = worker.startCommand(command)
            let wasSettled = try await settled
            _ = await started
            await worker.commandsIdle()
            if wasSettled {
                #expect(await executions.count == 0)
                #expect(try await worker.drainState().outstandingCommands == 0)
            }
        }
    }

    @Test func anUnsettledAnswerKeepsAcceptingAndRunsDeferredCommands() async throws {
        let gate = Gate()
        let worker = CompanionImageWorker(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true, isParticipating: false,
            outbox: try outbox(), transport: QueuedCompanionTransport(commands: [], delivers: false),
            execute: { command in
                try? await gate.pass()
                return try Self.failedResult(command)
            })
        await worker.startCommand(try describeCommand())
        await gate.arrivals(1)
        #expect(try await worker.pauseAcceptingIfSettled() == false)
        gate.release()
        await worker.commandsIdle()
        // A pending (unacknowledged) result still means not settled.
        #expect(try await worker.pauseAcceptingIfSettled() == false)
    }

    @Test func stoppingAcceptanceDefersNewCommandsForGood() async throws {
        let executions = ExecutionCounter()
        let worker = CompanionImageWorker(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true, isParticipating: false,
            outbox: try outbox(), transport: QueuedCompanionTransport(commands: [], delivers: false),
            execute: { try await executions.run($0) })
        await worker.stopAccepting()
        await worker.startCommand(try describeCommand())
        #expect(try await worker.pauseAcceptingIfSettled())
        await worker.commandsIdle()
        #expect(await executions.count == 0)
    }

    // MARK: - Leases, release, outbox, and the version gate

    /// Regression: `stop()` cancelled a running command and dropped it, so its lease stayed held
    /// until expiry and every stop cost the job an attempt.
    @Test func stoppingReleasesARunningCommandWithoutDeliveringIt() async throws {
        let execution = Gate()
        let store = try outbox()
        let transport = QueuedCompanionTransport(commands: [try describeCommand()])
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true,
            outbox: store, transport: transport,
            execute: { command in
                try await execution.pass()
                return try Self.failedResult(command)
            })
        await worker.start()
        await worker.requestDrain()
        await execution.arrivals()
        await worker.stop()
        await transport.releases.arrivals()
        await worker.commandsIdle()
        await worker.releasesIdle()
        #expect(await transport.released.map(\.attemptID) == ["00000000-0000-4000-8000-000000000002"])
        #expect(await transport.delivered.isEmpty)
        #expect(try await store.pending().isEmpty)
    }

    /// Regression: one result whose delivery kept failing threw out of every drain before its
    /// pull, so the device stopped taking work. It is set aside (kept on disk) and pulling goes on.
    @Test func anUndeliverableResultIsSetAsideAndPullingContinues() async throws {
        let store = try outbox()
        let stuckJob = "00000000-0000-4000-8000-0000000000aa"
        let stuck = try Self.failedResult(try describeCommand(job: stuckJob))
        try await store.record(stuck, for: "\(stuckJob):stuck")
        let activity = ActivityRecorder()
        let transport = QueuedCompanionTransport(
            commands: [try describeCommand()], undeliverableJobs: [stuckJob])
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true,
            outbox: store, transport: transport,
            activityObserver: { activity.record($0) },
            execute: { try Self.failedResult($0) })
        await worker.start()
        await worker.requestDrain()
        await transport.completions.arrivals()
        await worker.commandsIdle()
        #expect(await transport.delivered == ["00000000-0000-4000-8000-000000000001"])
        #expect(try await store.pending().map(\.key) == ["\(stuckJob):stuck"])
        #expect(activity.activity?.undeliveredResults == 1)
        #expect(activity.activity?.deliveryError != nil)
        await worker.stop()
    }

    /// Regression: the worker's own client had no request observer and treated a 426 like any
    /// other failure, retrying pulls the server would always refuse and never telling anyone.
    @Test func clientUpdateRequiredStopsPullingAndReportsIt() async throws {
        let activity = ActivityRecorder()
        let transport = QueuedCompanionTransport(
            commands: [],
            pullError: CubbyAPIError(
                status: CubbyAPIError.clientUpdateRequiredStatus, operationID: "imageProcessing.pull",
                detail: nil))
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true,
            outbox: try outbox(), transport: transport,
            activityObserver: { activity.record($0) },
            execute: { try Self.failedResult($0) })
        await worker.start()
        await worker.requestDrain()
        await worker.drainIdle()
        #expect(await worker.isUpdateRequired)
        #expect(await !worker.isConnecting)
        #expect(activity.activity?.phase == .updateRequired)
        // No further pull: neither a retry nor a new drain request runs.
        await worker.requestDrain()
        await worker.drainIdle()
        #expect(await transport.pulls == 1)
        await worker.stop()
    }

    /// A refused renewal means the server retired or reassigned the attempt: stop the command,
    /// record nothing, deliver nothing, and do not release a lease that is no longer ours.
    @Test func aRefusedRenewalStopsTheCommandUnrecorded() async throws {
        let heartbeat = Gate()
        let execution = Gate()
        let store = try outbox()
        let transport = QueuedCompanionTransport(
            commands: [try describeCommand()], renewal: .refused(reason: "lease_lost"))
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true,
            outbox: store, transport: transport,
            execute: { command in
                try await execution.pass()
                return try Self.failedResult(command)
            },
            heartbeatPause: { try await heartbeat.pass() })
        await worker.start()
        await worker.requestDrain()
        await execution.arrivals()
        await heartbeat.arrivals()
        heartbeat.release()
        await transport.renewals.arrivals()
        await worker.commandsIdle()
        await worker.releasesIdle()
        #expect(await transport.released.isEmpty)
        #expect(await transport.delivered.isEmpty)
        #expect(try await store.pending().isEmpty)
        await worker.stop()
    }

    /// An accepted renewal moves the deadline the executor enforces.
    @Test func anAcceptedRenewalExtendsTheLease() {
        let lease = CompanionCommandLease(deadline: Date(timeIntervalSince1970: 100))
        lease.extend(to: Date(timeIntervalSince1970: 160))
        #expect(lease.deadline == Date(timeIntervalSince1970: 160))
        // A stale answer never shortens it.
        lease.extend(to: Date(timeIntervalSince1970: 120))
        #expect(lease.deadline == Date(timeIntervalSince1970: 160))
    }

    /// The client renews through the generated `imageProcessing.renew` method and maps both
    /// answers; an answer with neither shape is unsupported, never a silent renewal.
    @Test func renewalGoesThroughTheGeneratedOperation() async throws {
        let answers = Mutex([
            #"{"ok":true,"data":{"ok":true,"leaseExpiresAt":"2099-01-01T00:01:00.000Z"}}"#,
            #"{"ok":true,"data":{"ok":false,"reason":"job_obsolete"}}"#,
            #"{"ok":true,"data":{"ok":"maybe"}}"#,
        ])
        let seen = Mutex<[URLRequest]>([])
        RenewalStub.handler.withLock {
            $0 = { request in
                seen.withLock { $0.append(request) }
                return (200, Data(answers.withLock { $0.removeFirst() }.utf8))
            }
        }
        defer { RenewalStub.handler.withLock { $0 = nil } }
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        let client = CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: RenewalStub.session())
        let claim = CompanionImageCommandClaim(jobID: "job-1", attemptID: "attempt-1")

        #expect(
            try await client.renew(deviceID: "device-1", claim: claim)
                == .renewed(leaseExpiresAt: Date(timeIntervalSince1970: 4_070_908_860)))
        #expect(
            try await client.renew(deviceID: "device-1", claim: claim)
                == .refused(reason: "job_obsolete"))
        await #expect(throws: UnsupportedNativeResponse.self) {
            _ = try await client.renew(deviceID: "device-1", claim: claim)
        }
        let first = try #require(seen.withLock { $0.first })
        #expect(first.url?.path == "/api/operations/imageProcessing.renew")
        #expect(
            StubNetworking.operationFields(of: first)
                == ["jobId": "job-1", "attemptId": "attempt-1", "deviceId": "device-1"])
    }

    /// Regression: a command this build could not parse was dropped without a release, holding
    /// its lease, and the drain pulled again at once.
    @Test func anUnsupportedCommandIsReleasedAndTheDrainBacksOff() async throws {
        let unsupported = try JSONDecoder.companionImageProcessing.decode(
            ImageProcessingCommand.self,
            from: Data(
                #"{"kind":"future_kind","jobId":"00000000-0000-4000-8000-0000000000bb","attemptId":"00000000-0000-4000-8000-0000000000bc","deadline":"2099-01-01T00:00:00Z"}"#
                    .utf8))
        let transport = QueuedCompanionTransport(commands: [unsupported, try describeCommand()])
        let worker = CompanionImageWorker(
            baseURL: Self.unreachable, credentials: try credentials(bearer: "tok"),
            deviceID: UUID(), deviceName: "Test phone", foreground: true,
            outbox: try outbox(), transport: transport, execute: { try Self.failedResult($0) })
        await worker.start()
        await worker.requestDrain()
        await transport.releases.arrivals()
        await worker.drainIdle()
        #expect(await worker.isBackingOff)
        // A ring during the backoff does not pull again.
        await worker.requestDrain()
        await worker.drainIdle()
        #expect(await transport.pulls == 1)
        #expect(await transport.released.map(\.jobID) == ["00000000-0000-4000-8000-0000000000bb"])
        await worker.stop()
    }

    static func failedResult(_ command: ImageProcessingCommand) throws -> ImageProcessingResult {
        .init(
            jobId: try CompanionImageCommandMetadata(command).jobID,
            attemptId: try CompanionImageCommandMetadata(command).attemptID, completedAt: .now,
            outcome: .failed(
                .init(
                    kind: .describeImage, retryable: true, reason: "Synthetic failure")))
    }

    private func describeCommand(
        job: String = "00000000-0000-4000-8000-000000000001",
        attempt: String = "00000000-0000-4000-8000-000000000002"
    ) throws -> ImageProcessingCommand {
        let value = """
            {"kind":"describe_image","jobId":"\(job)","attemptId":"\(attempt)","deadline":"2099-01-01T00:00:00Z","source":{"url":"https://example.test/panel.jpg","sha256":"\(String(repeating: "a", count: 64))","contentType":"image/jpeg"},"promptRevision":1,"resultSchemaRevision":1}
            """
        return try JSONDecoder.companionImageProcessing.decode(
            ImageProcessingCommand.self, from: Data(value.utf8))
    }
}

private actor ExecutionCounter {
    private(set) var count = 0

    func run(_ command: ImageProcessingCommand) throws -> ImageProcessingResult {
        count += 1
        return try CompanionImageWorkerTests.failedResult(command)
    }
}

/// Serves queued commands to `pull`, then none. `delivers: false` fails every `complete` (and
/// `failingCompletions` the first few, `undeliverableJobs` always), so a result stays in the
/// outbox as it would after a dropped connection. `pullError` fails every pull; `renewal`
/// answers every `imageProcessing.renew`.
private actor QueuedCompanionTransport: CompanionImageBackgroundTransport {
    private var commands: [ImageProcessingCommand]
    private let delivers: Bool
    private var failingCompletions: Int
    private let undeliverableJobs: Set<String>
    private let pullGate: Gate?
    private let completionGate: Gate?
    private let renewalGate: Gate?
    private let refuseDeliveredRenewals: Bool
    private let pullError: (any Error)?
    private let renewal: CompanionLeaseRenewal
    private(set) var pulls = 0
    private(set) var requestedSlots: [Int] = []
    private(set) var requestedLifts: [Int] = []
    private(set) var released: [CompanionImageCommandClaim] = []
    private(set) var delivered: [String] = []
    nonisolated let completions = Gate()
    nonisolated let releases = Gate()
    nonisolated let renewals = Gate()

    init(
        commands: [ImageProcessingCommand], delivers: Bool = true, failingCompletions: Int = 0,
        undeliverableJobs: Set<String> = [], pullGate: Gate? = nil, pullError: (any Error)? = nil,
        completionGate: Gate? = nil, renewalGate: Gate? = nil,
        refuseDeliveredRenewals: Bool = false,
        renewal: CompanionLeaseRenewal = .renewed(leaseExpiresAt: .distantFuture)
    ) {
        self.commands = commands
        self.delivers = delivers
        self.failingCompletions = failingCompletions
        self.undeliverableJobs = undeliverableJobs
        self.pullGate = pullGate
        self.completionGate = completionGate
        self.renewalGate = renewalGate
        self.refuseDeliveredRenewals = refuseDeliveredRenewals
        self.pullError = pullError
        self.renewal = renewal
    }

    func pull(
        hello: ImageProcessingHello, leaseSeconds: Int, maxCommands: Int, maxSubjectLifts: Int
    ) async throws -> PullCompanionImageProcessingOutput {
        pulls += 1
        if let pullError { throw pullError }
        requestedSlots.append(maxCommands)
        requestedLifts.append(maxSubjectLifts)
        let batch = commands.takeBatch(maxCommands: maxCommands, maxSubjectLifts: maxSubjectLifts)
        try await pullGate?.pass()
        var output: PullCompanionImageProcessingOutput = try JSONValue.object([
            "command": .null, "commands": [], "remotePaused": false,
        ]).decoded()
        output.command = batch.first
        output.commands = batch
        return output
    }

    func complete(deviceID: String, result: ImageProcessingResult) async throws -> Bool {
        try await completionGate?.pass()
        guard delivers, !undeliverableJobs.contains(result.jobId) else {
            throw URLError(.networkConnectionLost)
        }
        if failingCompletions > 0 {
            failingCompletions -= 1
            throw URLError(.networkConnectionLost)
        }
        delivered.append(result.jobId)
        completions.signal()
        return true
    }

    func release(deviceID: String, claim: CompanionImageCommandClaim) async throws {
        released.append(claim)
        releases.signal()
    }

    func renew(deviceID: String, claim: CompanionImageCommandClaim) async throws
        -> CompanionLeaseRenewal
    {
        renewals.signal()
        await renewalGate?.hold()
        if refuseDeliveredRenewals, delivered.contains(claim.jobID) {
            return .refused(reason: "lease_lost")
        }
        return renewal
    }
}

/// The latest activity a worker reported.
private final class ActivityRecorder: Sendable {
    private let latest = Mutex<CompanionImageWorkerActivity?>(nil)

    var activity: CompanionImageWorkerActivity? { latest.withLock { $0 } }

    func record(_ activity: CompanionImageWorkerActivity) {
        latest.withLock { $0 = activity }
    }
}

extension ImageProcessingCommand {
    /// A subject lift whose job and attempt are numbered `index`.
    static func syntheticLift(_ index: Int) throws -> Self {
        let value = """
            {"kind":"subject_lift","jobId":"00000000-0000-4000-8000-00000000010\(index)","attemptId":"00000000-0000-4000-8000-00000000020\(index)","deadline":"2099-01-01T00:00:00Z","source":{"url":"https://example.test/panel.jpg","sha256":"\(String(repeating: "a", count: 64))","contentType":"image/jpeg"},"output":{"key":"synthetic-cutout.png","uploadUrl":"https://example.test/cutout.png","contentType":"image/png"}}
            """
        return try JSONDecoder.companionImageProcessing.decode(Self.self, from: Data(value.utf8))
    }
}

extension [ImageProcessingCommand] {
    /// Removes the next batch the way the server hands it out, with no more lifts than asked for.
    mutating func takeBatch(maxCommands: Int, maxSubjectLifts: Int) -> [ImageProcessingCommand] {
        var batch: [ImageProcessingCommand] = []
        var rest: [ImageProcessingCommand] = []
        for command in self {
            let liftsFull =
                command.isSubjectLift && batch.count(where: \.isSubjectLift) >= maxSubjectLifts
            if batch.count < maxCommands, !liftsFull { batch.append(command) } else { rest.append(command) }
        }
        self = rest
        return batch
    }
}

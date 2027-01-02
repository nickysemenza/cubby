import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

@MainActor
final class HealthSyncCoordinator {
    static let shared = HealthSyncCoordinator()
    private let engine = HealthSyncEngine.shared
    private let key = "cubby.health.scope"
    private var attempt = UUID()
    private var active = UUID()
    private var launch: Task<Void, Never>?
    private var lastReport: Date = .distantPast
    private var lastPhase: HealthSyncRunPhase?
    private var progressReport: Task<Void, Never>?
    private var pendingProgress:
        (
            isCurrent: @MainActor @Sendable () -> Bool, progress: HealthProgress, client: CubbyClient
        )?

    // Health delivery can launch the app without presenting a SwiftUI scene.
    func prepareBackgroundLaunch(_ model: AppModel) {
        guard UserDefaults.standard.data(forKey: key) != nil else { return }
        launch = Task {
            if model.phase == .restoring { await model.restoreSession() }
            await resumeIfNeeded(model)
        }
    }

    func restoreLaunchSession(_ model: AppModel) async {
        if let launch {
            await launch.value
            self.launch = nil
        } else if model.phase == .restoring {
            await model.restoreSession()
        }
    }

    static func identity(_ model: AppModel) -> String {
        "\(model.sessionGeneration)|\(model.phase)|\(model.registeredDevice?.deviceInstallId ?? "")"
    }

    func resumeIfNeeded(_ model: AppModel) async {
        let status = await engine.currentStatus()
        if !status.isRunning || status.pausedReason != nil
            || status.scope?.origin != model.baseURL.absoluteString
        {
            await restore(model)
        }
    }

    func restore(_ model: AppModel) async {
        guard model.phase == .signedIn else {
            if model.phase == .signedOut { await stop() }
            return
        }
        guard let saved = UserDefaults.standard.data(forKey: key),
            let scope = try? JSONDecoder().decode(HealthSyncScope.self, from: saved)
        else { return }
        guard scope.origin == model.baseURL.absoluteString else { await stop(); return }
        guard let install = model.registeredDevice?.deviceInstallId else { return }
        let client = model.client
        let session = model.sessionGeneration
        let token = UUID()
        attempt = token
        do {
            let status = try await client.healthStatus(.init())
            guard token == attempt, !Task.isCancelled, model.client === client,
                session == model.sessionGeneration, model.phase == .signedIn
            else { return }
            guard status.owner, status.member == scope.loginID, status.generation == scope.generation,
                scope.installationID == install
            else { await stop(); return }
            // A build can stop supporting a type. Narrow the saved connection so its totals match.
            let types = status.types.filter { HealthKitCatalog.descriptor(for: $0) != nil }
            if types.count < status.types.count {
                let accepted = try await client.connectHealth(
                    .init(types: types, shareWithHousehold: true, generation: scope.generation))
                guard accepted.accepted, token == attempt, !Task.isCancelled, model.client === client,
                    session == model.sessionGeneration, model.phase == .signedIn
                else { return }
            }
            await start(scope, types, client, model: model)
        } catch let error as CubbyAPIError where error.status == 403 {
            // A refused login (401) ends the whole session, which stops Health with it.
            if token == attempt, session == model.sessionGeneration { await stop() }
        } catch {
            guard token == attempt, session == model.sessionGeneration, !Task.isCancelled,
                !error.isCancellation, model.client === client
            else { return }
            // Preserve consent and anchors through offline launches. Retry on foreground.
            Diagnostics.report(error, context: "health.restore")
        }
    }

    func connect(_ model: AppModel, member: String) async throws {
        guard let install = model.registeredDevice?.deviceInstallId, model.phase == .signedIn else {
            throw HealthSyncControlError.unauthorized
        }
        let token = UUID()
        attempt = token
        let client = model.client
        let session = model.sessionGeneration
        let scope = HealthSyncScope(
            origin: model.baseURL.absoluteString, loginID: member,
            installationID: install, generation: UUID().uuidString.lowercased())
        let types = HealthKitCatalog.allDescriptors.map(\.identifier)
        try await engine.requestAuthorization(for: types)
        try Task.checkCancellation()
        guard attempt == token, model.client === client, model.phase == .signedIn,
            try await client.healthStatus(.init()).member == member,
            attempt == token, model.client === client, model.sessionGeneration == session
        else { throw HealthSyncControlError.scopeSuperseded }
        let accepted = try await client.connectHealth(
            .init(types: types, shareWithHousehold: true, generation: scope.generation))
        guard accepted.accepted, attempt == token, model.client === client, model.phase == .signedIn,
            model.sessionGeneration == session
        else {
            throw HealthSyncControlError.scopeSuperseded
        }
        UserDefaults.standard.set(try JSONEncoder().encode(scope), forKey: key)
        await start(scope, types, client, model: model)
    }

    private func start(
        _ scope: HealthSyncScope, _ types: [String], _ client: CubbyClient, model: AppModel
    ) async {
        let token = UUID()
        active = token
        let session = model.sessionGeneration
        let isCurrent: @MainActor @Sendable () -> Bool = { [weak model] in
            guard let model else { return false }
            return token == self.active && model.sessionGeneration == session && model.phase == .signedIn
        }
        await engine.start(
            scope: scope, selectedIdentifiers: types,
            uploader: { batch in
                guard await isCurrent() else { throw HealthSyncControlError.scopeSuperseded }
                do {
                    try await HealthUpload.send(
                        try Self.envelope(batch, scope.generation),
                        historyImported: batch.historyImported, to: client)
                } catch let error as CubbyAPIError {
                    switch error.status {
                    case 401: throw HealthSyncControlError.unauthorized
                    case 403:
                        if await isCurrent() { await self.stop() }
                        throw HealthSyncControlError.consentRevoked
                    case 429, 503:
                        throw HealthSyncControlError.temporarilyUnavailable(retryAfterSeconds: nil)
                    default: throw error
                    }
                }
            },
            callbacks: HealthSyncCallbacks(onStatusChange: { snapshot in
                guard snapshot.isRunning, snapshot.scope == scope,
                    snapshot.types.contains(where: { $0.lastAttemptAt != nil })
                else { return }
                Task { @MainActor in
                    guard isCurrent() else { return }
                    HealthActivitySource.shared.update(snapshot)
                    // Report phase changes and run ends at once; otherwise every 10 s so the
                    // web view's rate, ETA and freshness stay current.
                    let phase = snapshot.run.phase
                    guard
                        !snapshot.isRefreshing || phase != self.lastPhase
                            || Date.now.timeIntervalSince(self.lastReport) > 10
                    else { return }
                    self.lastReport = .now
                    self.lastPhase = phase
                    let checks = snapshot.types.map { row in
                        HealthProgressChecksItem(
                            type: row.identifier, checkedAt: row.lastSuccessAt,
                            earliestAuthorized: row.earliestAuthorizedDate,
                            state: HealthProgressChecksItemState(row.state))
                    }
                    let progress = HealthProgress(
                        generation: scope.generation, checks: checks, run: .value(HealthRun(snapshot.run)))
                    self.queueProgress(progress, client: client, isCurrent: isCurrent)
                }
            }), runInitialSync: false)
        guard isCurrent() else { return }
        Task {
            guard isCurrent() else { return }
            await engine.syncNow()
        }
    }

    private nonisolated static func envelope(_ batch: HealthSyncBatch, _ generation: String) throws
        -> HealthBatch
    {
        let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        func time(_ text: String) throws -> Date {
            if let date = try? fractional.parse(text) { return date }
            return try Date.ISO8601FormatStyle().parse(text)
        }
        return HealthBatch(
            generation: generation, type: batch.type,
            samples: try batch.samples.map { row in
                HealthBatchSamplesItem(
                    uuid: row.uuid, start: try time(row.start), end: try time(row.end),
                    source: row.source, unit: row.unit, value: row.value, detail: row.detail, parts: 0,
                    label: .init(ifPresent: row.label))
            }, deleted: batch.deleted, complete: batch.complete)
    }

    /// One report in flight and only the newest waiting, so a slow older report cannot land last
    /// and a stalled network cannot build a backlog. Reports for a stopped scope are dropped.
    private func queueProgress(
        _ progress: HealthProgress, client: CubbyClient,
        isCurrent: @escaping @MainActor @Sendable () -> Bool
    ) {
        pendingProgress = (isCurrent, progress, client)
        guard progressReport == nil else { return }
        progressReport = Task {
            while let next = pendingProgress {
                pendingProgress = nil
                guard next.isCurrent() else { continue }
                do {
                    _ = try await next.client.reportHealthProgress(next.progress)
                } catch let error as CubbyAPIError where error.status == 403 {
                    // The server ended this connection, so an idle phone must stop and offer Connect.
                    if next.isCurrent() { await stop() }
                } catch {
                    // The next report replaces this one.
                }
            }
            progressReport = nil
        }
    }

    func stop() async {
        attempt = UUID()
        active = UUID()
        pendingProgress = nil
        HealthActivitySource.shared.clear()
        UserDefaults.standard.removeObject(forKey: key)
        await engine.clearAllLocalState()
    }
}

extension HealthRun {
    init(_ run: HealthSyncRunProgress) {
        self.init(
            phase: HealthRunPhase(run.phase),
            startedAt: run.startedAt, typesPlanned: run.typesPlanned, typesDone: run.typesDone,
            historyComplete: run.historyComplete, historyTotal: run.historyTotal, samples: run.samples,
            deletions: run.deletions, samplesPerSecond: run.samplesPerSecond,
            etaLowSeconds: run.etaLowSeconds,
            etaHighSeconds: run.etaHighSeconds, etaIsLowerBound: run.etaIsLowerBound, active: run.active,
            next: run.next, pausedReason: run.pausedReason, nextRetryAt: run.nextRetryAt,
            lastSuccessAt: run.lastSuccessAt)
    }
}

extension HealthLiveSyncProgress {
    init(snapshot: HealthSyncSnapshot) {
        self.generation = snapshot.scope?.generation
        self.isRunning = snapshot.isRunning
        self.isRefreshing = snapshot.isRefreshing
        self.pausedReason = snapshot.pausedReason
        self.run = HealthRun(snapshot.run)
        self.totalUploadedSamples = snapshot.types.reduce(0) { $0 + $1.totalUploadedSampleCount }
        self.types = snapshot.types.map { row in
            HealthLiveTypeSnapshot(
                identifier: row.identifier,
                state: HealthLiveTypeState(row.state),
                backfillComplete: row.backfillComplete,
                recentPassComplete: row.recentPassComplete,
                earliestAuthorizedDate: row.earliestAuthorizedDate,
                lastSuccessAt: row.lastSuccessAt
            )
        }
    }
}

private nonisolated protocol HealthTypeStateTarget {
    static var idle: Self { get }
    static var syncing: Self { get }
    static var upToDate: Self { get }
    static var possiblyStale: Self { get }
    static var waitingForUnlock: Self { get }
    static var needsAuthorization: Self { get }
    static var pausedForConsent: Self { get }
    static var unavailable: Self { get }
    static var failed: Self { get }
}

private extension HealthTypeStateTarget {
    nonisolated init(_ state: HealthTypeSyncState) {
        switch state {
        case .idle: self = .idle
        case .syncing: self = .syncing
        case .upToDate: self = .upToDate
        case .possiblyStale: self = .possiblyStale
        case .waitingForUnlock: self = .waitingForUnlock
        case .needsAuthorization: self = .needsAuthorization
        case .pausedForConsent: self = .pausedForConsent
        case .unavailable: self = .unavailable
        case .failed: self = .failed
        }
    }
}

extension HealthLiveTypeState: HealthTypeStateTarget {}
extension HealthProgressChecksItemState: HealthTypeStateTarget {}

private extension HealthRunPhase {
    init(_ phase: HealthSyncRunPhase) {
        switch phase {
        case .idle: self = .idle
        case .recent: self = .recent
        case .history: self = .history
        case .catchUp: self = .catchUp
        case .paused: self = .paused
        }
    }
}

struct HealthConnectionControls: View {
    @Environment(AppModel.self) private var model
    let status: HealthStatus
    let snapshot: HealthSyncSnapshot?
    let refresh: () async -> Void
    @State private var connecting = false
    @State private var connectError: String?

    var body: some View {
        Group {
            if HealthSyncEngine.shared.isHealthDataAvailable() {
                if !status.connected || snapshot?.scope?.generation != status.generation
                    || snapshot?.isRunning != true
                {
                    Button {
                        connect()
                    } label: {
                        if connecting {
                            LoadingIndicator(label: "Connecting…")
                        } else {
                            Label(
                                status.connected ? "Reconnect on this iPhone" : "Connect Apple Health",
                                icon: .health)
                        }
                    }
                    .disabled(connecting)
                    .sunroomRowOnPhone()
                }
                if status.connected, let snapshot, snapshot.scope?.generation == status.generation,
                    snapshot.isRunning
                {
                    Button {
                        Task {
                            await HealthSyncEngine.shared.syncNow()
                            await refresh()
                        }
                    } label: {
                        Label(
                            snapshot.isRefreshing ? "Syncing…" : "Sync now",
                            icon: .sync
                        )
                    }
                    .disabled(snapshot.isRefreshing)
                    .sunroomRowOnPhone()
                }
            } else {
                Text("Apple Health is unavailable on this device.")
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .sunroomRowOnPhone()
            }
        }
        .alert(
            "Couldn’t connect to Apple Health",
            isPresented: Binding(
                get: { connectError != nil },
                set: { if !$0 { connectError = nil } }
            )
        ) {
            Button("OK") { connectError = nil }
        } message: {
            Text(connectError ?? "")
        }
    }

    private func connect() {
        guard !connecting else { return }
        connecting = true
        connectError = nil
        Task {
            defer { connecting = false }
            do {
                try await HealthSyncCoordinator.shared.connect(model, member: status.member)
                await refresh()
            } catch {
                guard !error.isCancellation else { return }
                Diagnostics.report(error, context: "health.connect")
                connectError = error.userMessage
            }
        }
    }
}

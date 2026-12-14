import CubbyAppCore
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
        "\(model.baseURL)|\(model.phase)|\(model.registeredDevice?.deviceInstallId ?? "")"
    }

    func resumeIfNeeded(_ model: AppModel) async {
        let status = await engine.currentStatus()
        if !status.isRunning || status.pausedReason != nil { await restore(model) }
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
        let token = UUID()
        attempt = token
        do {
            let status = try await client.healthStatus(.init())
            guard token == attempt, !Task.isCancelled, model.client === client else { return }
            guard status.owner, status.member == scope.loginID, status.generation == scope.generation,
                scope.installationID == install
            else { await stop(); return }
            await start(scope, status.types, client)
        } catch let error as CubbyAPIError where error.status == 401 || error.status == 403 {
            if token == attempt { await stop() }
        } catch {
            // Preserve consent and anchors through offline launches. Retry on foreground.
        }
    }

    func connect(_ model: AppModel, member: String, existingTypes: [String]? = nil) async throws {
        guard let install = model.registeredDevice?.deviceInstallId, model.phase == .signedIn else {
            throw HealthSyncControlError.unauthorized
        }
        let token = UUID()
        attempt = token
        let client = model.client
        let scope = HealthSyncScope(
            origin: model.baseURL.absoluteString, loginID: member,
            installationID: install, generation: UUID().uuidString.lowercased())
        // A provider login must never gate the ordinary Health permission sheet.
        let types: [String]
        if let existingTypes {
            let clinical = HealthKitCatalog.connectionIdentifiers(
                supportsHealthRecords: engine.supportsHealthRecords()
            ).filter { HealthKitCatalog.descriptor(for: $0)?.kind == .clinicalRecord }
            guard !clinical.isEmpty else { return }
            let records = try await engine.requestAuthorization(for: clinical)
            types = existingTypes + records.requestedIdentifiers
        } else {
            let regular = HealthKitCatalog.connectionIdentifiers(supportsHealthRecords: false)
            types = try await engine.requestAuthorization(for: regular)
                .requestedIdentifiers
        }
        try Task.checkCancellation()
        guard attempt == token, model.client === client, model.phase == .signedIn, !types.isEmpty,
            try await client.healthStatus(.init()).member == member,
            attempt == token, model.client === client
        else { throw HealthSyncControlError.scopeSuperseded }
        let accepted = try await client.connectHealth(
            .init(types: types, shareWithHousehold: true, generation: scope.generation))
        guard accepted.accepted, attempt == token, model.client === client, model.phase == .signedIn else {
            throw HealthSyncControlError.scopeSuperseded
        }
        UserDefaults.standard.set(try JSONEncoder().encode(scope), forKey: key)
        await start(scope, types, client)
    }

    private func start(
        _ scope: HealthSyncScope, _ types: [String], _ client: CubbyClient
    ) async {
        let token = UUID()
        active = token
        await engine.start(
            scope: scope, selectedIdentifiers: types,
            uploader: { batch in
                guard await self.active == token else { throw HealthSyncControlError.scopeSuperseded }
                do {
                    try await HealthUpload.send(try Self.envelope(batch, scope.generation), to: client)
                } catch let error as CubbyAPIError {
                    switch error.status {
                    case 401, 403:
                        if await self.active == token { await self.stop() }
                        throw error.status == 401
                            ? HealthSyncControlError.unauthorized : HealthSyncControlError.consentRevoked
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
                    guard token == self.active,
                        !snapshot.isRefreshing || Date.now.timeIntervalSince(self.lastReport) > 30
                    else { return }
                    self.lastReport = .now
                    let checks = snapshot.types.map { row in
                        HealthProgressChecksItem(
                            type: row.identifier, checkedAt: row.lastSuccessAt,
                            earliestAuthorized: row.earliestAuthorizedDate,
                            state: HealthProgressChecksItemState.allCases.first {
                                $0.rawValue == row.state.rawValue
                            } ?? .idle)
                    }
                    _ = try? await client.reportHealthProgress(
                        .init(generation: scope.generation, checks: checks))
                }
            }), runInitialSync: false)
        guard token == active else { return }
        Task { await engine.syncNow() }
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

    func stop() async {
        attempt = UUID()
        active = UUID()
        UserDefaults.standard.removeObject(forKey: key)
        await engine.stop(disableBackgroundDelivery: true)
        await engine.clearAllLocalState()
    }
}

struct HealthConnectionControls: View {
    @Environment(AppModel.self) private var model
    let status: HealthStatus
    let refresh: () async -> Void
    @State private var connecting = false
    @State private var failed = false
    @State private var snapshot: HealthSyncSnapshot?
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
                            ProgressView("Connecting…")
                        } else {
                            Label(
                                status.connected ? "Reconnect on this iPhone" : "Connect Apple Health",
                                systemImage: CubbyIcon.health.systemName)
                        }
                    }
                    .disabled(connecting)
                }
                if status.connected, let snapshot, snapshot.scope?.generation == status.generation,
                    snapshot.isRunning
                {
                    if snapshot.isRefreshing {
                        ProgressView("Updating measurements")
                    } else if snapshot.waitingForUnlockCount > 0 {
                        Text("Unlock your iPhone to resume syncing.")
                    } else if snapshot.failedCount > 0 {
                        Text("Some measurements couldn’t sync. Saved readings may be stale.")
                    }
                    Menu("Additional records") {
                        ForEach(
                            HealthKitCatalog.selectableDescriptors.filter {
                                $0.availability == .requiresPerObjectAuthorization
                                    && status.types.contains($0.id)
                            }
                        ) { record in
                            Button(record.displayName) {
                                Task {
                                    let engine = HealthSyncEngine.shared
                                    do {
                                        if record.kind != .cdaDocument {
                                            try await engine.requestPerObjectAuthorization(for: record.id)
                                        }
                                        let ids = status.types.filter { id in
                                            id == record.id
                                                || (record.kind == .userAnnotatedMedication
                                                    && HealthKitCatalog.descriptor(for: id)?.kind
                                                        == .medicationDoseEvent)
                                        }
                                        await engine.syncNow(identifiers: ids, allowInteractiveQueries: true)
                                        await refresh()
                                    } catch { failed = true }
                                }
                            }
                        }
                        if snapshot.supportsHealthRecords,
                            !status.types.contains(where: {
                                HealthKitCatalog.descriptor(for: $0)?.kind == .clinicalRecord
                            })
                        {
                            Button("Clinical records") { connect(existingTypes: status.types) }
                        }
                    }.disabled(connecting)
                    Button("Sync now") {
                        Task {
                            await HealthSyncEngine.shared.syncNow()
                            await refresh()
                        }
                    }.disabled(snapshot.isRefreshing)
                }
            } else {
                Text("Apple Health is unavailable on this device.")
            }
        }
        .alert("Couldn’t connect to Apple Health", isPresented: $failed) {
            Button("OK") {}
        } message: {
            Text("Check your Health permissions and internet connection, then try again.")
        }
        .task {
            for await update in await HealthSyncEngine.shared.statusUpdates() {
                guard !Task.isCancelled else { return }
                let finished = snapshot?.isRefreshing == true && !update.isRefreshing
                snapshot = update
                if finished && update.isRunning { await refresh() }
            }
        }
    }

    private func connect(existingTypes: [String]? = nil) {
        guard !connecting else { return }
        connecting = true
        Task {
            defer { connecting = false }
            do {
                try await HealthSyncCoordinator.shared.connect(
                    model, member: status.member, existingTypes: existingTypes)
                await refresh()
            } catch { failed = true }
        }
    }
}

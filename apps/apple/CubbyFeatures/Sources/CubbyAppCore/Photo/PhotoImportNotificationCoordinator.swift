import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import Foundation
import Observation
import UserNotifications

#if os(iOS)
    import UIKit
#elseif os(macOS)
    import AppKit
#endif

/// Alerts use the standard device token, independently of ActivityKit authorization. The
/// server retains photo imports' per-run opt-in independently of the background-results preference.
@MainActor
@Observable
package final class PhotoImportNotificationCoordinator: NSObject, UNUserNotificationCenterDelegate {
    package static let shared = PhotoImportNotificationCoordinator()
    private weak var model: AppModel?
    private var deviceToken: String?
    package private(set) var registrationError: String?
    private var stopping = false
    private var sessionGeneration = 0
    private var backgroundRegistrationKey: String?
    private var pendingResult: (entity: String?, id: String?)?
    private var registeredRuns: [String: String] = [:]
    private var attemptedRuns: Set<String> = []
    @ObservationIgnored private var reconciliation: Task<Void, Never>?
    @ObservationIgnored private var reconciliationPending = false
    private var permissionDenied = false

    package func start(model: AppModel) {
        self.model = model
        UNUserNotificationCenter.current().delegate = self
        // A delivered box with receivable lines offers Receive; like a plain tap it opens the
        // Shipment, whose detail holds the per-line receive sheets.
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(
                identifier: "SHIPMENT_DELIVERED_RECEIVE",
                actions: [
                    UNNotificationAction(
                        identifier: "RECEIVE_INTO_INVENTORY", title: "Receive into Inventory",
                        options: [.foreground])
                ],
                intentIdentifiers: [])
        ])
        observeWork()
        Task {
            if await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
                == .authorized
            {
                NotificationSystemPermission.registerForRemoteNotifications()
            }
        }
    }

    package func receivedDeviceToken(_ data: Data) {
        guard !stopping else { return }
        let token = data.map { String(format: "%02x", $0) }.joined()
        if deviceToken != token {
            registeredRuns.removeAll()
            backgroundRegistrationKey = nil
        }
        deviceToken = token
        Task { await reconcile() }
    }

    private func observeWork() {
        withObservationTracking {
            _ = model?.phase
            _ = model?.sessionGeneration
            _ = NotificationPreferences.shared.backgroundResultsEnabled
            for flow in model?.photoImportFlows ?? [] {
                _ = flow.session.runID
                _ = flow.notifyWhenReady
            }
        } onChange: { [weak self] in
            Task { @MainActor in
                self?.observeWork()
                await self?.openPendingResult()
                await self?.reconcile()
            }
        }
    }

    private func reconcile() async {
        guard !stopping, model?.phase == .signedIn else { return }
        reconciliationPending = true
        if let reconciliation {
            await reconciliation.value
            return
        }
        let task = Task { [weak self] in
            guard let self else { return }
            defer { reconciliation = nil }
            while reconciliationPending && !stopping {
                reconciliationPending = false
                await reconcileCurrentRegistration()
            }
        }
        reconciliation = task
        await task.value
    }

    private func reconcileCurrentRegistration() async {
        guard let model, model.phase == .signedIn else { return }
        let generation = sessionGeneration
        let modelSession = model.sessionGeneration
        let client = model.client
        func isCurrent() -> Bool {
            !stopping && generation == sessionGeneration && modelSession == model.sessionGeneration
                && model.phase == .signedIn
        }

        let permission = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        guard isCurrent() else { return }
        guard permission == .authorized || permission == .provisional else {
            if permissionDenied { return }
            permissionDenied = true
            backgroundRegistrationKey = nil
            registeredRuns.removeAll()
            do {
                _ = try await client.endDevicePush()
            } catch {
                if isCurrent() {
                    permissionDenied = false
                    Diagnostics.report(error, context: "notifications.permission")
                }
            }
            return
        }

        permissionDenied = false
        guard let deviceToken else { return }
        let enabled = NotificationPreferences.shared.backgroundResultsEnabled
        let key = "\(deviceToken):\(enabled)"
        do {
            if backgroundRegistrationKey != key {
                var input = DevicePushRegisterInput(
                    token: deviceToken, environment: .production,
                    appIdentity: AppleAppIdentity.current == .development ? .development : .production,
                    enabled: enabled)
                #if DEBUG
                    input.environment = .development
                #endif
                _ = try await client.registerDevicePush(input)
                guard isCurrent(), self.deviceToken == deviceToken else { return }
                backgroundRegistrationKey = key
                if NotificationPreferences.shared.backgroundResultsEnabled == enabled {
                    registrationError = nil
                }
            }
        } catch {
            guard isCurrent(), self.deviceToken == deviceToken else { return }
            // A failed response can leave the prior write's outcome unknown. Reassert the latest
            // preference even when it matches the last confirmed registration.
            backgroundRegistrationKey = nil
            if NotificationPreferences.shared.backgroundResultsEnabled == enabled {
                registrationError = error.userMessage
                Diagnostics.report(error, context: "notifications.register")
            }
        }
        for flow in model.latestPhotoImportFlows {
            guard isCurrent(), self.deviceToken == deviceToken, !reconciliationPending else { return }
            guard flow.notifyWhenReady, let runID = flow.session.runID,
                registeredRuns[runID] != flow.liveActivityBatchID
            else { continue }
            let batchID = flow.liveActivityBatchID
            attemptedRuns.insert(runID)
            do {
                var input = PhotoRunNotificationRegisterInput(
                    runId: runID, deviceToken: deviceToken, apnsEnvironment: .production,
                    appIdentity: AppleAppIdentity.current == .development ? .development : .production)
                #if DEBUG
                    input.apnsEnvironment = .development
                #endif
                _ = try await client.registerPhotoRunNotification(input)
                if isCurrent(), self.deviceToken == deviceToken { registeredRuns[runID] = batchID }
            } catch {
                guard isCurrent(), self.deviceToken == deviceToken else { return }
                Diagnostics.report(error, context: "photos.import.notification.register")
            }
        }
    }

    package func resumeRegistration() async {
        stopping = false
        await openPendingResult()
        await refreshRegistration()
    }

    package func refreshRegistration() async {
        guard !stopping, let model, model.phase == .signedIn else { return }
        let generation = sessionGeneration
        let modelSession = model.sessionGeneration
        await reconcile()
        let permission = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        guard generation == sessionGeneration, modelSession == model.sessionGeneration, !stopping else {
            return
        }
        if permission == .authorized || permission == .provisional {
            NotificationSystemPermission.registerForRemoteNotifications()
        }
    }

    /// Stops queued writes immediately so a host switch can replace its clients before async cleanup.
    func suspendRegistration() {
        stopping = true
        sessionGeneration += 1
        reconciliationPending = false
    }

    /// Forgets what this session registered after its credential has gone away.
    package func endSession() {
        suspendRegistration()
        registrationError = nil
        pendingResult = nil
        backgroundRegistrationKey = nil
        registeredRuns.removeAll()
        attemptedRuns.removeAll()
        permissionDenied = false
    }

    /// Per-server registration work captured before switching hosts so cleanup for the previous
    /// server cannot clear the member's preference, unregister APNs, or race a resumed session.
    package struct DetachedSession {
        fileprivate let runs: Set<String>
        fileprivate let reconciliation: Task<Void, Never>?
    }

    /// Captures and clears per-server registration state synchronously for a server switch without
    /// disabling the member's notification preference or unregistering the device token.
    package func detachForServerSwitch() -> DetachedSession {
        let detached = DetachedSession(runs: attemptedRuns, reconciliation: reconciliation)
        endSession()
        return detached
    }

    /// Ends the previous server's push registration after a server switch without disturbing
    /// whatever new session has already resumed.
    package func endDetachedSession(_ detached: DetachedSession, client: CubbyClient) async {
        await detached.reconciliation?.value
        do { _ = try await client.endDevicePush() } catch {
            Diagnostics.report(error, context: "notifications.end")
        }
        for runID in detached.runs {
            do { _ = try await client.endPhotoRunNotification(.init(runId: runID)) } catch {
                Diagnostics.report(error, context: "photos.import.notification.end")
            }
        }
    }

    /// Explicit sign-out. Drain an already-issued request before ending its registration.
    package func stop(client: CubbyClient) async {
        let runs = attemptedRuns
        endSession()
        let generation = sessionGeneration
        deviceToken = nil
        NotificationPreferences.shared.backgroundResultsEnabled = false
        NotificationSystemPermission.unregisterForRemoteNotifications()
        await reconciliation?.value
        guard generation == sessionGeneration, stopping else { return }
        do { _ = try await client.endDevicePush() } catch {
            Diagnostics.report(error, context: "notifications.end")
        }
        for runID in runs {
            guard generation == sessionGeneration, stopping else { return }
            do { _ = try await client.endPhotoRunNotification(.init(runId: runID)) } catch {
                Diagnostics.report(error, context: "photos.import.notification.end")
            }
        }
    }

    // UIKit's notification completions can trigger snapshot/state restoration and must run
    // on the main queue. Keep explicit callbacks rather than async delegate bridging.
    package nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler:
            @escaping @Sendable (UNNotificationPresentationOptions) -> Void
    ) {
        DispatchQueue.main.async { completionHandler([.banner, .sound]) }
    }

    package nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping @Sendable () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let runID = info["runId"] as? String
        let backgroundResults = info["backgroundResults"] as? Bool == true
        let entity = info["entity"] as? String
        let id = info["entityId"] as? String
        Task { @MainActor in
            defer { completionHandler() }
            if let runID {
                AppModel.active?.navigator.open(.activity(run: runID))
            } else if backgroundResults {
                await Self.shared.openResult(entity: entity, id: id)
            }
        }
    }

    private func openResult(entity: String?, id: String?) async {
        pendingResult = (entity, id)
        await openPendingResult()
    }

    /// A cold launch restores authentication after the notification delegate receives its tap.
    private func openPendingResult() async {
        guard !stopping, let model, model.phase == .signedIn, let result = pendingResult else { return }
        pendingResult = nil
        let origin = model.baseURL
        let generation = sessionGeneration
        if let entity = result.entity, let key = EntityKey(rawValue: entity), let id = result.id {
            do {
                if let row = try await model.client.row(EntityCatalog[key], id: id) {
                    guard model.phase == .signedIn, model.baseURL == origin, sessionGeneration == generation
                    else { return }
                    model.navigator.open(.entity(key, id: row.id))
                    return
                }
            } catch { Diagnostics.report(error, context: "notifications.open") }
        }
        guard model.phase == .signedIn, model.baseURL == origin, sessionGeneration == generation else {
            return
        }
        let url = model.webHandoff.url(.route(path: "/work/handled", query: ["status": "automatic"]))
        #if os(iOS)
            _ = await UIApplication.shared.open(url)
        #elseif os(macOS)
            NSWorkspace.shared.open(url)
        #endif
    }
}

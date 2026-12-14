import CubbyAppServices
import CubbyKit
import Foundation
import Observation
import UserNotifications

#if os(iOS)
    import UIKit
#elseif os(macOS)
    import AppKit
#endif

/// Raises one local "sign in to finish" notification per store account when the Browser
/// Companion pauses a background capture (`GET /api/capture/handoffs`). Mac only: the extension
/// runs in this Mac's Chrome, so the notification's tap opens the store's own page there.
/// Nothing here signs in or gets past a CAPTCHA; the member does that in Chrome.
///
/// Checks on sign-in, on app activation, and every `pollInterval` while signed in, only when the
/// member's `macSignInNotifications` default is on. `BrowserHandoffNotificationLedger` keeps the
/// one-per-account promise across launches; a resolved account's notification is withdrawn.
///
/// `PhotoImportNotificationCoordinator` stays the single `UNUserNotificationCenter` delegate: it
/// registers `notificationCategory` with its own and forwards this category's responses to
/// `handle(actionIdentifier:userInfo:)`.
@MainActor
@Observable
package final class BrowserCompanionNotificationCoordinator {
    package static let shared = BrowserCompanionNotificationCoordinator()
    nonisolated package static let categoryIdentifier = "BROWSER_COMPANION_SIGN_IN"
    nonisolated package static let openActionIdentifier = "OPEN_IN_CHROME"
    package static let pollInterval: Duration = .seconds(300)
    /// The member's settings are re-read at most this often between activations.
    private static let settingsRefreshInterval: TimeInterval = 30 * 60
    private static let ledgerDefaultsKey = "browserCompanion.notifiedHandoffs"

    package static var notificationCategory: UNNotificationCategory {
        UNNotificationCategory(
            identifier: categoryIdentifier,
            actions: [UNNotificationAction(identifier: openActionIdentifier, title: "Open in Chrome")],
            intentIdentifiers: [])
    }

    /// The last handoffs read, for the Settings pane to show without a second request.
    package private(set) var handoffs: [BrowserCaptureHandoff] = []
    /// The member's `macSignInNotifications`, once read.
    package private(set) var notificationsEnabled: Bool?

    private weak var model: AppModel?
    private var loop: Task<Void, Never>?
    private var settingsReadAt: Date?
    private var checking = false
    private var ledger: BrowserHandoffNotificationLedger
    private let defaults: UserDefaults

    package init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        ledger =
            defaults.data(forKey: Self.ledgerDefaultsKey).flatMap {
                try? JSONDecoder().decode(BrowserHandoffNotificationLedger.self, from: $0)
            } ?? BrowserHandoffNotificationLedger()
    }

    package static var isSupported: Bool {
        #if os(macOS)
            true
        #else
            false
        #endif
    }

    package func start(model: AppModel) {
        guard Self.isSupported else { return }
        self.model = model
        observePhase()
    }

    /// App activation: re-read settings and check now rather than waiting for the timer.
    package func appDidBecomeActive() {
        guard Self.isSupported, model?.phase == .signedIn else { return }
        settingsReadAt = nil
        Task { await check() }
    }

    /// The Settings pane read or wrote the member's defaults; follow them without a request.
    package func apply(_ settings: BrowserCompanionSettingsState) {
        notificationsEnabled = settings.macSignInNotifications
        settingsReadAt = .now
        if !settings.macSignInNotifications { withdrawAll() }
    }

    /// The Settings pane resumed or read handoffs; keep this list and the ledger in step.
    package func apply(handoffs: [BrowserCaptureHandoff]) {
        self.handoffs = handoffs
        let plan = ledger.plan(for: handoffs)
        withdraw(accounts: plan.withdraw)
    }

    /// Sign-out or a server switch: forget everything this device announced. The polling loop
    /// follows `phase` on its own and reads the current client on each pass.
    package func stop() {
        handoffs = []
        notificationsEnabled = nil
        settingsReadAt = nil
        withdrawAll()
    }

    private func observePhase() {
        withObservationTracking {
            _ = model?.phase
        } onChange: { [weak self] in
            Task { @MainActor in
                self?.observePhase()
                self?.phaseChanged()
            }
        }
        phaseChanged()
    }

    private func phaseChanged() {
        guard model?.phase == .signedIn else {
            loop?.cancel()
            loop = nil
            return
        }
        guard loop == nil else { return }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                await self?.check()
                do { try await Task.sleep(for: Self.pollInterval) } catch { return }
            }
        }
    }

    /// One pass: refresh the member's settings when stale, read handoffs, and reconcile.
    package func check() async {
        guard !checking, let model, model.phase == .signedIn else { return }
        checking = true
        defer { checking = false }
        let client = model.client
        do {
            if notificationsEnabled == nil
                || settingsReadAt.map({ Date.now.timeIntervalSince($0) > Self.settingsRefreshInterval })
                    ?? true
            {
                let overview = try await client.fetchBrowserCompanionOverview()
                guard Self.current(model, client) else { return }
                apply(overview.settings)
            }
            guard notificationsEnabled == true else { return }
            let pending = try await client.fetchBrowserCaptureHandoffs()
            guard Self.current(model, client) else { return }
            handoffs = pending
            await deliver(pending)
        } catch {
            // A server without these routes yet answers 404; that is not worth a report.
            if error.isCancellation || (error as? CubbyAPIError)?.status == 404 { return }
            Diagnostics.report(error, context: "browserCompanion.handoffs.check")
        }
    }

    private static func current(_ model: AppModel, _ client: CubbyClient) -> Bool {
        model.phase == .signedIn && model.client === client
    }

    private func deliver(_ pending: [BrowserCaptureHandoff]) async {
        let plan = ledger.plan(for: pending)
        withdraw(accounts: plan.withdraw)
        guard !plan.deliver.isEmpty else { return }
        let center = UNUserNotificationCenter.current()
        let status = await center.notificationSettings().authorizationStatus
        guard status == .authorized || status == .provisional else { return }
        for handoff in plan.deliver {
            let content = UNMutableNotificationContent()
            let name = handoff.displayName
            let noun = handoff.targetKind.noun
            content.title = handoff.title
            content.body =
                if handoff.needsSignIn {
                    handoff.reasonDescription.map {
                        "\($0) Sign in to \(name) in Chrome so Cubby can finish this \(noun)."
                    }
                        ?? "Cubby paused a \(noun) capture until you sign in to \(name) in Chrome."
                } else {
                    "\(handoff.reasonDescription ?? "Cubby paused a \(noun) capture.") Check it in Cubby, then resume."
                }
            content.categoryIdentifier = Self.categoryIdentifier
            content.threadIdentifier = "browser-companion"
            var userInfo: [String: String] = ["handoffId": handoff.id]
            if let resumeUrl = handoff.resumeUrl { userInfo["resumeUrl"] = resumeUrl }
            content.userInfo = userInfo
            let request = UNNotificationRequest(
                identifier: BrowserHandoffNotificationLedger.notificationIdentifier(
                    account: handoff.accountKey),
                content: content, trigger: nil)
            do {
                try await center.add(request)
                ledger.record(handoff)
            } catch {
                Diagnostics.report(error, context: "browserCompanion.handoffs.notify")
            }
        }
        persistLedger()
    }

    private func withdraw(accounts: [String]) {
        guard !accounts.isEmpty else { return }
        UNUserNotificationCenter.current().removeDeliveredNotifications(
            withIdentifiers: accounts.map {
                BrowserHandoffNotificationLedger.notificationIdentifier(account: $0)
            })
        ledger.forget(accounts: accounts)
        persistLedger()
    }

    private func withdrawAll() {
        withdraw(accounts: Array(ledger.notified.keys))
    }

    private func persistLedger() {
        defaults.set(try? JSONEncoder().encode(ledger), forKey: Self.ledgerDefaultsKey)
    }

    /// A tap on the notification or its "Open in Chrome" action opens the store's page in
    /// Chrome. A missing resume URL, or one that is not a plain `https` URL, is never opened;
    /// Cubby shows the handoff in Settings instead.
    package func handle(actionIdentifier: String, handoffID: String?, resumeURL: String?) {
        guard actionIdentifier != UNNotificationDismissActionIdentifier else { return }
        if let url = resumeURL.flatMap(BrowserCaptureHandoff.safeURL) {
            Self.openInBrowser(url)
        } else if let handoffID {
            model?.navigator.open(.browserHandoff(coordinationId: handoffID))
        } else {
            model?.navigator.open(.browserSettings)
        }
    }

    /// Opens a store page in Chrome when it is installed, else the default browser.
    package static func openInBrowser(_ url: URL) {
        #if os(macOS)
            let workspace = NSWorkspace.shared
            guard let chrome = workspace.urlForApplication(withBundleIdentifier: "com.google.Chrome") else {
                workspace.open(url)
                return
            }
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = true
            workspace.open([url], withApplicationAt: chrome, configuration: configuration) { _, error in
                guard error != nil else { return }
                DispatchQueue.main.async { NSWorkspace.shared.open(url) }
            }
        #elseif os(iOS)
            UIApplication.shared.open(url)
        #endif
    }
}

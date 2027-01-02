import CubbyAppCore
import CubbyAppServices
import CubbyKit
import UIKit

/// Tracks UIKit's background URLSession completion handlers and the single background task
/// keeping the app awake while photo imports settle, so overlapping deliveries never drop a
/// completion handler or leak a `UIBackgroundTaskIdentifier`.
@MainActor
final class BackgroundUploadEventTracker {
    private var pendingCompletions: [() -> Void] = []
    private var activeCompletions: [() -> Void] = []
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    private var activeSettles = 0
    private let beginTask: (@escaping @Sendable () -> Void) -> UIBackgroundTaskIdentifier
    private let endTask: (UIBackgroundTaskIdentifier) -> Void

    init(
        beginTask: @escaping (@escaping @Sendable () -> Void) -> UIBackgroundTaskIdentifier = {
            onExpire in
            UIApplication.shared.beginBackgroundTask(
                withName: "Finalize photo import", expirationHandler: onExpire)
        },
        endTask: @escaping (UIBackgroundTaskIdentifier) -> Void = {
            UIApplication.shared.endBackgroundTask($0)
        }
    ) {
        self.beginTask = beginTask
        self.endTask = endTask
    }

    func register(completion: @escaping () -> Void) {
        pendingCompletions.append(completion)
    }

    func settle(
        onExpire: @escaping @MainActor @Sendable () -> Void,
        work: () async -> Void
    ) async {
        activeCompletions.append(contentsOf: pendingCompletions)
        pendingCompletions.removeAll()
        activeSettles += 1
        if backgroundTask == .invalid {
            backgroundTask = beginTask { [weak self] in
                Task { @MainActor in
                    onExpire()
                    self?.finishAll(includingPending: true)
                }
            }
        }
        await work()
        activeSettles = max(0, activeSettles - 1)
        if activeSettles == 0 {
            finishAll(includingPending: false)
        }
    }

    func finishAll(includingPending: Bool = true) {
        var handlers = activeCompletions
        activeCompletions.removeAll()
        if includingPending {
            handlers.append(contentsOf: pendingCompletions)
            pendingCompletions.removeAll()
        }
        for completion in handlers {
            completion()
        }
        if backgroundTask != .invalid {
            let taskID = backgroundTask
            backgroundTask = .invalid
            endTask(taskID)
        }
    }
}

/// Routes iOS home-screen Quick Actions (`UIApplicationShortcutItems` in `project.yml`) into
/// `CubbyLink` navigation, for both a cold launch (`connectionOptions.shortcutItem`) and a
/// shortcut invoked while the app is already running (`performActionFor`).
final class AppDelegate: NSObject, UIApplicationDelegate {
    private let backgroundUploadEvents = BackgroundUploadEventTracker()
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        if let model = AppModel.active {
            HealthSyncCoordinator.shared.prepareBackgroundLaunch(model)
        }
        HouseholdPulseCoordinator.shared.installBackgroundObservers()
        DeviceSyncCoordinator.register()
        return true
    }

    func application(
        _ application: UIApplication, handleEventsForBackgroundURLSession identifier: String,
        completionHandler: @escaping () -> Void
    ) {
        guard identifier == PhotoImportBackgroundUpload.identifier else {
            completionHandler()
            return
        }
        backgroundUploadEvents.register(completion: completionHandler)
        PhotoImportBackgroundUpload.shared.handleEvents { [weak self] in
            Task { @MainActor in
                await self?.settleBackgroundUploads()
            }
        }
    }

    func application(
        _ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        PhotoImportNotificationCoordinator.shared.receivedDeviceToken(deviceToken)
    }

    func application(
        _ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error
    ) {
        Diagnostics.report(error, context: "photos.import.notification.deviceToken")
    }

    private func settleBackgroundUploads() async {
        await backgroundUploadEvents.settle(
            onExpire: { AppModel.active?.interruptPhotoImports() },
            work: {
                if let model = AppModel.active {
                    if model.phase == .restoring { await model.restoreSession() }
                    model.continuePhotoImports()
                    await model.waitForPhotoImports()
                }
            }
        )
    }

    /// A link that arrived before `AppModel.active` existed. In practice this should never be
    /// read: `CubbyApp.init` sets `AppModel.active` while building the `App` value, and a
    /// `@UIApplicationDelegateAdaptor`'s delegate — and the scene lifecycle that follows it — are
    /// only reachable once that value exists (SwiftUI constructs the `App` before calling
    /// `UIApplicationMain`), so `willConnectTo` below always finds `AppModel.active` set. This is
    /// the fallback for if that invariant is ever wrong: `RootView` applies it on first
    /// appearance instead of dropping the link on the floor.
    @MainActor static var stashedLaunchLink: CubbyLink?

    @MainActor
    static func takeStashedLaunchLink() -> CubbyLink? {
        defer { stashedLaunchLink = nil }
        return stashedLaunchLink
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(
            name: "Default Configuration", sessionRole: connectingSceneSession.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }
}

/// Handles a Quick Action shortcut item both at cold launch (`willConnectTo`) and while the app
/// is already running (`performActionFor`), mapping `shortcutItem.type` (the `cubby://…` string
/// configured in `project.yml`) through `CubbyLink` and into the shared `Navigator`.
final class SceneDelegate: NSObject, UIWindowSceneDelegate {
    func scene(
        _ scene: UIScene, willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let shortcutItem = connectionOptions.shortcutItem else { return }
        open(shortcutItem)
    }

    func windowScene(
        _ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem,
        completionHandler: @escaping (Bool) -> Void
    ) {
        completionHandler(open(shortcutItem))
    }

    @discardableResult
    private func open(_ shortcutItem: UIApplicationShortcutItem) -> Bool {
        guard let url = URL(string: shortcutItem.type), let link = CubbyLink(url: url) else { return false }
        if let model = AppModel.active {
            model.navigator.open(link)
        } else {
            AppDelegate.stashedLaunchLink = link
        }
        return true
    }
}

import CubbyAppCore
import CubbyKit
import SwiftUI

#if os(iOS)
    import UIKit
#endif

/// The prototype that shows web record screens in place of native ones, and the web views it keeps
/// ready. Shared by every window, since they show one signed-in model.
@MainActor
package final class HostedRecords {
    /// Settings > Advanced, per device, off by default.
    nonisolated package static let enabledKey = "hostedRecords.products"
    static let shared = HostedRecords()

    private let pool = HostedRecordPool<HostedWorkspaceHost>()
    /// The last hosted page's size, so a page lays out for its screen before it is on one.
    private var pageSize = CGSize(width: 393, height: 700)
    private var pressure: AnyObject?

    private init() {
        #if os(iOS)
            pressure = NotificationCenter.default.addObserver(
                forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main
            ) { _ in MainActor.assumeIsolated { HostedRecords.shared.pool.dropClean() } }
        #else
            let source = DispatchSource.makeMemoryPressureSource(
                eventMask: [.warning, .critical], queue: .main)
            source.setEventHandler { MainActor.assumeIsolated { HostedRecords.shared.pool.dropClean() } }
            source.resume()
            pressure = source
        #endif
    }

    /// The hosted page for a route, or nil when it stays native: another entity, or a list opened
    /// with filters or a saved view.
    package static func path(for route: Route) -> HostedRecordPath? {
        switch route {
        case .entityDetail(let key, let id): HostedRecordPath(entity: key, id: id)
        case .entityList(let key, let filters, nil) where filters == EntityFilterState():
            HostedRecordPath(entity: key)
        default: nil
        }
    }

    func show(
        _ path: HostedRecordPath, owner: UUID, model: AppModel, handlers: HostedWorkspaceHost.Handlers
    ) -> HostedWorkspaceHost {
        let (host, source) = pool.show(path, owner: owner) {
            HostedWorkspaceHost(model: model, surface: .records(path), size: pageSize)
        }
        host.handlers = handlers
        host.onRetentionChange = { [weak self, weak host] shown in
            guard let self, let host else { return }
            pool.trim()
            if shown {
                if !host.webView.frame.isEmpty { pageSize = host.webView.frame.size }
                warm(host.model)
            }
        }
        switch source {
        case .retained: break
        case .spare: host.open(path)
        case .new: host.retry()
        }
        return host
    }

    /// The handlers hold the screen, whose end is what releases its web view, so a hidden page keeps
    /// none. `show` installs them again.
    func hide(owner: UUID) { pool.hide(owner: owner)?.handlers = .init() }
    func release(owner: UUID) { pool.release(owner: owner) }

    /// Loads the spare when there is none and room for it.
    func warm(_ model: AppModel) {
        guard UserDefaults.standard.bool(forKey: Self.enabledKey), model.phase == .signedIn,
            pool.hasRoomForSpare
        else { return }
        let host = HostedWorkspaceHost(
            model: model, surface: .records(.list(.product)), isSpare: true, size: pageSize)
        host.onRetentionChange = { [weak self] _ in self?.pool.trim() }
        pool.keepSpare(host)
        host.retry()
    }

    func dropClean() { pool.dropClean() }
}

private struct HostedRecordWarmup: ViewModifier {
    @Environment(AppModel.self) private var model
    @AppStorage(HostedRecords.enabledKey) private var enabled = false

    func body(content: Content) -> some View {
        content.task(id: "\(enabled)|\(model.nativeWorkspaces.identityGeneration)") {
            guard enabled else { return HostedRecords.shared.dropClean() }
            // After launch's own requests, not among them.
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            HostedRecords.shared.warm(model)
        }
    }
}

package extension View {
    /// Keeps one web record page preloaded while the prototype is on.
    func hostedRecordWarmup() -> some View { modifier(HostedRecordWarmup()) }
}

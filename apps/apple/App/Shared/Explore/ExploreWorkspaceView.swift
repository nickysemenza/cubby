import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecords
import Foundation
import SwiftUI

/// The shared Explore root on iPhone, iPad, and Mac: embeds the shared web Explore report
/// (`/explore?nativeWorkspace=explore`) with an explicit offline state and direct handoffs to
/// domain-specific starting views from the shared navigation manifest.
struct ExploreWorkspaceView: View {
    var initialQuery: [String: String] = [:]
    @Environment(AppModel.self) private var model
    @State private var activeQuery: [String: String]?
    @State private var reloadToken: UUID?
    @State private var currentURL: URL?

    private var effectiveQuery: [String: String] {
        model.navigator.pendingExplore?.query ?? activeQuery ?? initialQuery
    }

    private var effectiveReloadToken: UUID? {
        model.navigator.pendingExplore?.token ?? reloadToken
    }

    private var liveURLForWeb: URL? {
        model.navigator.pendingExplore == nil ? currentURL : nil
    }

    private var presetDestinations: [SidebarManifest.Destination] {
        SidebarManifest.destinations(in: .explore).filter { $0.id != .explore }
    }

    /// Prefers the web view's current edited URL (minus `nativeWorkspace`) over the opening query.
    static func webTarget(currentURL: URL?, query: [String: String]) -> WebHandoff.Target {
        if let currentURL {
            return .workspacePage(currentURL)
        }
        return .route(path: SidebarManifest.Root.explore.route, query: query)
    }

    var body: some View {
        HostedWorkspaceView(
            surface: .explore(query: effectiveQuery),
            title: SidebarManifest.Root.explore.label,
            showsDone: false,
            offlineTitle: "Explore is offline",
            offlineDescription:
                "Explore embeds the shared web report from your Cubby server. Reconnect to load saved reports and chart comparisons.",
            reloadToken: effectiveReloadToken,
            onURLChange: { currentURL = $0 }
        )
        .onChange(of: model.navigator.pendingExplore, initial: true) { _, _ in
            if let pending = model.navigator.takeExploreRequest() {
                activeQuery = pending.query
                reloadToken = pending.token
                currentURL = nil
            }
        }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    OpenOnWebButton(
                        target: Self.webTarget(currentURL: liveURLForWeb, query: effectiveQuery),
                        label: "Open Explore on web"
                    )
                    if !presetDestinations.isEmpty {
                        Divider()
                        Section("Starting views") {
                            ForEach(presetDestinations) { destination in
                                OpenOnWebButton(
                                    target: destination.webTarget,
                                    label: "Open \(destination.label) on web"
                                )
                            }
                        }
                    }
                } label: {
                    Label("Reports", icon: .more)
                }
                .accessibilityIdentifier("explore.reports")
            }
        }
    }
}

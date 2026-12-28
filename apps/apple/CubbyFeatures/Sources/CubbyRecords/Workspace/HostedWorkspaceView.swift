import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import Foundation
import Network
import SwiftUI
import WebKit

/// Remembers the last web URL shown when a persistent hosted workspace disappears (such as a tab
/// switch), scoped to the exact requested surface URL and reload token so opening a different
/// report or reopening the same link never resurrects a stale page.
package struct HostedWorkspaceResumeState: Equatable, Sendable {
    package let surfaceURL: URL
    package let reloadToken: UUID?
    package let documentURL: URL

    package init(surfaceURL: URL, reloadToken: UUID?, documentURL: URL) {
        self.surfaceURL = surfaceURL
        self.reloadToken = reloadToken
        self.documentURL = documentURL
    }

    package func documentURL(
        for surface: NativeWorkspaceSurface,
        reloadToken: UUID?,
        policy: NativeWorkspacePolicy
    ) -> URL? {
        guard self.surfaceURL == policy.workspaceURL(surface),
            self.reloadToken == reloadToken,
            policy.isWorkspaceEntry(documentURL, surface: surface)
        else { return nil }
        return documentURL
    }
}

package struct HostedWorkspaceView: View {
    package let surface: NativeWorkspaceSurface
    package let title: String
    package var showsDone = true
    /// The record or run this workspace is scoped to, shown as the subtitle and in loading and
    /// failure text. Defaults to the surface's own identifier; nil for the unscoped graph.
    package var context: String? = nil
    /// Custom offline headline and explanation for embedded workspaces such as Explore.
    package var offlineTitle: String? = nil
    package var offlineDescription: String? = nil
    /// Changing this token forces a fresh load of `surface` and discards any saved resume URL.
    package var reloadToken: UUID? = nil
    /// Called with the live committed workspace URL as the page loads or updates via history.
    package var onURLChange: ((URL?) -> Void)? = nil
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    #if os(macOS)
        @Environment(\.openWindow) private var openWindow
    #endif
    @State private var host: HostedWorkspaceHost?
    @State private var resumeState: HostedWorkspaceResumeState?
    @State private var activeReloadToken: UUID?
    @State private var isOffline = false

    package init(
        surface: NativeWorkspaceSurface,
        title: String,
        showsDone: Bool = true,
        context: String? = nil,
        offlineTitle: String? = nil,
        offlineDescription: String? = nil,
        reloadToken: UUID? = nil,
        onURLChange: ((URL?) -> Void)? = nil
    ) {
        self.surface = surface
        self.title = title
        self.showsDone = showsDone
        self.context = context
        self.offlineTitle = offlineTitle
        self.offlineDescription = offlineDescription
        self.reloadToken = reloadToken
        self.onURLChange = onURLChange
    }

    package var body: some View {
        ZStack {
            if let host {
                HostedWorkspaceWebView(host: host)
                    .id(ObjectIdentifier(host))
                if !host.ready && (isOffline || host.isOfflineError) {
                    offlineState(diagnostic: isOffline ? nil : host.error)
                } else if let error = host.error {
                    LoadFailureView(title: "Couldn’t load \(scopedTitle)", message: error) { start() }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(CubbyTokens.canvas)
                } else if !host.ready {
                    LoadingIndicator.screen(label: "Loading \(scopedTitle)")
                        .background(CubbyTokens.canvas)
                }
            } else if isOffline {
                offlineState(diagnostic: nil)
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if isOffline, host?.ready == true {
                HStack(spacing: CubbyTokens.Space.xs) {
                    Image(.offline)
                    Text("Offline — showing last loaded view")
                }
                .font(.footnote.weight(.medium))
                .foregroundStyle(CubbyTokens.warningInk)
                .frame(maxWidth: .infinity)
                .padding(.vertical, CubbyTokens.Space.xs)
                .padding(.horizontal, CubbyTokens.Space.md)
                .background(CubbyTokens.warningSurface)
                .accessibilityIdentifier("workspace.offlineBanner")
            }
        }
        .navigationTitle(title)
        .navigationSubtitle(resolvedContext ?? "")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .toolbar {
            if showsDone { ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } } }
        }
        .task {
            var wasOffline = false
            for await path in NWPathMonitor() {
                let offline = path.status != .satisfied
                isOffline = offline
                if wasOffline && !offline && host?.ready != true {
                    start()
                }
                wasOffline = offline
            }
        }
        .task(id: loadKey) { start() }
        .onDisappear {
            if !showsDone, let host, let url = host.resumeDocumentURL {
                resumeState = HostedWorkspaceResumeState(
                    surfaceURL: host.policy.workspaceURL(host.surface),
                    reloadToken: activeReloadToken,
                    documentURL: url
                )
            }
            host?.stop()
        }
        #if os(macOS)
            .frame(minWidth: 480, idealWidth: 800, minHeight: 420, idealHeight: 640)
        #endif
    }

    private func offlineState(diagnostic: String?) -> some View {
        ContentUnavailableView {
            Label(offlineTitle ?? "\(title) is offline", icon: .offline)
        } description: {
            VStack(spacing: CubbyTokens.Space.xs) {
                Text(
                    offlineDescription
                        ?? "Reconnect to load \(scopedTitle) from your Cubby server.")
                if let diagnostic {
                    Text(diagnostic)
                        .font(.footnote)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
        } actions: {
            Button("Try again") { start() }
                .buttonStyle(.cubbyPrimary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CubbyTokens.canvas)
        .accessibilityIdentifier("workspace.offline")
    }

    private var resolvedContext: String? {
        if let context { return context }
        switch surface {
        case .runEvidence(let runID, let section): return "\(runID)#\(section)"
        case .connections(_, let id): return id
        case .work, .explore, .records: return nil
        }
    }

    /// "connections for Sample Product", so a failure names what failed to load.
    private var scopedTitle: String {
        resolvedContext.map { "\(title.lowercased()) for \($0)" } ?? title.lowercased()
    }

    private struct LoadKey: Hashable {
        let workspaceURL: URL
        let identityGeneration: Int
        let reloadToken: UUID?
    }

    private var loadKey: LoadKey {
        LoadKey(
            workspaceURL: NativeWorkspacePolicy(baseURL: model.baseURL).workspaceURL(surface),
            identityGeneration: model.nativeWorkspaces.identityGeneration,
            reloadToken: reloadToken
        )
    }

    private func start() {
        host?.stop()
        let policy = NativeWorkspacePolicy(baseURL: model.baseURL)
        let resumed = resumeState?.documentURL(
            for: surface, reloadToken: reloadToken, policy: policy)
        if resumed == nil {
            resumeState = nil
        }
        activeReloadToken = reloadToken
        onURLChange?(resumed)
        let next = HostedWorkspaceHost(
            model: model, surface: surface, documentURL: resumed,
            handlers: .init(
                externalURL: { openURL($0) },
                navigate: { selection, replace in
                    if showsDone { dismiss() }
                    if replace {
                        model.navigator.replaceCurrentRecord(with: selection)
                    } else {
                        model.navigator.openRecord(selection)
                    }
                    #if os(macOS)
                        openWindow(id: "main")
                    #endif
                },
                urlChanged: { url in
                    onURLChange?(url)
                }))
        host = next
        next.retry()
    }
}

/// Shows a host's web view. The host outlives this view and may move to another one, so whichever
/// is in a window holds it.
struct HostedWorkspaceWebView {
    let host: HostedWorkspaceHost
}

#if os(iOS)
    extension HostedWorkspaceWebView: UIViewRepresentable {
        func makeUIView(context: Context) -> Container { Container(host.webView) }
        func updateUIView(_ view: Container, context: Context) {}

        final class Container: UIView {
            private let webView: WKWebView

            init(_ webView: WKWebView) {
                self.webView = webView
                super.init(frame: .zero)
            }

            @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

            override func didMoveToWindow() {
                super.didMoveToWindow()
                guard window != nil, webView.superview !== self else { return }
                webView.frame = bounds
                webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                addSubview(webView)
            }
        }
    }
#else
    extension HostedWorkspaceWebView: NSViewRepresentable {
        func makeNSView(context: Context) -> Container { Container(host.webView) }
        func updateNSView(_ view: Container, context: Context) {}

        final class Container: NSView {
            private let webView: WKWebView

            init(_ webView: WKWebView) {
                self.webView = webView
                super.init(frame: .zero)
            }

            @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

            override func viewDidMoveToWindow() {
                super.viewDidMoveToWindow()
                guard window != nil, webView.superview !== self else { return }
                webView.frame = bounds
                webView.autoresizingMask = [.width, .height]
                addSubview(webView)
            }
        }
    }
#endif

import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI
import WebKit

package struct HostedWorkspaceView: View {
    package let surface: NativeWorkspaceSurface
    package let title: String
    package var showsDone = true
    /// The record or run this workspace is scoped to, shown as the subtitle and in loading and
    /// failure text. Defaults to the surface's own identifier; nil for the unscoped graph.
    package var context: String? = nil
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    #if os(macOS)
        @Environment(\.openWindow) private var openWindow
    #endif
    @State private var host: HostedWorkspaceHost?
    @State private var resumeURL: URL?

    package init(
        surface: NativeWorkspaceSurface,
        title: String,
        showsDone: Bool = true,
        context: String? = nil
    ) {
        self.surface = surface
        self.title = title
        self.showsDone = showsDone
        self.context = context
    }

    package var body: some View {
        ZStack {
            if let host {
                HostedWorkspaceWebView(host: host)
                    .id(ObjectIdentifier(host))
                if let error = host.error {
                    LoadFailureView(title: "Couldn’t load \(scopedTitle)", message: error) { start() }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(CubbyTokens.canvas)
                } else if !host.ready {
                    LoadingIndicator.screen(label: "Loading \(scopedTitle)")
                        .background(CubbyTokens.canvas)
                }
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
        .task(id: "\(model.baseURL)|\(surface)|\(model.nativeWorkspaces.identityGeneration)") { start() }
        .onDisappear {
            if !showsDone { resumeURL = host?.webView.url }
            host?.stop()
        }
        #if os(macOS)
            .frame(minWidth: 480, idealWidth: 800, minHeight: 420, idealHeight: 640)
        #endif
    }
    private var resolvedContext: String? {
        if let context { return context }
        switch surface {
        case .runEvidence(let runID): return runID
        case .connections(_, let id): return id
        case .work, .records: return nil
        }
    }

    /// "connections for Sample Product", so a failure names what failed to load.
    private var scopedTitle: String {
        resolvedContext.map { "\(title.lowercased()) for \($0)" } ?? title.lowercased()
    }

    private func start() {
        host?.stop()
        let next = HostedWorkspaceHost(
            model: model, surface: surface, documentURL: resumeURL,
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

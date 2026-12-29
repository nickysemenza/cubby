import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordLists
import CubbyRecords
import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @State private var appliedStashedLaunchLink = false
    @AppStorage("developerOverlays") private var developerOverlays = false
    #if os(macOS)
        @Environment(\.openSettings) private var openSettings
    #endif

    var body: some View {
        content
            // Set once, at the root, from storage: every descendant reads it via
            // `@Environment(\.developerOverlays)` instead of its own `@AppStorage`, so toggling in
            // `DevView` updates every open screen at once.
            .environment(\.developerOverlays, developerOverlays)
            .environment(\.presentationColorScheme, colorScheme)
    }

    private var content: some View {
        phaseContent
            .safeAreaInset(edge: .top, spacing: 0) {
                if model.requestTrace.clientUpdateRequired { UpdateAvailableBanner() }
            }
            .confirmationDialog(
                "Share sign-in with the command line?",
                isPresented: cliAuthPrompt,
                presenting: model.navigator.pendingCliAuth
            ) { request in
                Button("Share sign-in") {
                    Task { await model.approveCliAuth(request) }
                }
                Button("Don't share", role: .cancel) {
                    model.navigator.pendingCliAuth = nil
                }
            } message: { _ in
                Text(
                    "The command line gets a copy of this install's session. Its logout signs out here too."
                )
            }
            .alert(model.cliAuthNotice ?? "", isPresented: cliAuthNoticeBinding) {
                Button("OK") {}
            }
    }

    private var cliAuthPrompt: Binding<Bool> {
        Binding(
            get: { model.navigator.pendingCliAuth != nil },
            set: { presented in
                // Any dismissal path must consume the request so it never reappears.
                if !presented { model.navigator.pendingCliAuth = nil }
            })
    }

    private var cliAuthNoticeBinding: Binding<Bool> {
        Binding(
            get: { model.cliAuthNotice != nil },
            set: { presented in if !presented { model.cliAuthNotice = nil } })
    }

    @ViewBuilder
    private var phaseContent: some View {
        switch model.phase {
        case .restoring:
            StartupView()
        case .signedOut:
            LoginView()
        case .signedIn:
            Group {
                #if os(iOS)
                    RootTabsView()
                #else
                    RootSplitView()
                #endif
            }
            .sheet(item: signedInFailure) { presented in
                ErrorReportSheet(
                    diagnostic: presented.diagnostic,
                    onRetry: presented.retry != nil ? { _ = model.retryError(id: presented.id) } : nil,
                    onDismiss: { model.dismissError(id: presented.id) }
                )
                .nativeSheet(.errorReport)
            }
            #if os(macOS)
                // Browser Companion lives in the Settings window, which takes the request itself.
                .onChange(of: model.navigator.pendingBrowserCompanion?.id, initial: true) { _, id in
                    if id != nil { openSettings() }
                }
            #else
                .fullScreenCover(item: wardrobeSession) { session in
                    WardrobePresentation()
                    .id(session.id)
                }
                .sheet(item: browserCompanionRequest) { request in
                    BrowserCompanionSettingsSheet(request: request)
                    .nativeSheet(.editor)
                }
            #endif
            .hostedRecordWarmup()
            .id(ObjectIdentifier(model.client))
            .task(id: model.sessionGeneration) {
                guard model.phase == .signedIn else { return }
                await model.spotlight.refreshIfNeeded(
                    client: model.client, host: model.host, session: model.sessionGeneration)
            }
            #if os(iOS)
                .task { applyStashedLaunchLinkIfNeeded() }
            #endif
            #if DEBUG
                // The request strip is a developer diagnostic, enabled only by the developer
                // overlay preference in debug builds.
                .safeAreaInset(edge: .bottom) {
                    if developerOverlays, let last = model.requestTrace.last {
                        RequestTraceStrip(entry: last)
                    }
                }
            #endif
        }
    }

    private var browserCompanionRequest: Binding<BrowserCompanionRequest?> {
        Binding(
            get: { model.navigator.pendingBrowserCompanion },
            set: { model.navigator.pendingBrowserCompanion = $0 })
    }

    private var signedInFailure: Binding<PresentedError?> {
        Binding(
            get: { model.phase == .signedIn ? model.activeError : nil },
            set: { presented in if presented == nil && model.phase == .signedIn { model.dismissLastError() } }
        )
    }

    #if os(iOS)
        private var wardrobeSession: Binding<WardrobeSession?> {
            Binding(
                get: { model.navigator.wardrobeSession },
                set: { model.navigator.wardrobeSession = $0 })
        }

        /// Belt-and-suspenders for `AppDelegate`'s cold-launch Quick Action handling: in the
        /// ordinary case `AppModel.active` already exists by `willConnectTo` and the link is
        /// applied there directly, so this finds nothing. It only matters if that invariant is
        /// ever wrong — then the link is stashed instead of dropped, and this applies it once,
        /// the first time the signed-in shell appears.
        private func applyStashedLaunchLinkIfNeeded() {
            guard !appliedStashedLaunchLink, let link = AppDelegate.takeStashedLaunchLink() else { return }
            appliedStashedLaunchLink = true
            model.navigator.open(link)
        }
    #endif
}

#if os(iOS)
    private struct WardrobePresentation: View {
        @Environment(AppModel.self) private var model
        @State private var showingCamera = false

        var body: some View {
            WardrobeClosetView(
                onReturn: { model.navigator.wardrobeSession = nil },
                onCapture: { showingCamera = true }
            )
            .fullScreenCover(isPresented: $showingCamera) {
                NavigationStack {
                    CameraView(wardrobeCapture: true)
                        .navigationBarTitleDisplayMode(.inline)
                        .navigationDestination(for: Route.self) { route in
                            RouteDestinationView(route: route, stack: .local)
                        }
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("Close", systemImage: CubbyIcon.close.systemName) {
                                    showingCamera = false
                                }
                                .accessibilityIdentifier("capture.close")
                            }
                        }
                }
            }
        }
    }
#endif

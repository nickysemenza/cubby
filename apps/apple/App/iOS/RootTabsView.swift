import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The iPhone shell: four Liquid Glass tabs (Today · Library · Search · Work) with a live citron
/// Needs You badge on Work, and a floating Capture button that opens the full-screen camera.
/// Capture is not a tab, so the tab behind it stays selected while the camera is up.
struct RootTabsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    /// The tab under the camera, restored when Capture closes.
    @State private var tabBehindCapture: PhoneTab = .today

    var body: some View {
        let navigator = model.navigator
        TabView(
            selection: Binding(
                get: { navigator.phoneTab == .capture ? tabBehindCapture : navigator.phoneTab },
                set: { tab in
                    // Re-tapping the active tab pops its stack to the root.
                    if tab == navigator.phoneTab {
                        navigator.paths[tab.rootSection] = []
                    }
                    tabBehindCapture = tab
                    navigator.phoneTab = tab
                })
        ) {
            ForEach(PhoneTab.primary) { tab in
                Tab(
                    tab.title, systemImage: tab.symbol, value: tab,
                    role: tab == .find ? .search : nil
                ) {
                    NavigationStack(path: navigator.path(for: tab)) {
                        PhoneTabRootView(tab: tab)
                    }
                }
                .badge(
                    tab == .work && model.needsYouCount > 0 ? Text(model.needsYouCount, format: .number) : nil
                )
            }
            Tab("Settings", systemImage: PhoneTab.settings.symbol, value: PhoneTab.settings) {
                NavigationStack(path: navigator.path(for: PhoneTab.settings)) {
                    PhoneTabRootView(tab: .settings)
                }
            }
            .tabPlacement(.sidebarOnly)
            .hidden(horizontalSizeClass == .compact)
        }
        .tabViewStyle(.sidebarAdaptable)
        // Citron is the attention colour: the Work badge is the live Needs You count.
        .tint(CubbyTokens.cta)
        .onChange(of: horizontalSizeClass, initial: true) { _, sizeClass in
            if sizeClass == .compact { navigator.adaptSettingsToCompactNavigation() }
        }
        .onChange(of: navigator.phoneTab, initial: true) { _, tab in
            if tab != .capture { tabBehindCapture = tab }
        }
        .tabBarMinimizeBehavior(.onScrollDown)
        .modifier(BackgroundActivityAccessory())
        .overlay(alignment: .bottomTrailing) {
            CaptureFAB { navigator.openCamera(mode: nil) }
                .padding(.trailing, CubbyTokens.Space.lg)
                .padding(.bottom, CaptureFAB.bottomOffset)
        }
        .fullScreenCover(
            isPresented: Binding(
                get: { navigator.phoneTab == .capture },
                set: { presented in
                    if !presented, navigator.phoneTab == .capture { navigator.phoneTab = tabBehindCapture }
                })
        ) {
            NavigationStack(path: navigator.path(for: PhoneTab.capture)) {
                PhoneTabRootView(tab: .capture)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Close", systemImage: "xmark") { navigator.phoneTab = tabBehindCapture }
                                .accessibilityIdentifier("capture.close")
                        }
                    }
            }
            .environment(model)
        }
        // Today's shortcut tiles move the tab selection; without this they would have nothing to
        // move and would render disabled.
        .environment(
            \.sectionSelection,
            Binding(get: { navigator.section }, set: { navigator.section = $0 }))
    }
}

/// The floating Capture button: a 56pt Liquid Glass circle above the tab bar's trailing edge.
private struct CaptureFAB: View {
    let action: () -> Void

    /// Clears the floating tab bar.
    static let bottomOffset: CGFloat = 76

    var body: some View {
        Button(action: action) {
            Image(systemName: "camera.fill")
                .font(.title3.weight(.semibold))
                .foregroundStyle(CubbyTokens.onAccent)
                .frame(width: 56, height: 56)
                .background(CubbyTokens.cta, in: Circle())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: Circle())
        .shadow(color: .black.opacity(0.18), radius: 10, y: 4)
        .accessibilityLabel("Capture")
        .accessibilityHint("Opens the camera to scan, count, or photograph")
        .accessibilityIdentifier("capture.fab")
    }
}

/// Reads the activity register in its own body, so a progress tick re-renders this modifier and
/// the accessory, never `RootTabsView` and its whole `TabView`.
private struct BackgroundActivityAccessory: ViewModifier {
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content.tabViewBottomAccessory(isEnabled: !model.backgroundActivity.visibleActivities.isEmpty) {
            BackgroundActivityBar()
        }
    }
}

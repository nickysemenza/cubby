import CubbyAppCore
import CubbyAppServices
import CubbyCalendar
import CubbyDesignSystem
import CubbyKit
import CubbyRecords
import SwiftUI

/// The iPhone shell: four Liquid Glass tabs (Today · Library · Search · Work) with a live citron
/// Needs You badge on Work, and a floating Capture button that opens the full-screen camera.
/// Capture is not a tab, so the tab behind it stays selected while the camera is up. In a regular
/// width (the iPad sidebar) Capture moves to each tab's toolbar instead of floating.
struct RootTabsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    /// The tab under the camera, restored when Capture closes.
    @State private var tabBehindCapture: PhoneTab = .today

    var body: some View {
        let navigator = model.navigator
        TabView(
            selection: Binding(
                get: {
                    let tab = navigator.phoneTab
                    // A compact width hides the sidebar-only tabs; selecting one asserts in UIKit's
                    // tab model before `onChange` below can turn it into a push, so keep the tab
                    // behind it selected meanwhile.
                    let hidden = horizontalSizeClass == .compact && (tab == .calendar || tab == .settings)
                    return tab == .capture || hidden ? tabBehindCapture : tab
                },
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
                            .modifier(CaptureToolbarEntry { navigator.openCamera(mode: nil) })
                    }
                    .modifier(CaptureFloatingEntry { navigator.openCamera(mode: nil) })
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
            // No stack around it: the day card floats over the grid with a stack of its own.
            Tab(PhoneTab.calendar.title, systemImage: PhoneTab.calendar.symbol, value: PhoneTab.calendar) {
                CalendarScreen(host: .section)
            }
            .tabPlacement(.sidebarOnly)
            .hidden(horizontalSizeClass == .compact)
        }
        .tabViewStyle(.sidebarAdaptable)
        // Citron is the attention colour: the Work badge is the live Needs You count.
        .tint(CubbyTokens.cta)
        .onChange(of: horizontalSizeClass, initial: true) { _, sizeClass in
            if sizeClass == .compact {
                navigator.adaptSettingsToCompactNavigation()
                navigator.adaptCalendarToCompactNavigation()
            }
        }
        // A link or Today's week strip opens Calendar; a compact width has no tab for it.
        .onChange(of: navigator.section) { previous, section in
            if section == .calendar, horizontalSizeClass == .compact {
                navigator.adaptCalendarToCompactNavigation(from: previous)
            }
        }
        .onChange(of: navigator.phoneTab, initial: true) { _, tab in
            let hidden = horizontalSizeClass == .compact && (tab == .calendar || tab == .settings)
            if tab != .capture && !hidden { tabBehindCapture = tab }
        }
        .tabBarMinimizeBehavior(.onScrollDown)
        .modifier(BackgroundActivityAccessory())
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

/// The floating Capture button in a compact width. It rides in each tab's bottom safe-area inset,
/// so it sits above the tab bar and the background-activity accessory and follows the bar as it
/// minimizes on scroll, instead of guessing the bar's height.
private struct CaptureFloatingEntry: ViewModifier {
    let action: () -> Void
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    func body(content: Content) -> some View {
        content.safeAreaInset(edge: .bottom, alignment: .trailing, spacing: 0) {
            if horizontalSizeClass == .compact {
                CaptureFAB(action: action)
                    .padding(.trailing, CubbyTokens.Space.lg)
                    .padding(.bottom, CubbyTokens.Space.sm)
            }
        }
    }
}

/// Capture as a toolbar button on each tab's root in a regular width, where the sidebar leaves
/// no bottom corner for a floating button.
private struct CaptureToolbarEntry: ViewModifier {
    let action: () -> Void
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    func body(content: Content) -> some View {
        content.toolbar {
            if horizontalSizeClass == .regular {
                ToolbarItem(placement: .primaryAction) {
                    Button("Capture", systemImage: "camera", action: action)
                        .accessibilityHint("Opens the camera to scan, count, or photograph")
                        .accessibilityIdentifier("capture.toolbar")
                }
            }
        }
    }
}

/// The floating Capture button: a 56pt prominent Liquid Glass circle tinted with the call-to-action
/// colour. The glass style draws its own fill, depth and press response.
private struct CaptureFAB: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "camera.fill")
                .font(.title3.weight(.semibold))
                .foregroundStyle(CubbyTokens.onAccent)
                .frame(width: 44, height: 44)
        }
        .buttonStyle(.glassProminent)
        .buttonBorderShape(.circle)
        .controlSize(.large)
        .tint(CubbyTokens.cta)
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

import CubbyAppCore
import CubbyAppServices
import CubbyCalendar
import CubbyDesignSystem
import CubbyKit
import CubbyPhoto
import CubbyRecords
import SwiftUI

/// The iPhone shell: five Liquid Glass tabs (Today · Library · Photos · Work · Search) with a live
/// citron Needs You badge on Work. Capture opens from the toolbar and returns to the selected tab.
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
                    navigator.phoneTab.visibleSelection(
                        behindCapture: tabBehindCapture, compact: horizontalSizeClass == .compact)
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
                    tab.title, systemImage: tab.symbol.systemName, value: tab,
                    role: tab == .find ? .search : nil
                ) {
                    NavigationStack(path: navigator.path(for: tab)) {
                        PhoneTabRootView(tab: tab)
                            .toolbar {
                                if tab != .photos {
                                    ToolbarItem(placement: .topBarTrailing) {
                                        Button("Capture", systemImage: CubbyIcon.camera.systemName) {
                                            navigator.openCamera(mode: nil)
                                        }
                                        .accessibilityHint("Opens the camera to scan, count, or photograph")
                                        .accessibilityIdentifier("capture.toolbar")
                                    }
                                }
                            }
                    }
                }
                .badge(
                    tab == .work && model.needsYouCount > 0 ? Text(model.needsYouCount, format: .number) : nil
                )
            }
            Tab("Settings", systemImage: PhoneTab.settings.symbol.systemName, value: PhoneTab.settings) {
                NavigationStack(path: navigator.path(for: PhoneTab.settings)) {
                    PhoneTabRootView(tab: .settings)
                }
            }
            .tabPlacement(.sidebarOnly)
            .hidden(horizontalSizeClass == .compact)
            // No stack around it: the day card floats over the grid with a stack of its own.
            Tab(
                PhoneTab.calendar.title, systemImage: PhoneTab.calendar.symbol.systemName,
                value: PhoneTab.calendar
            ) {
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
            guard horizontalSizeClass == .compact else { return }
            if section == .settings {
                navigator.adaptSettingsToCompactNavigation()
            } else if section == .calendar {
                navigator.adaptCalendarToCompactNavigation(from: previous)
            }
        }
        .onChange(of: navigator.phoneTab, initial: true) { _, tab in
            if tab != .capture, horizontalSizeClass != .compact || PhoneTab.primary.contains(tab) {
                tabBehindCapture = tab
            }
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
                            Button("Close", systemImage: CubbyIcon.close.systemName) {
                                navigator.phoneTab = tabBehindCapture
                            }
                            .accessibilityIdentifier("capture.close")
                        }
                    }
            }
            // The cover hides the root's toast; anything pushed inside Capture keeps Undo visible.
            .photoCommitToast()
            .environment(model)
        }
        // Today's shortcut tiles move the tab selection; without this they would have nothing to
        // move and would render disabled.
        .environment(
            \.sectionSelection,
            Binding(get: { navigator.section }, set: { navigator.section = $0 }))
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

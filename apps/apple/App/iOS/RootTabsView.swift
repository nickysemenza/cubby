import CubbyAppCore
import CubbyKit
import SwiftUI

struct RootTabsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    var body: some View {
        let navigator = model.navigator
        TabView(
            selection: Binding(
                get: { navigator.phoneTab },
                set: { tab in
                    if tab == .work, navigator.phoneTab == .work {
                        navigator.paths[.today] = []
                    }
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
        .onChange(of: horizontalSizeClass, initial: true) { _, sizeClass in
            if sizeClass == .compact { navigator.adaptSettingsToCompactNavigation() }
        }
        .tabBarMinimizeBehavior(.onScrollDown)
        .modifier(BackgroundActivityAccessory())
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

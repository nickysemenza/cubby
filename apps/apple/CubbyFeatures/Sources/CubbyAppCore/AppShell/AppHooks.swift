import CubbyKit
import CubbyPhotoServices
import SwiftUI

/// What the modules below the app target present but cannot import: route destinations that live
/// in any module, the Photos module's picker that record and cooking screens open, and the iOS
/// cook Live Activity that the app target builds with its widget. `CubbyApp.init` installs every
/// hook before the first scene renders; until then they draw nothing, which is what previews see.
package enum AppHooks {
    package static var stopHealth: @MainActor () async -> Void = {}
    package static var stopDeliveryLiveActivity: @MainActor (CubbyClient) async -> Void = { _ in }

    /// The screen for a pushed `Route` (`AppRouteDestinationView`).
    package static var routeDestination: (Route) -> AnyView = { _ in AnyView(EmptyView()) }

    /// Cubby's photo picker in its own sheet (`CubbyPhotoPickerSheet`): attach photos to a
    /// record, or hand chosen photos back without writing anything.
    package static var photoPicker: (PhotoPickerMode) -> AnyView = { _ in AnyView(EmptyView()) }

    /// An entity list's calendar slot (`CalendarScreen`), hosted from `CubbyCalendar`.
    package static var calendarSlot: (CalendarRequest, EntityFilterState) -> AnyView = { _, _ in
        AnyView(EmptyView())
    }

    #if os(iOS)
        /// The cook-mode Live Activity (`CookLiveActivity`).
        package static var cookActivity: (any CookStepActivity)?
    #endif
}

#if os(iOS)
    /// Follows the open cook-mode session on the Lock Screen.
    package protocol CookStepActivity: AnyObject {
        func show(recipeID: String, title: String, step: Int, stepCount: Int, stepText: String)
        func end()
    }
#endif

/// Which stack a screen that navigates in code pushes onto. A `NavigationLink` finds its own.
package enum RecordStack {
    /// The section stack `Navigator` owns.
    case navigator
    /// A sheet's or record window's own stack, which `Navigator` cannot see.
    case local
}

package extension EnvironmentValues {
    @Entry var recordStack = RecordStack.local
}

/// Sheet-owned stacks need destinations for links followed from image associations too.
package struct RouteDestinationView: View {
    package let route: Route
    private let stack: RecordStack

    package init(route: Route, stack: RecordStack = .local) {
        self.route = route
        self.stack = stack
    }

    package var body: some View {
        AppHooks.routeDestination(route).environment(\.recordStack, stack)
    }
}

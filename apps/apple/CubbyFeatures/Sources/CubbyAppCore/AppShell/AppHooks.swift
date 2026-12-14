import CubbyKit
import CubbyPhotoServices
import SwiftUI

/// What the modules below the app target present but cannot import: route destinations that live
/// in any module, the Photos module's add-photo surfaces that record screens open, and the iOS
/// cook Live Activity that the app target builds with its widget. `CubbyApp.init` installs every
/// hook before the first scene renders; until then they draw nothing, which is what previews see.
package enum AppHooks {
    package static var stopHealth: @MainActor () async -> Void = {}

    /// The screen for a pushed `Route` (`AppRouteDestinationView`).
    package static var routeDestination: (Route) -> AnyView = { _ in AnyView(EmptyView()) }

    /// Add photo for one record (`AddPhotoSheet`); `onDone` runs once the photo is attached.
    package static var addPhotoSheet:
        (PhotoCaptureModel, _ onDone: @escaping (ImageCode) -> Void) -> AnyView = { _, _ in
            AnyView(EmptyView())
        }

    /// The camera and library buttons that pick photos for a record (`PhotoSourceButtons`).
    package static var photoSourceButtons:
        (_ maxSelectionCount: Int, _ onSelection: @escaping ([PhotoSelectionItem]) -> Void) -> AnyView = {
            _, _ in
            AnyView(EmptyView())
        }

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

/// Sheet-owned stacks need destinations for links followed from image associations too.
package struct RouteDestinationView: View {
    package let route: Route

    package init(route: Route) {
        self.route = route
    }

    package var body: some View {
        AppHooks.routeDestination(route)
    }
}

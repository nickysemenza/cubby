import CubbyKit
import SwiftUI

/// The typed navigation spine shared by the iOS tab stacks and the macOS split view.
package enum Route: Hashable, Codable {
    case activityList
    case auditHistory
    case photosLibrary
    case graph(EntityRef?)
    case nutrition(day: String)
    /// A device-local `BackgroundActivity`'s own detail, resolved by id against whatever is
    /// currently reporting activities (see `BackgroundActivityCenter`). "Finished" once the id is
    /// gone rather than a distinct terminal state.
    case localActivity(String)
    /// A generic list, optionally opened with filters already applied (keyed by wire name), or
    /// with one of the entity's declared saved views (filters, sort and list view) applied.
    case entityList(EntityKey, filters: EntityFilterState = EntityFilterState(), savedView: String? = nil)
    case entityDetail(EntityKey, id: String)
    /// One curated connected view's complete list for a record (the detail page shows three rows).
    case connectedRecords(EntityRef, viewKey: String)
    case locationPhotoPass(scope: LocationCode?)
    /// Dev is a pushed screen on iOS (see `AppSection.tabs`), reached via `Navigator.openDev()`.
    case dev
    case settings
}

/// Stable iOS destinations. Their paths live on root sections so a deep link into a workflow
/// selects a visible tab without replacing another tab's navigation history.
package enum PhoneTab: String, CaseIterable, Identifiable {
    case work, capture, library, find, settings

    package var id: String { rawValue }

    package var title: String {
        switch self {
        case .work: "Today"
        case .capture: "Camera"
        case .library: "Library"
        case .find: "Search"
        case .settings: "Settings"
        }
    }

    package var symbol: String {
        switch self {
        case .work: "sun.horizon"
        case .capture: "camera.viewfinder"
        case .library: "books.vertical"
        case .find: "magnifyingglass"
        case .settings: "gearshape"
        }
    }

    /// Settings is a sidebar destination; compact iPhone navigation keeps four primary tabs.
    package static var primary: [PhoneTab] { allCases.filter { $0 != .settings } }

    package var rootSection: AppSection {
        switch self {
        case .work: .today
        case .capture: .capture
        case .library: .browse
        case .find: .search
        case .settings: .settings
        }
    }
}

/// Top-level sections. iOS maps them into `PhoneTab`. On Mac, `browse` has no sidebar row of its
/// own: it holds the entity lists that the sidebar's manifest rows open.
package enum AppSection: String, CaseIterable, Identifiable, Codable {
    case today, activity, capture, photos, browse, search, graph, dev, settings

    package var id: String { rawValue }

    package var title: String {
        switch self {
        case .today: "Today"
        case .activity: "Work"
        case .capture:
            // Mac has no camera: the same surface runs on typed codes and chosen photos.
            #if os(macOS)
                "Scan & count"
            #else
                "Camera"
            #endif
        case .photos: "Photos"
        case .browse: "Browse"
        case .search: "Search"
        case .dev: "Dev"
        case .settings: "Settings"
        case .graph: "Graph"
        }
    }

    package var symbol: String {
        switch self {
        case .today: "sun.horizon"
        case .activity: "clock.arrow.trianglehead.counterclockwise.rotate.90"
        case .capture:
            #if os(macOS)
                "barcode.viewfinder"
            #else
                "camera.viewfinder"
            #endif
        case .photos: "photo.on.rectangle.angled"
        case .browse: "square.grid.2x2"
        case .search: "magnifyingglass"
        case .dev: "wrench.and.screwdriver"
        case .settings: "gearshape"
        case .graph: "point.3.connected.trianglepath.dotted"
        }
    }

    /// Numbered top-level destinations: the phone tabs, or the Mac Go menu in sidebar order. Dev
    /// (⌘0) and Settings (⌘,) have their own commands, so neither takes a number.
    package static var tabs: [AppSection] {
        #if os(iOS)
            [.today, .capture, .browse, .search]
        #else
            [.today, .activity, .capture, .photos, .search, .graph]
        #endif
    }
}

package extension EnvironmentValues {
    /// Written by the shells (iOS tabs, macOS sidebar) so a shortcut on one screen can move the
    /// top-level selection. Nil where there is no shell, which is what `#Preview` sees.
    @Entry var sectionSelection: Binding<AppSection>?
}

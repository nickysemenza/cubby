import CubbyKit
import SwiftUI

/// The typed navigation spine shared by the iOS tab stacks and the macOS split view.
package enum Route: Hashable, Codable {
    case activityList
    case auditHistory
    case spendingBreakdown
    case healthArchive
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
    /// Sunroom Hybrid design system kitchen sink, optionally focused on one layer (`cubby://ui`).
    case designSystem(layer: String? = nil)
    case settings
    /// The household calendar pushed on a stack (iPhone Library › Plan, Today's week strip, an
    /// entity calendar). On Mac and regular-width iPad it is a sidebar section instead.
    case calendar(CalendarRequest)
    /// Standalone Catalog home across the `ProductCategory` tree (Library › Inventory › Catalog).
    case catalogHome
}

/// What a link or entry point asked the calendar to show; every part is optional.
package struct CalendarRequest: Hashable, Codable {
    package var period: CalendarViewPeriod?
    package var date: String?
    /// An entity calendar (`meal.calendar`) locks its kinds to that entity.
    package var lockedKind: CalendarEntryKind?

    package init(period: CalendarViewPeriod? = nil, date: String? = nil, lockedKind: CalendarEntryKind? = nil)
    {
        self.period = period
        self.date = date
        self.lockedKind = lockedKind
    }
}

/// Stable iOS destinations. Their paths live on root sections so a deep link into a workflow
/// selects a visible tab without replacing another tab's navigation history.
package enum PhoneTab: String, CaseIterable, Identifiable {
    case today, library, photos, find, work, capture, settings, calendar

    package var id: String { rawValue }

    package var title: String {
        switch self {
        case .today: "Today"
        case .library: "Library"
        case .photos: "Photos"
        case .find: "Search"
        case .work: "Work"
        case .capture: "Capture"
        case .settings: "Settings"
        case .calendar: "Calendar"
        }
    }

    package var symbol: CubbyIcon {
        switch self {
        case .today: .today
        case .library: .grid
        case .photos: .photos
        case .find: .search
        case .work: .work
        case .capture: .camera
        case .settings: .settings
        case .calendar: .calendar
        }
    }

    /// The five Liquid Glass tabs on iPhone, in tab-bar order (Search carries the trailing search
    /// role). Capture opens from the toolbar, and Settings and Calendar are sidebar destinations.
    package static var primary: [PhoneTab] { [.today, .library, .photos, .work, .find] }

    /// UIKit validates selection before SwiftUI can push a sidebar destination on resize.
    /// The tab behind Capture can itself be a sidebar tab from the wider window.
    package func visibleSelection(behindCapture: PhoneTab, compact: Bool) -> PhoneTab {
        let selection = self == .capture ? behindCapture : self
        guard compact, !Self.primary.contains(selection) else { return selection }
        return Self.primary.contains(behindCapture) ? behindCapture : .today
    }

    package var rootSection: AppSection {
        switch self {
        case .today: .today
        case .library: .browse
        case .photos: .photos
        case .find: .search
        case .work: .activity
        case .capture: .capture
        case .settings: .settings
        case .calendar: .calendar
        }
    }
}

/// Top-level sections. iOS maps them into `PhoneTab`. On Mac, `browse` has no sidebar row of its
/// own: it holds the entity lists that the sidebar's manifest rows open.
package enum AppSection: String, CaseIterable, Identifiable, Codable {
    case today, activity, capture, photos, browse, search, graph, dev, settings, calendar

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
        case .calendar: "Calendar"
        }
    }

    package var symbol: CubbyIcon {
        switch self {
        case .today: .today
        case .activity: .history
        case .capture:
            #if os(macOS)
                .scanBarcode
            #else
                .scan
            #endif
        case .photos: .photos
        case .browse: .grid
        case .search: .search
        case .dev: .maintenance
        case .settings: .settings
        case .graph: .graph
        case .calendar: .calendar
        }
    }

    /// Numbered top-level destinations: the phone tabs, or the Mac Go menu in sidebar order. Dev
    /// (⌘0) and Settings (⌘,) have their own commands, so neither takes a number.
    package static var tabs: [AppSection] {
        #if os(iOS)
            [.today, .browse, .photos, .activity, .search]
        #else
            [.today, .activity, .capture, .photos, .search, .graph, .calendar]
        #endif
    }
}

package extension EnvironmentValues {
    /// Written by the shells (iOS tabs, macOS sidebar) so a shortcut on one screen can move the
    /// top-level selection. Nil where there is no shell, which is what `#Preview` sees.
    @Entry var sectionSelection: Binding<AppSection>?
}

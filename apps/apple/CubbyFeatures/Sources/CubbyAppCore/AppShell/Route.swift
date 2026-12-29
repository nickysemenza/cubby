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
    /// Photos library pushed inside Records on iPhone and iPad.
    case photos
    /// Embedded shared Explore web report pushed with optional saved-report query parameters.
    case explore(query: [String: String] = [:])
    /// Standalone Catalog home across the `ProductCategory` tree (Records › Inventory › Catalog).
    case catalogHome
    /// Rate and compare the Products of one category (Records › Inventory › Ratings).
    case productRatings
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
    case today, work, plan, records, explore, capture, settings

    package var id: String { rawValue }

    package var manifestRoot: SidebarManifest.Root? {
        switch self {
        case .today: .today
        case .work: .work
        case .plan: .plan
        case .records: .records
        case .explore: .explore
        case .capture, .settings: nil
        }
    }

    package var title: String {
        if let manifestRoot { return manifestRoot.label }
        switch self {
        case .capture: return "Capture"
        case .settings: return "Settings"
        default: return ""
        }
    }

    package var symbol: CubbyIcon {
        if let manifestRoot { return manifestRoot.icon }
        switch self {
        case .capture: return .camera
        case .settings: return .settings
        default: return .today
        }
    }

    /// The five Liquid Glass tabs on iPhone and iPad, in shared manifest order
    /// (`Today · Work · Plan · Records · Explore`). Search and Create live globally in the
    /// toolbar, Capture opens from the toolbar, and Settings is a sidebar-only destination on iPad.
    package static var primary: [PhoneTab] { [.today, .work, .plan, .records, .explore] }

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
        case .work: .activity
        case .plan: .calendar
        case .records: .browse
        case .explore: .explore
        case .capture: .capture
        case .settings: .settings
        }
    }
}

/// Top-level sections. iOS maps them into `PhoneTab`. On Mac, `browse` shows the Records list
/// chooser when `browseKey` is nil and the selected entity list when a record type is active.
package enum AppSection: String, CaseIterable, Identifiable, Codable {
    case today, activity, capture, photos, browse, search, graph, dev, settings, calendar, explore

    package var id: String { rawValue }

    package var manifestRoot: SidebarManifest.Root? {
        switch self {
        case .today: .today
        case .activity: .work
        case .calendar: .plan
        case .browse: .records
        case .explore: .explore
        case .capture, .photos, .search, .graph, .dev, .settings: nil
        }
    }

    package var title: String {
        if let manifestRoot { return manifestRoot.label }
        switch self {
        case .capture:
            // Mac has no camera: the same surface runs on typed codes and chosen photos.
            #if os(macOS)
                return "Scan & count"
            #else
                return "Camera"
            #endif
        case .photos: return "Photos"
        case .search: return "Search"
        case .dev: return "Dev"
        case .settings: return "Settings"
        case .graph: return "Graph"
        default: return ""
        }
    }

    package var symbol: CubbyIcon {
        if let manifestRoot { return manifestRoot.icon }
        switch self {
        case .capture:
            #if os(macOS)
                return .scanBarcode
            #else
                return .scan
            #endif
        case .photos: return .photos
        case .search: return .search
        case .dev: return .maintenance
        case .settings: return .settings
        case .graph: return .graph
        default: return .today
        }
    }

    /// Numbered top-level destinations across iPhone, iPad, and Mac, in shared manifest order
    /// (`Today · Work · Plan · Records · Explore`). Dev (⌘0) and Settings (⌘,) keep their own
    /// commands.
    package static var tabs: [AppSection] {
        SidebarManifest.Root.allCases.map(\.section)
    }
}

package extension SidebarManifest.Root {
    var section: AppSection {
        switch self {
        case .today: .today
        case .work: .activity
        case .plan: .calendar
        case .records: .browse
        case .explore: .explore
        }
    }
}

package extension EnvironmentValues {
    /// Written by the shells (iOS tabs, macOS sidebar) so a shortcut on one screen can move the
    /// top-level selection. Nil where there is no shell, which is what `#Preview` sees.
    @Entry var sectionSelection: Binding<AppSection>?
}

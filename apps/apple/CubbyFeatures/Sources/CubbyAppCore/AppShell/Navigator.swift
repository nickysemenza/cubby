import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Owns the top-level selection and one navigation path per section, so deep links, intents,
/// and Spotlight can move the app without knowing which shell (tabs or split view) is showing.
///
/// A link is consumed, not observed: applying it mutates the section and path once, so a
/// relaunch does not re-navigate.
@Observable
package final class Navigator {
    package var section: AppSection = .today
    package var paths: [AppSection: [Route]] = [:]
    package var selectedActivity: ActivitySelection?
    package var browseKey: EntityKey?
    package var selectedRecords: [AppSection: RecordSelection] = [:]

    package var phoneTab: PhoneTab {
        get {
            switch section {
            case .today: .today
            case .activity: .work
            case .capture: .capture
            case .photos: .photos
            case .browse, .graph: .library
            case .search, .dev: .find
            case .settings: .settings
            case .calendar: .calendar
            }
        }
        set { section = newValue.rootSection }
    }

    package func path(for tab: PhoneTab) -> Binding<[Route]> {
        path(for: tab.rootSection)
    }

    #if os(iOS)
        /// Sidebar-only Settings becomes a pushed screen when an iPad window narrows.
        package func adaptSettingsToCompactNavigation() {
            guard section == .settings else { return }
            paths[.today, default: []].append(contentsOf: [.settings] + paths[.settings, default: []])
            paths[.settings] = []
            section = .today
        }
    #endif

    #if os(iOS)
        /// The sidebar-only Calendar becomes a push when an iPad window narrows or a link opens
        /// it on iPhone: onto the tab it was opened from (Library when that has no stack of its
        /// own), keeping what it was asked to show.
        package func adaptCalendarToCompactNavigation(from previous: AppSection = .browse) {
            guard section == .calendar else { return }
            section = previous
            if !PhoneTab.primary.contains(phoneTab) { section = .browse }
            paths[phoneTab.rootSection, default: []].append(.calendar(pendingCalendar ?? CalendarRequest()))
            pendingCalendar = nil
        }
    #endif

    /// What the next calendar shown should jump to; the calendar section takes it once.
    package var pendingCalendar: CalendarRequest?

    /// Opens the calendar: its own section on Mac and in a regular-width iPad sidebar, and a push
    /// on Library on iPhone (`adaptCalendarToCompactNavigation`).
    package func openCalendar(_ request: CalendarRequest = CalendarRequest()) {
        pendingCalendar = request
        section = .calendar
    }

    package func takeCalendarRequest() -> CalendarRequest? {
        defer { pendingCalendar = nil }
        return pendingCalendar
    }

    package func openGraph(root: EntityRef? = nil) {
        #if os(macOS)
            section = .graph
            paths[.graph] = root.map { [.graph($0)] } ?? []
        #else
            paths[phoneTab.rootSection, default: []].append(.graph(root))
        #endif
    }

    package var macDestination: SidebarDestination {
        get {
            if section == .browse, let browseKey { return .entity(browseKey) }
            return .section(section)
        }
        set {
            guard newValue != macDestination else { return }
            switch newValue {
            case .section(let section):
                self.section = section
                if section == .browse {
                    browseKey = nil
                    selectedRecords[.browse] = nil
                    paths[.browse] = []
                }
            case .entity(let key):
                section = .browse
                if browseKey != key { selectedRecords[.browse] = nil }
                if browseKey != key { paths[.browse] = [] }
                browseKey = key
            }
        }
    }

    package func selectRecord(_ record: RecordSelection?, in section: AppSection) {
        selectedRecords[section] = record
        paths[section] = []
    }

    package enum RecordOrigin {
        case column(AppSection, compactDestination: Binding<RecordSelection?>)
        case stack(Binding<RecordSelection?>)
    }

    package func open(_ record: RecordSelection, from origin: RecordOrigin) {
        switch origin {
        case .column(let section, let destination):
            #if os(macOS)
                selectRecord(record, in: section)
            #else
                destination.wrappedValue = record
            #endif
        case .stack(let destination):
            // SwiftUI owns this destination, including when its stack is inside a sheet.
            destination.wrappedValue = record
        }
    }

    package func openRecord(_ record: RecordSelection) {
        #if os(macOS)
            if section == .browse || section == .search {
                if selectedRecords[section] == nil && paths[section, default: []].isEmpty {
                    selectRecord(record, in: section)
                } else {
                    paths[section, default: []].append(.entityDetail(record.key, id: record.id))
                }
            } else {
                paths[section, default: []].append(.entityDetail(record.key, id: record.id))
            }
        #else
            paths[phoneTab.rootSection, default: []].append(.entityDetail(record.key, id: record.id))
        #endif
    }

    /// Pushes `route` on the visible stack: a row's context-menu target that is not a record.
    package func push(_ route: Route) {
        #if os(macOS)
            paths[section, default: []].append(route)
        #else
            paths[phoneTab.rootSection, default: []].append(route)
        #endif
    }

    /// Replaces a detail whose mutation coalesced it into another record, so Back never exposes
    /// the deleted source. macOS can host the current detail in the split selection or a push.
    package func replaceCurrentRecord(with record: RecordSelection) {
        #if os(macOS)
            if (section == .browse || section == .search),
                (paths[section] ?? []).isEmpty
            {
                selectedRecords[section] = record
                return
            }
        #endif
        #if os(iOS)
            let pathSection = phoneTab.rootSection
        #else
            let pathSection = section
        #endif
        var path = paths[pathSection] ?? []
        if path.last != nil {
            path[path.index(before: path.endIndex)] = .entityDetail(record.key, id: record.id)
        } else {
            path.append(.entityDetail(record.key, id: record.id))
        }
        paths[pathSection] = path
    }

    /// Takes a record's screen off the visible stack, or clears it from the Mac detail column.
    package func closeRecord(_ record: RecordSelection) {
        #if os(iOS)
            let stack = phoneTab.rootSection
        #else
            let stack = section
        #endif
        let route = Route.entityDetail(record.key, id: record.id)
        if let index = paths[stack]?.lastIndex(of: route) {
            paths[stack]?.remove(at: index)
        } else if selectedRecords[stack] == record {
            selectedRecords[stack] = nil
        }
    }

    /// What a link, intent or control asked Camera to show; `CameraView` takes it once its
    /// locations have loaded.
    package var pendingCamera: CameraRequest?
    /// A code found while looking something up elsewhere (Search's scan sheet), destined for the
    /// sweep's manual-entry field. `CameraView` only ever loads this into the text field — it
    /// never submits it, so stock never changes without an explicit tap.
    package var pendingCaptureCode: String?
    /// A query typed or spoken elsewhere (an intent's fallback), for `SearchView` to prefill.
    package var pendingSearchQuery: String?
    /// Bumped by `CubbyCommands`' ⌘F so `SearchView` can pull keyboard focus to its search field
    /// without this class needing a `FocusState` of its own (see that view's `.searchFocused`).
    package var focusSearchRequest = 0
    /// Set by a `cli-auth` link; the confirmation dialog takes it once the user answers.
    package var pendingCliAuth: CliAuthRequest?
    /// Set by a Browser Companion link or notification. The Mac shell opens its Settings window on
    /// the Browser pane and iOS presents the pane as a sheet; the pane takes the request once.
    package var pendingBrowserCompanion: BrowserCompanionRequest?
    /// Set the first time a deep link, Spotlight continuation, or Handoff activity opens a
    /// destination this launch. `RootSplitView`'s persisted-section restore checks this so a link
    /// that arrives either before or after the restore still wins — see that view's doc comment.
    package private(set) var launchLinkApplied = false

    /// Window-owned scene storage keeps this snapshot separate from other windows and sessions.
    package struct Restoration: Codable, Equatable {
        package var browseKey: EntityKey?
        package var paths: [AppSection: [Route]]
        package var selectedRecords: [AppSection: RecordSelection]
        package var selectedActivity: ActivitySelection?
    }

    package var restoration: Restoration {
        Restoration(
            browseKey: browseKey, paths: paths, selectedRecords: selectedRecords,
            selectedActivity: selectedActivity)
    }

    package func restore(section storedSection: String, navigation data: Data?) {
        guard !launchLinkApplied else { return }
        if let section = AppSection(rawValue: storedSection) {
            #if os(macOS)
                // Mac Settings is its own window; an older build may have stored it as a section.
                if section != .settings { self.section = section }
            #else
                self.section = section
            #endif
        }
        guard let data, let saved = try? JSONDecoder().decode(Restoration.self, from: data) else { return }
        browseKey = saved.browseKey
        paths = saved.paths
        selectedRecords = saved.selectedRecords
        selectedActivity = saved.selectedActivity
    }

    /// Initial selection fills the Mac detail without replacing a restored or linked record.
    package func selectFirstRecordIfNeeded(_ records: [RecordSelection], in section: AppSection) {
        guard selectedRecords[section] == nil, let first = records.first else { return }
        selectedRecords[section] = first
    }

    package func path(for section: AppSection) -> Binding<[Route]> {
        Binding(
            get: { self.paths[section] ?? [] },
            set: { self.paths[section] = $0 }
        )
    }

    package func open(_ link: CubbyLink) {
        launchLinkApplied = true
        switch link {
        case .entity(let key, let id):
            section = .browse
            #if os(macOS)
                browseKey = key.nativeActions.contains(.list) ? key : nil
                selectRecord(RecordSelection(key: key, id: id), in: .browse)
            #else
                paths[.browse] = [.entityDetail(key, id: id)]
            #endif
        case .capture(let location):
            // Unscoped, Camera keeps its last mode; a location asks for a sweep there.
            openCamera(mode: location == nil ? nil : .count, location: location, count: .sweep)
        case .audit(let location):
            openCamera(mode: .count, location: location)
        case .camera(let mode, let location):
            openCamera(mode: mode, location: location)
        case .photos:
            section = .photos
            paths[.photos] = []
        case .identify:
            openCamera(mode: .identify)
        case .today:
            section = .today
            paths[.today] = []
        case .calendar(let period, let date):
            openCalendar(CalendarRequest(period: period, date: date))
        case .search:
            section = .search
            paths[.search] = []
        case .dev:
            openDev()
        case .designSystem(let layer):
            openDesignSystem(layer: layer)
        case .activity(let run):
            openActivity(run.map { .serverRun($0) })
        case .localActivity(let id):
            openActivity(.localActivity(id))
        case .cliAuth(let port, let nonce):
            // Not navigation: the confirmation dialog in `RootView` takes this once answered.
            pendingCliAuth = CliAuthRequest(port: port, nonce: nonce)
        case .browserSettings:
            pendingBrowserCompanion = BrowserCompanionRequest()
        }
    }

    /// Pushes Dev onto whatever section is currently showing on iOS, where it has no tab of its
    /// own (`AppSection.tabs` excludes it there); on macOS, where it is a sidebar row,
    /// selects it directly instead.
    package func openDev() {
        #if os(iOS)
            paths[phoneTab.rootSection, default: []].append(.dev)
        #else
            section = .dev
            paths[.dev] = []
        #endif
    }

    /// Opens the Design System kitchen sink on the active iOS tab stack, or inside the main Mac
    /// window's Dev stack (where detail collapses so the kitchen sink takes the full width).
    package func openDesignSystem(layer: String? = nil) {
        #if os(iOS)
            // Copy out and write back once: indexing `paths[root]` inside its own mutation is an
            // exclusivity conflict on the observed property.
            let root = phoneTab.rootSection
            var path = paths[root] ?? []
            if case .designSystem = path.last {
                path[path.index(before: path.endIndex)] = .designSystem(layer: layer)
            } else {
                path.append(.designSystem(layer: layer))
            }
            paths[root] = path
        #else
            section = .dev
            paths[.dev] = [.designSystem(layer: layer)]
        #endif
    }

    /// Opens a `BackgroundActivity`'s destination: a server run deep-links into Activity's list, a
    /// device-local activity opens its own detail, and `.photos` moves to the Photos tab. `nil` —
    /// no specific activity, or several running at once with no single target — lands on the
    /// Activity list itself, same as `.serverRun`/`.localActivity` with an empty path.
    package func openActivity(_ link: BackgroundActivity.Link?) {
        switch link {
        case .serverRun(let id):
            section = .activity
            selectedActivity = .serverRun(id)
            paths[.activity] = []
        case .localActivity(let id):
            section = .activity
            selectedActivity = .localActivity(id)
            paths[.activity] = []
        case .photos:
            open(.photos)
        case nil, .activity:
            section = .activity
            selectedActivity = nil
            paths[.activity] = []
        }
    }

    /// A photo Run's review leads its Run detail, so this opens the Run under Activity.
    package func openPhotoReview(runID: String) {
        selectedActivity = nil
        section = .activity
        paths[.activity] = [.entityDetail(.run, id: runID)]
    }

    /// Opens Camera at its root. `mode` nil keeps the last mode. Count opens the recount for
    /// `location` (resuming its saved walk) unless `count` says sweep; neither writes until the
    /// member acts inside the panel.
    package func openCamera(mode: CameraMode?, location: LocationCode? = nil, count: CountWrite = .recount) {
        launchLinkApplied = true
        section = .capture
        paths[.capture] = []
        pendingCamera = CameraRequest(mode: mode, count: mode == .count ? count : nil, location: location)
    }

    /// Opens an entity on top of the section the user is already in, so a result found from the
    /// Search tab reads as a push there rather than a jump to Browse. Non-entity links (capture,
    /// audit, today, search) still move sections.
    package func openInPlace(_ link: CubbyLink) {
        if case .entity(let key, let id) = link {
            openRecord(RecordSelection(key: key, id: id))
        } else {
            open(link)
        }
    }

    package func takeCameraRequest() -> CameraRequest? {
        defer { pendingCamera = nil }
        return pendingCamera
    }

    package func takeCaptureCode() -> String? {
        defer { pendingCaptureCode = nil }
        return pendingCaptureCode
    }

    package func takeSearchQuery() -> String? {
        defer { pendingSearchQuery = nil }
        return pendingSearchQuery
    }
}

/// One request to show Browser Companion settings. A fresh `token` makes a repeated link a new request.
package struct BrowserCompanionRequest: Hashable, Identifiable {
    package let token = UUID()
    package var id: UUID { token }

    package init() {}
}

/// One request to show Camera: the mode (nil keeps the current one), Count's write mode, and
/// the location the pill should hold.
package struct CameraRequest: Hashable {
    package var mode: CameraMode?
    package var count: CountWrite?
    package var location: LocationCode?
}

package enum ActivitySelection: Hashable, Identifiable, Codable {
    case serverRun(String)
    case localActivity(String)

    package var id: String {
        switch self {
        case .serverRun(let id): "server:\(id)"
        case .localActivity(let id): "local:\(id)"
        }
    }
}

package struct RecordSelection: Hashable, Codable {
    /// The macOS record window group (`RecordWindowScene`): one window per selection.
    package static let windowID = "record"
    package let key: EntityKey
    package let id: String

    package init(key: EntityKey, id: String) {
        self.key = key
        self.id = id
    }
}

package enum SidebarDestination: Hashable {
    case section(AppSection)
    case entity(EntityKey)
}

// Shared rows without a native screen remain browser actions, outside List selection.
package extension SidebarManifest.Destination {
    var nativeDestination: SidebarDestination? {
        if let entity, EntityCatalog.browsable.contains(where: { $0.key == entity }),
            entity.nativeActions.contains(.list)
        {
            return .entity(entity)
        }
        switch route {
        case "/": return .section(.today)
        case "/work": return .section(.activity)
        case "/graph": return .section(.graph)
        case "/calendar": return .section(.calendar)
        default: return nil
        }
    }

    var webTarget: WebHandoff.Target { .route(path: route) }
}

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
    package var section: AppSection = .today { didSet { followSidebarRoot() } }
    /// The root whose links the Mac sidebar shows in full. It follows the open destination; a
    /// device tool (Photos, Search) belongs to no root and leaves the last one open, so rows do
    /// not move.
    package private(set) var sidebarRoot: SidebarManifest.Root = .today
    package var paths: [AppSection: [Route]] = [:]
    package var selectedActivity: ActivitySelection?
    package var browseKey: EntityKey? { didSet { followSidebarRoot() } }
    package var selectedRecords: [AppSection: RecordSelection] = [:]
    /// Global Search sheet presentation on iOS (on Mac, `.search` is its own split-view section).
    package var showsSearch = false
    /// Global Create sheet presentation across roots on iPhone, iPad, and Mac.
    package var creatingRecord: NewRecordRequest?
    /// The non-capture section behind Camera so closing Capture or launching Search from Capture
    /// returns to the prior root.
    @ObservationIgnored private var sectionBeforeCapture: AppSection = .today

    package var phoneTab: PhoneTab {
        get {
            switch section {
            case .today, .search, .dev: .today
            case .activity: .work
            case .calendar: .plan
            case .browse, .photos, .graph: .records
            case .explore: .explore
            case .capture: .capture
            case .settings: .settings
            }
        }
        set {
            if newValue != .capture { sectionBeforeCapture = newValue.rootSection }
            section = newValue.rootSection
        }
    }

    package func path(for tab: PhoneTab) -> Binding<[Route]> {
        path(for: tab.rootSection)
    }

    #if os(iOS)
        package var wardrobeSession: WardrobeSession?

        /// Each entry starts a fresh Closet session while the regular tabs keep their paths.
        package func openWardrobe() {
            showsSearch = false
            if section == .capture { section = sectionBeforeCapture }
            wardrobeSession = WardrobeSession()
        }

        /// Sidebar-only Settings becomes a pushed screen when an iPad window narrows.
        package func adaptSettingsToCompactNavigation() {
            guard section == .settings else { return }
            paths[.today, default: []].append(contentsOf: [.settings] + paths[.settings, default: []])
            paths[.settings] = []
            section = .today
        }

        /// Plan (`CalendarScreen`) has no outer NavigationStack so its floating iPad day card can
        /// own a stack of its own; routes pushed from Plan open on Records instead.
        private func iOSStackSection(fallback: AppSection = .browse) -> AppSection {
            let root = phoneTab.rootSection
            guard root != .calendar, root != .capture else {
                section = fallback
                return fallback
            }
            return root
        }
    #endif

    /// What the next calendar shown should jump to; the Plan calendar takes it once.
    package var pendingCalendar: CalendarRequest?

    /// Opens Plan's shared calendar on iPhone, iPad, and Mac, optionally on a period and day.
    package func openCalendar(_ request: CalendarRequest = CalendarRequest()) {
        #if os(iOS)
            showsSearch = false
        #endif
        pendingCalendar = request
        section = .calendar
    }

    package func takeCalendarRequest() -> CalendarRequest? {
        defer { pendingCalendar = nil }
        return pendingCalendar
    }

    /// Saved-report request for Explore; `ExploreWorkspaceView` takes it once. Each request gets a
    /// fresh token so reopening the same link after editing the report reloads it.
    package var pendingExplore: ExploreRequest?

    package func openExplore(query: [String: String]? = nil) {
        #if os(iOS)
            showsSearch = false
        #endif
        if let query {
            pendingExplore = ExploreRequest(query: query)
        }
        section = .explore
        paths[.explore] = []
    }

    package func takeExploreRequest() -> ExploreRequest? {
        defer { pendingExplore = nil }
        return pendingExplore
    }

    /// Opens global Search from any root: a sheet on iPhone and iPad, or the Search browser on Mac.
    package func openSearch(query: String? = nil) {
        if let query { pendingSearchQuery = query }
        focusSearchRequest += 1
        #if os(iOS)
            if section == .capture { section = sectionBeforeCapture }
            showsSearch = true
        #else
            section = .search
            paths[.search] = []
        #endif
    }

    /// Opens a native entity list: directly in the Mac split browser, or pushed in Records on iOS.
    package func openEntityList(
        _ key: EntityKey, filters: EntityFilterState = EntityFilterState(), savedView: String? = nil
    ) {
        #if os(macOS)
            if filters.isEmpty, savedView == nil {
                macDestination = .entity(key)
            } else {
                section = .browse
                browseKey = key
                paths[.browse] = [.entityList(key, filters: filters, savedView: savedView)]
            }
        #else
            if key == .inventory, savedView == "wardrobe", filters.isEmpty {
                openWardrobe()
                return
            }
            showsSearch = false
            section = .browse
            paths[.browse] = [.entityList(key, filters: filters, savedView: savedView)]
        #endif
    }

    package func openGraph(root: EntityRef? = nil) {
        #if os(macOS)
            section = .graph
            paths[.graph] = root.map { [.graph($0)] } ?? []
        #else
            showsSearch = false
            let stack = iOSStackSection(fallback: .browse)
            paths[stack, default: []].append(.graph(root))
        #endif
    }

    package var macDestination: SidebarDestination {
        get {
            if section == .browse, let browseKey { return .entity(browseKey) }
            if section == .activity, case .workResearch = paths[.activity]?.first { return .workResearch }
            return .section(section)
        }
        set {
            guard newValue != macDestination else { return }
            switch newValue {
            case .workResearch:
                openResearch()
            case .section(let section):
                self.section = section
                if section == .activity { paths[.activity] = [] }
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

    private func followSidebarRoot() {
        guard let root = macDestination.manifestRoot, root != sidebarRoot else { return }
        sidebarRoot = root
    }

    /// The links the Mac sidebar nests under `root`: its always-visible ones, plus the rest while
    /// it is the open root. An open list without a link of its own (Locations) joins them last, so
    /// the sidebar always marks the list on screen.
    package func sidebarLinks(in root: SidebarManifest.Root) -> [SidebarManifest.Destination] {
        guard root == sidebarRoot else { return root.visibleLinks }
        let links = root.links
        let open = macDestination
        guard case .entity = open, !links.contains(where: { $0.nativeDestination == open }),
            let current = SidebarManifest.sections.lazy.flatMap(\.destinations)
                .first(where: { $0.nativeDestination == open })
        else { return links }
        return links + [current]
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
            showsSearch = false
            let stack = iOSStackSection(fallback: .browse)
            paths[stack, default: []].append(.entityDetail(record.key, id: record.id))
        #endif
    }

    /// Pushes `route` on the visible stack: a row's context-menu target that is not a record.
    package func push(_ route: Route) {
        #if os(macOS)
            paths[section, default: []].append(route)
        #else
            if case .entityList(.inventory, let filters, "wardrobe") = route, filters.isEmpty {
                openWardrobe()
                return
            }
            showsSearch = false
            let stack = iOSStackSection(fallback: .browse)
            paths[stack, default: []].append(route)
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
    /// `version` lets a navigation consolidation reset obsolete transient restored paths once while
    /// preserving durable saved views and valid selection state.
    package struct Restoration: Codable, Equatable {
        package static let currentVersion = 2

        package var version: Int
        package var browseKey: EntityKey?
        package var paths: [AppSection: [Route]]
        package var selectedRecords: [AppSection: RecordSelection]
        package var selectedActivity: ActivitySelection?

        package init(
            version: Int = Self.currentVersion,
            browseKey: EntityKey?,
            paths: [AppSection: [Route]],
            selectedRecords: [AppSection: RecordSelection],
            selectedActivity: ActivitySelection?
        ) {
            self.version = version
            self.browseKey = browseKey
            self.paths = paths
            self.selectedRecords = selectedRecords
            self.selectedActivity = selectedActivity
        }

        private enum CodingKeys: String, CodingKey {
            case version, browseKey, paths, selectedRecords, selectedActivity
        }

        package init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            version = try container.decodeIfPresent(Int.self, forKey: .version) ?? 1
            browseKey = try container.decodeIfPresent(EntityKey.self, forKey: .browseKey)
            paths = try container.decodeIfPresent([AppSection: [Route]].self, forKey: .paths) ?? [:]
            selectedRecords =
                try container.decodeIfPresent([AppSection: RecordSelection].self, forKey: .selectedRecords)
                ?? [:]
            selectedActivity = try container.decodeIfPresent(
                ActivitySelection.self, forKey: .selectedActivity)
        }
    }

    package var restoration: Restoration {
        Restoration(
            browseKey: browseKey, paths: paths, selectedRecords: selectedRecords,
            selectedActivity: selectedActivity)
    }

    package func restore(section storedSection: String, navigation data: Data?) {
        guard !launchLinkApplied else { return }
        #if !os(macOS)
            // Photos moved into Records. Keep any restored saved views behind it.
            defer {
                if storedSection == AppSection.photos.rawValue, paths[.browse]?.last != .photos {
                    paths[.browse, default: []].append(.photos)
                }
            }
        #endif
        if let stored = AppSection(rawValue: storedSection) {
            #if os(macOS)
                // Mac Settings is its own window; an older build may have stored it as a section.
                if stored != .settings { self.section = stored }
            #else
                switch stored {
                case .photos:
                    self.section = .browse
                case .search:
                    self.section = .today
                default:
                    self.section = stored
                }
            #endif
        }
        guard let data, let saved = try? JSONDecoder().decode(Restoration.self, from: data) else {
            return
        }
        if saved.version < Restoration.currentVersion {
            // Reset obsolete transient restored paths once across the navigation consolidation;
            // keep durable saved-view list routes and valid selection context.
            browseKey = saved.browseKey.flatMap { key in
                EntityCatalog.browsable.contains(where: { $0.key == key })
                    && key.nativeActions.contains(.list)
                    ? key : nil
            }
            var migratedPaths: [AppSection: [Route]] = [:]
            let preservedSavedViews = saved.paths.values.flatMap { $0 }.filter { route in
                if case .entityList(_, _, let savedView) = route { return savedView != nil }
                return false
            }
            if !preservedSavedViews.isEmpty {
                migratedPaths[.browse] = preservedSavedViews
            }
            paths = migratedPaths
            selectedRecords = saved.selectedRecords.filter { $0.key == .browse || $0.key == .search }
            selectedActivity = saved.selectedActivity
            return
        }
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
        #if os(iOS)
            if link != .wardrobe { wardrobeSession = nil }
        #endif
        switch link {
        case .entity(let key, let id):
            #if os(iOS)
                showsSearch = false
            #endif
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
            #if os(iOS)
                showsSearch = false
                section = .browse
                paths[.browse] = [.photos]
            #else
                section = .photos
                paths[.photos] = []
            #endif
        case .identify:
            openCamera(mode: .identify)
        case .today:
            #if os(iOS)
                showsSearch = false
            #endif
            section = .today
            paths[.today] = []
        case .wardrobe:
            #if os(iOS)
                openWardrobe()
            #else
                openEntityList(.inventory, savedView: "wardrobe")
            #endif
        case .calendar(let period, let date):
            openCalendar(CalendarRequest(period: period, date: date))
        case .explore(let query):
            openExplore(query: query)
        case .search:
            openSearch()
        case .dev:
            openDev()
        case .designSystem(let layer):
            openDesignSystem(layer: layer)
        case .activity(let run):
            openActivity(run.map { .serverRun($0) })
        case .workResearch(let entity):
            openResearch(entity: entity)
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
            showsSearch = false
            let stack = iOSStackSection(fallback: .today)
            paths[stack, default: []].append(.dev)
        #else
            section = .dev
            paths[.dev] = []
        #endif
    }

    /// Opens the Design System kitchen sink on the active iOS tab stack, or inside the main Mac
    /// window's Dev stack (where detail collapses so the kitchen sink takes the full width).
    package func openDesignSystem(layer: String? = nil) {
        #if os(iOS)
            showsSearch = false
            // Copy out and write back once: indexing `paths[root]` inside its own mutation is an
            // exclusivity conflict on the observed property.
            let root = iOSStackSection(fallback: .today)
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

    package func openResearch(entity: EntityKey? = nil) {
        #if os(iOS)
            showsSearch = false
        #endif
        section = .activity
        selectedActivity = nil
        paths[.activity] = [.workResearch(entity: entity)]
    }

    /// Opens a `BackgroundActivity`'s destination: a server run deep-links into Activity's list, a
    /// device-local activity opens its own detail, and `.photos` opens Photos (first in Records on
    /// iOS, Photos section on Mac). `nil` — no specific activity, or several running at once with
    /// no single target — lands on Work itself, same as `.serverRun`/`.localActivity` with an empty
    /// path.
    package func openActivity(_ link: BackgroundActivity.Link?) {
        #if os(iOS)
            showsSearch = false
        #endif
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

    /// Opens Camera at its root. `mode` nil keeps the last mode. Count opens the recount for
    /// `location` (resuming its saved walk) unless `count` says sweep; neither writes until the
    /// member acts inside the panel.
    package func openCamera(mode: CameraMode?, location: LocationCode? = nil, count: CountWrite = .recount) {
        launchLinkApplied = true
        #if os(iOS)
            showsSearch = false
            if section != .capture { sectionBeforeCapture = section }
        #endif
        section = .capture
        paths[.capture] = []
        pendingCamera = CameraRequest(mode: mode, count: mode == .count ? count : nil, location: location)
    }

    /// Opens an entity on top of the section the user is already in, so a result found from Search
    /// lands on the active stack (or Records when coming from Plan). Non-entity links (capture,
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

/// One request to open Explore to a specific query. A fresh `token` makes reopening the same link
/// after editing the report in the web view force a fresh load.
package struct ExploreRequest: Hashable {
    package let token = UUID()
    package var query: [String: String]

    package init(query: [String: String] = [:]) {
        self.query = query
    }
}

/// One request to show Browser Companion settings. A fresh ID distinguishes repeated links.
package struct BrowserCompanionRequest: Hashable, Identifiable {
    package let id = UUID()
}

#if os(iOS)
    package struct WardrobeSession: Identifiable {
        package let id = UUID()
    }
#endif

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
    case workResearch

    /// The root that owns this destination, or nil for a device tool. A list no root claims (Runs)
    /// belongs to Records, whose chooser names every list.
    package var manifestRoot: SidebarManifest.Root? {
        switch self {
        case .section(let section): section.manifestRoot
        case .workResearch: .work
        case .entity(let key):
            SidebarManifest.sections.lazy.flatMap(\.destinations).first { $0.entity == key }?.root
                ?? .records
        }
    }
}

package extension SidebarManifest.Root {
    /// Every link this root nests on desktop, its always-visible ones first. The link that opens
    /// the root itself (Plan's Calendar) is left out: two rows would share one selection.
    var links: [SidebarManifest.Destination] {
        SidebarManifest.context(in: self).filter { !opensWith($0) }
    }

    /// The links the sidebar shows whichever root is open.
    var visibleLinks: [SidebarManifest.Destination] {
        SidebarManifest.visible(in: self).filter { !opensWith($0) }
    }

    private func opensWith(_ destination: SidebarManifest.Destination) -> Bool {
        destination.nativeDestination == .section(section)
    }
}

// Shared rows without a native screen remain browser actions, outside List selection.
package extension SidebarManifest.Destination {
    var nativeDestination: SidebarDestination? {
        // A route with a query opens one view of its page, which the plain native screen is not.
        guard query.isEmpty else { return nil }
        if let entity, EntityCatalog.browsable.contains(where: { $0.key == entity }),
            entity.nativeActions.contains(.list)
        {
            return .entity(entity)
        }
        switch id {
        case .today: return .section(.today)
        case .work: return .section(.activity)
        case .calendar: return .section(.calendar)
        case .explore: return .section(.explore)
        case .graph: return .section(.graph)
        default: return nil
        }
    }

    var webTarget: WebHandoff.Target { .route(path: route, query: query) }

    /// Matches the destination's label, declared search aliases, or entity plural name.
    func matchesSearch(_ needle: String) -> Bool {
        let trimmed = needle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }
        if label.localizedCaseInsensitiveContains(trimmed) { return true }
        if aliases.contains(where: { $0.localizedCaseInsensitiveContains(trimmed) }) { return true }
        if let entity, EntityCatalog[entity].plural.localizedCaseInsensitiveContains(trimmed) {
            return true
        }
        return false
    }
}

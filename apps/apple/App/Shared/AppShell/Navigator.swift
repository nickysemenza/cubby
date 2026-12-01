import CubbyKit
import SwiftUI

/// Owns the top-level selection and one navigation path per section, so deep links, intents,
/// and Spotlight can move the app without knowing which shell (tabs or split view) is showing.
///
/// A link is consumed, not observed: applying it mutates the section and path once, so a
/// relaunch does not re-navigate.
@Observable
final class Navigator {
    var section: AppSection = .today
    var paths: [AppSection: [Route]] = [:]
    var selectedActivity: ActivitySelection?
    var browseKey: EntityKey?
    var selectedRecords: [AppSection: RecordSelection] = [:]

    var phoneTab: PhoneTab {
        get {
            switch section {
            case .today, .activity: .work
            case .capture: .capture
            case .photos, .browse, .graph: .library
            case .search, .dev: .find
            case .settings: .settings
            }
        }
        set { section = newValue.rootSection }
    }

    func path(for tab: PhoneTab) -> Binding<[Route]> {
        path(for: tab.rootSection)
    }

    #if os(iOS)
        /// Sidebar-only Settings becomes a pushed screen when an iPad window narrows.
        func adaptSettingsToCompactNavigation() {
            guard section == .settings else { return }
            paths[.today, default: []].append(contentsOf: [.settings] + paths[.settings, default: []])
            paths[.settings] = []
            section = .today
        }
    #endif

    func openGraph(root: EntityRef? = nil) {
        #if os(macOS)
            section = .graph
            paths[.graph] = root.map { [.graph($0)] } ?? []
        #else
            paths[phoneTab.rootSection, default: []].append(.graph(root))
        #endif
    }

    var macDestination: SidebarDestination {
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

    func selectRecord(_ record: RecordSelection?, in section: AppSection) {
        selectedRecords[section] = record
        paths[section] = []
    }

    enum RecordOrigin {
        case column(AppSection, compactDestination: Binding<RecordSelection?>)
        case stack(Binding<RecordSelection?>)
    }

    func open(_ record: RecordSelection, from origin: RecordOrigin) {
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

    func openRecord(_ record: RecordSelection) {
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
    func push(_ route: Route) {
        #if os(macOS)
            paths[section, default: []].append(route)
        #else
            paths[phoneTab.rootSection, default: []].append(route)
        #endif
    }

    /// Replaces a detail whose mutation coalesced it into another record, so Back never exposes
    /// the deleted source. macOS can host the current detail in the split selection or a push.
    func replaceCurrentRecord(with record: RecordSelection) {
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
    /// What a link, intent or control asked Camera to show; `CameraView` takes it once its
    /// locations have loaded.
    var pendingCamera: CameraRequest?
    /// A code found while looking something up elsewhere (Search's scan sheet), destined for the
    /// sweep's manual-entry field. `CameraView` only ever loads this into the text field — it
    /// never submits it, so stock never changes without an explicit tap.
    var pendingCaptureCode: String?
    /// A query typed or spoken elsewhere (an intent's fallback), for `SearchView` to prefill.
    var pendingSearchQuery: String?
    /// Bumped by `CubbyCommands`' ⌘F so `SearchView` can pull keyboard focus to its search field
    /// without this class needing a `FocusState` of its own (see that view's `.searchFocused`).
    var focusSearchRequest = 0
    /// Set by a `cli-auth` link; the confirmation dialog takes it once the user answers.
    var pendingCliAuth: CliAuthRequest?
    /// Set the first time a deep link, Spotlight continuation, or Handoff activity opens a
    /// destination this launch. `RootSplitView`'s persisted-section restore checks this so a link
    /// that arrives either before or after the restore still wins — see that view's doc comment.
    private(set) var launchLinkApplied = false

    /// Window-owned scene storage keeps this snapshot separate from other windows and sessions.
    struct Restoration: Codable, Equatable {
        var browseKey: EntityKey?
        var paths: [AppSection: [Route]]
        var selectedRecords: [AppSection: RecordSelection]
        var selectedActivity: ActivitySelection?
    }

    var restoration: Restoration {
        Restoration(
            browseKey: browseKey, paths: paths, selectedRecords: selectedRecords,
            selectedActivity: selectedActivity)
    }

    func restore(section storedSection: String, navigation data: Data?) {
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
    func selectFirstRecordIfNeeded(_ records: [RecordSelection], in section: AppSection) {
        guard selectedRecords[section] == nil, let first = records.first else { return }
        selectedRecords[section] = first
    }

    func path(for section: AppSection) -> Binding<[Route]> {
        Binding(
            get: { self.paths[section] ?? [] },
            set: { self.paths[section] = $0 }
        )
    }

    func open(_ link: CubbyLink) {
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
            #if os(iOS)
                paths[.browse] = [.photosLibrary]
            #endif
        case .identify:
            openCamera(mode: .identify)
        case .today:
            section = .today
            paths[.today] = []
        case .search:
            section = .search
            paths[.search] = []
        case .dev:
            openDev()
        case .activity(let run):
            openActivity(run.map { .serverRun($0) })
        case .localActivity(let id):
            openActivity(.localActivity(id))
        case .cliAuth(let port, let nonce):
            // Not navigation: the confirmation dialog in `RootView` takes this once answered.
            pendingCliAuth = CliAuthRequest(port: port, nonce: nonce)
        }
    }

    /// Pushes Dev onto whatever section is currently showing on iOS, where it has no tab of its
    /// own (`AppSection.tabs` excludes it there); on macOS, where it is a sidebar row,
    /// selects it directly instead.
    func openDev() {
        #if os(iOS)
            paths[phoneTab.rootSection, default: []].append(.dev)
        #else
            section = .dev
            paths[.dev] = []
        #endif
    }

    /// Opens a `BackgroundActivity`'s destination: a server run deep-links into Activity's list, a
    /// device-local activity opens its own detail, and `.photos` moves to the Photos tab. `nil` —
    /// no specific activity, or several running at once with no single target — lands on the
    /// Activity list itself, same as `.serverRun`/`.localActivity` with an empty path.
    func openActivity(_ link: BackgroundActivity.Link?) {
        switch link {
        case .serverRun(let id):
            section = .activity
            selectedActivity = .serverRun(id)
            #if os(iOS)
                paths[.today] = [.activityList]
            #else
                paths[.activity] = []
            #endif
        case .localActivity(let id):
            section = .activity
            selectedActivity = .localActivity(id)
            #if os(iOS)
                paths[.today] = [.activityList]
            #else
                paths[.activity] = []
            #endif
        case .photos:
            open(.photos)
        case nil, .activity:
            section = .activity
            selectedActivity = nil
            #if os(iOS)
                paths[.today] = [.activityList]
            #else
                paths[.activity] = []
            #endif
        }
    }

    /// A photo Run's review leads its Run detail, so this opens the Run under Activity.
    func openPhotoReview(runID: String) {
        selectedActivity = nil
        #if os(iOS)
            section = .activity
            paths[.today] = [.activityList, .entityDetail(.run, id: runID)]
        #else
            section = .activity
            paths[.activity] = [.entityDetail(.run, id: runID)]
        #endif
    }

    /// Opens Camera at its root. `mode` nil keeps the last mode. Count opens the recount for
    /// `location` (resuming its saved walk) unless `count` says sweep; neither writes until the
    /// member acts inside the panel.
    func openCamera(mode: CameraMode?, location: LocationCode? = nil, count: CountWrite = .recount) {
        launchLinkApplied = true
        section = .capture
        paths[.capture] = []
        pendingCamera = CameraRequest(mode: mode, count: mode == .count ? count : nil, location: location)
    }

    /// Opens an entity on top of the section the user is already in, so a result found from the
    /// Search tab reads as a push there rather than a jump to Browse. Non-entity links (capture,
    /// audit, today, search) still move sections.
    func openInPlace(_ link: CubbyLink) {
        if case .entity(let key, let id) = link {
            openRecord(RecordSelection(key: key, id: id))
        } else {
            open(link)
        }
    }

    func takeCameraRequest() -> CameraRequest? {
        defer { pendingCamera = nil }
        return pendingCamera
    }

    func takeCaptureCode() -> String? {
        defer { pendingCaptureCode = nil }
        return pendingCaptureCode
    }

    func takeSearchQuery() -> String? {
        defer { pendingSearchQuery = nil }
        return pendingSearchQuery
    }
}

/// One request to show Camera: the mode (nil keeps the current one), Count's write mode, and
/// the location the pill should hold.
struct CameraRequest: Hashable {
    var mode: CameraMode?
    var count: CountWrite?
    var location: LocationCode?
}

enum ActivitySelection: Hashable, Identifiable, Codable {
    case serverRun(String)
    case localActivity(String)

    var id: String {
        switch self {
        case .serverRun(let id): "server:\(id)"
        case .localActivity(let id): "local:\(id)"
        }
    }
}

struct RecordSelection: Hashable, Codable {
    let key: EntityKey
    let id: String
}

enum SidebarDestination: Hashable {
    case section(AppSection)
    case entity(EntityKey)
}

// Shared rows without a native screen remain browser actions, outside List selection.
extension SidebarManifest.Destination {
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
        default: return nil
        }
    }

    var webTarget: WebHandoff.Target { .route(path: route) }
}

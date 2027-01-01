import AppKit
import CubbyAppCore
import CubbyAppServices
import CubbyCalendar
import CubbyDesignSystem
import CubbyKit
import CubbyRecordLists
import CubbyRecordUI
import CubbyRecordWorkflows
import CubbyRecords
import SwiftUI

struct RootSplitView: View {
    @Environment(AppModel.self) private var model
    @SceneStorage("cubby.selectedSection") private var storedSection = AppSection.today.rawValue
    @AppStorage(HostedRecords.enabledKey) private var hostsRecords = false
    @SceneStorage("cubby.navigation") private var storedNavigation: Data?
    @SceneStorage("cubby.columnVisibility") private var storedVisibility: Data?
    @SceneStorage("cubby.detailVisible") private var detailVisible = true
    @State private var columnVisibility = NavigationSplitViewVisibility.all
    @State private var didRestoreSection = false
    @State private var browsing: NativeBrowserSession?
    @State private var refresh = SceneRefresh()
    @State private var showsPalette = false

    /// The list on screen. Its records open beside it, so it changes only when the list is left.
    private var openList: EntityKey? {
        model.navigator.section == .browse ? model.navigator.browseKey : nil
    }

    /// True when the content column hosts a selectable record list beside the detail column.
    /// Selecting Records with no active entity (`browseKey == nil`) shows the full-width Records
    /// chooser instead.
    private var isBrowser: Bool {
        model.navigator.section == .search
            || (model.navigator.section == .browse
                && (model.navigator.browseKey != nil || model.navigator.selectedRecords[.browse] != nil))
    }

    var body: some View {
        NavigationSplitView(columnVisibility: $columnVisibility) {
            sidebar
                .background {
                    SplitColumnCollapse(
                        detailCollapsed: !usesContentColumn || !detailVisible)
                }
        } content: {
            Group {
                if isBrowser {
                    browserList
                } else if model.navigator.section == .activity && !isResearch {
                    SectionView(section: .activity)
                } else if model.navigator.section == .calendar {
                    // No stack: the day card floats over the grid with a stack of its own.
                    CalendarScreen(host: .section)
                } else {
                    NavigationStack(path: model.navigator.path(for: model.navigator.section)) {
                        SectionView(section: model.navigator.section)
                    }
                }
            }
            .navigationSplitViewColumnWidth(min: 300, ideal: 460, max: usesContentColumn ? 900 : .infinity)
        } detail: {
            if usesContentColumn {
                recordDetail
                    .navigationSplitViewColumnWidth(
                        min: SplitColumnCollapse.detailMinimum, ideal: 560)
            }
        }
        .navigationSplitViewStyle(.balanced)
        .toolbar {
            ToolbarItem {
                RootSearchToolbarButton()
            }
            ToolbarItem {
                RootCreateToolbarButton()
            }
            if usesContentColumn {
                ToolbarItem {
                    RootDetailToggleToolbarButton(detailVisible: $detailVisible)
                }
            }
            ToolbarItem {
                RootRefreshToolbarButton(refresh: refresh)
            }
        }
        .background {
            RootRefreshFocusedValue(refresh: refresh)
            if didRestoreSection, isBrowser, hostedBrowsePath == nil, let browsing {
                FirstRecordSelectionObserver(browsing: browsing)
            }
        }
        .environment(\.sceneRefresh, refresh)
        .focusedSceneValue(
            \.detailVisibility,
            DetailVisibilityAction(
                isVisible: detailVisible, isEnabled: usesContentColumn,
                toggle: { detailVisible.toggle() })
        )
        .focusedSceneValue(
            \.sceneCommands,
            SceneCommandActions(
                target: model.navigator.commandTarget,
                create: { model.navigator.creatingRecord = NewRecordRequest(key: $0) })
        )
        .focusedSceneValue(\.commandPalette, CommandPaletteAction { showsPalette = true })
        .sheet(isPresented: $showsPalette) {
            CommandPalette().environment(model)
        }
        .sheet(
            item: Binding(
                get: { model.navigator.creatingRecord },
                set: { model.navigator.creatingRecord = $0 })
        ) { request in
            EntityEditorSheet(key: request.key, mode: .create(prefill: request.prefill)) { id in
                model.navigator.open(.entity(request.key, id: id))
            }
            .environment(model)
        }
        .environment(
            \.sectionSelection,
            Binding(
                get: { model.navigator.section }, set: { model.navigator.section = $0 }
            )
        )
        // The sidebar, list and record columns at their narrowest, with their dividers.
        .frame(minWidth: 850, minHeight: 480)
        .task {
            if browsing == nil {
                browsing = NativeBrowserSession(
                    client: model.client,
                    localCatalog: { [weak model] in model?.localCatalogStore }
                )
            }
            guard !didRestoreSection else { return }
            didRestoreSection = true
            model.navigator.restore(section: storedSection, navigation: storedNavigation)
            if let storedVisibility,
                let visibility = try? JSONDecoder().decode(
                    NavigationSplitViewVisibility.self, from: storedVisibility)
            {
                columnVisibility = visibility
            }
        }
        .onChange(of: model.navigator.section) { _, value in storedSection = value.rawValue }
        .onChange(of: openList) { left, _ in
            guard let left, browsing?.endVisit(to: left) == true else { return }
            // The record beside it may be one only Everyone listed.
            if model.navigator.selectedRecords[.browse]?.key == left {
                model.navigator.selectRecord(nil, in: .browse)
            }
        }
        .onChange(of: model.navigator.restoration) { _, value in
            guard didRestoreSection else { return }
            storedNavigation = try? JSONEncoder().encode(value)
        }
        .onChange(of: columnVisibility) { _, value in
            if !usesContentColumn && value == .detailOnly {
                columnVisibility = .doubleColumn
                return
            }
            storedVisibility = try? JSONEncoder().encode(value)
        }
        .onChange(of: usesContentColumn) { _, usesDetail in
            if !usesDetail && columnVisibility == .detailOnly {
                columnVisibility = .doubleColumn
            }
        }
    }

    private var isResearch: Bool { model.navigator.macDestination == .workResearch }

    private var usesContentColumn: Bool {
        isBrowser || (model.navigator.section == .activity && !isResearch)
    }

    private var sidebar: some View {
        List(
            selection: Binding<SidebarDestination?>(
                get: { model.navigator.macDestination },
                set: { if let value = $0 { model.navigator.macDestination = value } }
            )
        ) {
            Section {
                ForEach(SidebarManifest.Root.allCases) { root in
                    HStack {
                        Label {
                            // A section title that also opens its root.
                            Text(root.label).fontWeight(.semibold)
                        } icon: {
                            Image(root.icon).foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 4)
                        SidebarRootBadge(root: root)
                    }
                    .contentShape(Rectangle())
                    .tag(SidebarDestination.section(root.section))
                    if root == .work {
                        Label("Research", icon: .search)
                            .padding(.leading, CubbyTokens.Space.lg)
                            .tag(SidebarDestination.workResearch)
                            .accessibilityIdentifier("sidebar.research")
                    }
                    ForEach(model.navigator.sidebarLinks(in: root)) { sidebarLink($0) }
                }
            }
            Section("Device") {
                ForEach([AppSection.capture, .photos, .search]) { native in
                    Label {
                        Text(native.title)
                    } icon: {
                        Image(native.symbol).foregroundStyle(.secondary)
                    }
                    .tag(SidebarDestination.section(native))
                }
            }
            SidebarWorkingSection()
        }
        .listStyle(.sidebar)
        // Keeps live work and Needs You in view across every destination.
        .safeAreaInset(edge: .bottom, spacing: 0) {
            DispatchStatusCard()
                .padding(CubbyTokens.Space.sm)
        }
        .environment(\.sidebarRowSize, .small)
        .accessibilityIdentifier("sidebar.destinations")
        .navigationSplitViewColumnWidth(min: 180, ideal: 200, max: 260)
    }

    private static let domainByDestinationID: [SidebarManifest.DestinationID: WayfindingDomain] = {
        var result: [SidebarManifest.DestinationID: WayfindingDomain] = [:]
        for section in SidebarManifest.sections {
            guard let domain = section.domain else { continue }
            for destination in section.destinations {
                result[destination.id] = domain
            }
        }
        return result
    }()

    /// Web links stay outside List selection: they open the browser and leave the screen as it is.
    @ViewBuilder private func sidebarLink(_ destination: SidebarManifest.Destination) -> some View {
        let label = sidebarLabel(destination, domain: Self.domainByDestinationID[destination.id])
            .padding(.leading, CubbyTokens.Space.lg)
        if let native = destination.nativeDestination {
            label.tag(native)
        } else {
            OpenOnWebButton(target: destination.webTarget) { label }
                .buttonStyle(.plain)
                .selectionDisabled()
        }
    }

    private func sidebarLabel(
        _ destination: SidebarManifest.Destination, domain: WayfindingDomain?
    ) -> some View {
        HStack {
            Label {
                Text(destination.label)
            } icon: {
                Image(destination.entity.map { EntityCatalog[$0].icon } ?? destination.icon ?? .link)
                    .foregroundStyle(domain.map { AppDomain($0).color } ?? .secondary)
            }
            Spacer(minLength: 4)
            SidebarRowBadge(destination: destination)
            if destination.nativeDestination == nil {
                Image(.open)
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
        }
        .contentShape(Rectangle())
    }

    private var hostedBrowsePath: HostedRecordPath? {
        guard hostsRecords, model.navigator.section == .browse, let key = model.navigator.browseKey
        else { return nil }
        return HostedRecordPath(entity: key)
    }

    @ViewBuilder private var browserList: some View {
        if browsing == nil {
            LoadingIndicator.screen(label: "Loading browser")
        } else if model.navigator.section == .search, let browsing {
            SearchView(search: browsing.search)
        } else if let path = hostedBrowsePath {
            HostedRecordView(path: path, selectsInBrowse: true).id(path)
        } else if let key = model.navigator.browseKey, let browsing {
            EntityListView(key: key, model: browsing.list(for: key), usesBrowseSelection: true).id(key)
        } else {
            // A record without a native list (or an older restored Browse selection) has no list.
            ContentUnavailableView(
                "Choose a list", systemImage: CubbyIcon.sidebar.systemName,
                description: Text("Select Records in the sidebar to see every list."))
        }
    }

    private var recordDetail: some View {
        NavigationStack(path: model.navigator.path(for: model.navigator.section)) {
            Group {
                if model.navigator.section == .activity, let selection = model.navigator.selectedActivity {
                    ActivitySelectionDetailView(selection: selection)
                } else if let record = model.navigator.selectedRecords[model.navigator.section] {
                    RouteDestinationView(route: .entityDetail(record.key, id: record.id), stack: .navigator)
                        .id(record)
                } else if hostsRecords, model.navigator.section == .browse,
                    let key = model.navigator.browseKey, HostedRecordPath(entity: key) != nil
                {
                    // A web list does not open its first record for you, so this is where it starts.
                    let descriptor = EntityCatalog[key]
                    ContentUnavailableView(
                        "No \(descriptor.singular.lowercased()) selected",
                        systemImage: descriptor.icon.systemName,
                        description: Text("Choose one in the list to see it here."))
                } else {
                    ContentUnavailableView("Select a record", systemImage: CubbyIcon.inspector.systemName)
                }
            }
            .navigationDestination(for: Route.self) { RouteDestinationView(route: $0, stack: .navigator) }
        }
    }
}

/// In-memory browsing state outlives the split view's changing column content. RootView resets
/// this owner when its client changes, so pages and queries never cross server/session boundaries.
final class NativeBrowserSession {
    let search: SearchModel
    private let client: CubbyClient
    private var lists: [EntityKey: GenericEntityListModel] = [:]

    init(client: CubbyClient, localCatalog: @escaping () -> LocalCatalogStore? = { nil }) {
        self.client = client
        search = SearchModel(client: client, localCatalog: localCatalog)
    }

    func list(for key: EntityKey) -> GenericEntityListModel {
        if let existing = lists[key] { return existing }
        let descriptor = EntityCatalog[key]
        let model = GenericEntityListModel(
            descriptor: descriptor, client: client,
            filters: descriptor.openingFilters(savedView: nil, explicit: EntityFilterState()),
            view: NativePresentationCoverage.listViews(for: descriptor).first ?? .table,
            nativePresentation: true)
        lists[key] = model
        return model
    }

    /// Whether the list went back to Mine.
    func endVisit(to key: EntityKey) -> Bool { lists[key]?.endVisit() ?? false }
}

/// SwiftUI visibility can hide the sidebar or content, but cannot keep sidebar + content while
/// hiding detail. Collapse only the owned root split's items through AppKit for that layout and
/// for single-column workspaces; the NavigationSplitView and sidebar retain identity.
///
/// A single-column workspace (Today, Photos, Graph) lets the content column grow to the whole
/// window. Returning to a list re-expands detail beside that wide column, which crushed Detail
/// to its 180pt floor; the probe remembers the content width from before the collapse and puts
/// it back, never past what leaves Detail its minimum.
private struct SplitColumnCollapse: NSViewRepresentable {
    var detailCollapsed: Bool

    /// The narrowest a record detail column may be beside a list.
    static let detailMinimum: CGFloat = 360
    /// The content width used when none was seen before the first collapse.
    static let contentFallback: CGFloat = 460

    func makeNSView(context: Context) -> ColumnProbe { ColumnProbe() }

    func updateNSView(_ view: ColumnProbe, context: Context) {
        view.detailCollapsed = detailCollapsed
        view.apply()
    }

    final class ColumnProbe: NSView {
        var detailCollapsed = false
        /// The content column's width while detail was last visible beside it.
        private var savedContentWidth: CGFloat?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            apply()
        }

        func apply() {
            // SwiftUI attaches/reconciles the hosting hierarchy after updateNSView.
            Task { @MainActor [weak self] in
                guard let self else { return }
                var ancestor = self.superview
                while let view = ancestor {
                    if let split = view as? NSSplitView,
                        let controller = split.delegate as? NSSplitViewController,
                        controller.splitViewItems.count == 3
                    {
                        let content = controller.splitViewItems[1]
                        let detail = controller.splitViewItems[2]
                        content.canCollapse = true
                        detail.canCollapse = true
                        let reopensDetail = detail.isCollapsed && !self.detailCollapsed
                        if self.detailCollapsed && !detail.isCollapsed && !content.isCollapsed {
                            self.savedContentWidth = content.viewController.view.frame.width
                        }
                        // Expand the destination before collapsing the old column.
                        content.isCollapsed = false
                        if !self.detailCollapsed { detail.isCollapsed = false }
                        if self.detailCollapsed { detail.isCollapsed = true }
                        if reopensDetail {
                            self.restoreContentWidth(split: split, content: content)
                        }
                        return
                    }
                    ancestor = view.superview
                }
            }
        }

        /// Puts the content column back to its width from before the collapse, capped so detail
        /// keeps `detailMinimum`.
        private func restoreContentWidth(split: NSSplitView, content: NSSplitViewItem) {
            split.layoutSubtreeIfNeeded()
            let start = content.viewController.view.frame.minX
            let room =
                split.bounds.width - start - split.dividerThickness - SplitColumnCollapse.detailMinimum
            let width = min(savedContentWidth ?? SplitColumnCollapse.contentFallback, room)
            guard width >= content.minimumThickness else { return }
            split.setPosition(start + width, ofDividerAt: 1)
        }
    }
}

/// The sidebar's "Working" rows. Its own view so a progress tick re-renders these rows, never the
/// root split view's body.
private struct SidebarWorkingSection: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let workingActivities = model.backgroundActivity.visibleActivities
        if !workingActivities.isEmpty {
            Section("Working") {
                ForEach(workingActivities) { activity in
                    Button {
                        model.navigator.openActivity(activity.link)
                    } label: {
                        HStack(spacing: CubbyTokens.Space.sm) {
                            // Circular in both cases: a linear bar in a 200pt sidebar
                            // row crowds the title down to a few characters.
                            if let progress = activity.progress {
                                ProgressView(value: progress)
                                    .progressViewStyle(.circular)
                                    .controlSize(.small)
                            } else {
                                LoadingIndicator.spinner(label: "Activity in progress")
                                    .progressViewStyle(.circular)
                            }
                            Text(activity.title).lineLimit(1)
                        }
                    }
                    .buttonStyle(.plain)
                    .help(activity.title)
                    .accessibilityHint("Opens Activity")
                }
            }
        }
    }
}

/// The pinned Dispatch card at the foot of the sidebar: live background work (with progress) and
/// the Needs You count, refreshed on its own so the count is live on every sidebar destination.
private struct DispatchStatusCard: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.controlActiveState) private var controlActiveState

    var body: some View {
        let working = model.backgroundActivity.visibleActivities
        Button {
            model.navigator.openActivity(working.count == 1 ? working.first?.link : nil)
        } label: {
            HStack(spacing: CubbyTokens.Space.sm) {
                ZStack {
                    Circle().fill(working.isEmpty ? CubbyTokens.well : CubbyTokens.Work.running.opacity(0.16))
                    if working.isEmpty {
                        Image(.automation).font(.caption.weight(.semibold))
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    } else {
                        LoadingIndicator.spinner(label: "Working", controlSize: .mini)
                    }
                }
                .frame(width: 24, height: 24)
                VStack(alignment: .leading, spacing: 0) {
                    Text("Dispatch").font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                    Text(statusLine(working))
                        .font(.caption2)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                if model.needsYouCount > 0 {
                    LiveCountBadge(count: model.needsYouCount, attention: true)
                }
            }
            .padding(CubbyTokens.Space.sm)
            .sunroomSurface(.sheet)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("Open Work")
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Dispatch, \(statusLine(working)), \(model.needsYouCount) need you")
        .accessibilityIdentifier("sidebar.dispatch")
        // Refresh on host switch, local mutations, and window focus — never poll on a
        // background timer, so an idle Mac app cannot keep a scale-to-zero database awake.
        // Skip while Today is visible: TodayView owns and updates `model.needsYouCount` via its
        // batched launch/activation sync, avoiding a duplicate `machinery.needsYou` POST.
        .task(id: refreshKey) {
            guard scenePhase == .active, controlActiveState == .key,
                model.navigator.section != .today
            else { return }
            guard model.phase == .signedIn else { return }
            let session = model.sessionGeneration
            do {
                let page = try await model.client.todayNeedsYou()
                try Task.checkCancellation()
                guard session == model.sessionGeneration, model.phase == .signedIn else { return }
                model.needsYouCount = page.badgeCount
            } catch {
                if session == model.sessionGeneration {
                    model.handleInlineError(error, context: "sidebar.needsYou")
                }
            }
        }
    }

    private var refreshKey: String {
        "\(model.sessionGeneration)-\(model.entityMutationRevision)-\(scenePhase == .active)-\(controlActiveState == .key)-\(model.navigator.section == .today)"
    }

    private func statusLine(_ working: [BackgroundActivity]) -> String {
        switch working.count {
        case 0: "Idle"
        case 1: working[0].title
        default: "\(working.count) running"
        }
    }
}

/// Isolated toolbar buttons so toolbar state changes never invalidate `RootSplitView.body`.
private struct RootSearchToolbarButton: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Button {
            model.navigator.openSearch()
        } label: {
            Label("Search", icon: .search)
        }
        .help("Search everything (⌥⌘F)")
        .accessibilityIdentifier("global.search")
    }
}

private struct RootCreateToolbarButton: View {
    var body: some View {
        GlobalCreateMenu()
            .help("Create a record")
    }
}

private struct SidebarRootBadge: View {
    let root: SidebarManifest.Root
    @Environment(AppModel.self) private var model

    var body: some View {
        if root == .work, model.needsYouCount > 0 {
            LiveCountBadge(count: model.needsYouCount, attention: true)
                .help("Needs you")
        }
    }
}

/// Keeps the detail toggle's label and behavior together in the toolbar item.
private struct RootDetailToggleToolbarButton: View {
    @Binding var detailVisible: Bool

    var body: some View {
        Button {
            detailVisible.toggle()
        } label: {
            Label(detailVisible ? "Hide Detail" : "Show Detail", icon: .inspector)
        }
        .help("Show or hide detail (⌥⌘D)")
    }
}

/// Isolated toolbar button so `SceneRefresh` membership/running ticks never invalidate
/// `RootSplitView.body` or trigger `NSToolbarView` re-layout on every navigation (CUBBY-APPLE-3E).
private struct RootRefreshToolbarButton: View {
    let refresh: SceneRefresh

    var body: some View {
        Button {
            refresh.refresh()
        } label: {
            Label("Refresh", icon: .refresh)
        }
        .disabled(!refresh.isEnabled)
        .help("Refresh (⌘R)")
    }
}

/// Keeps `focusedSceneValue(\.nativeRefresh, ...)` scoped off `RootSplitView.body`.
private struct RootRefreshFocusedValue: View {
    let refresh: SceneRefresh

    var body: some View {
        Color.clear
            .focusedSceneValue(\.nativeRefresh, refresh.action)
    }
}

/// Isolated sidebar badge so `browseCounts` updates re-render only the affected row badge,
/// never `RootSplitView.body` or its `.toolbar` (CUBBY-APPLE-3E).
private struct SidebarRowBadge: View {
    let destination: SidebarManifest.Destination
    @Environment(AppModel.self) private var model

    var body: some View {
        if case .entity(let entity) = destination.nativeDestination,
            let count = model.browseCounts.count(for: entity)
        {
            BadgeCount(count: count)
        }
    }
}

/// Isolated observer for auto-selecting the first record in Browse/Search so list pagination and
/// search updates never re-evaluate `RootSplitView.body` or its `.toolbar` (CUBBY-APPLE-3E).
private struct FirstRecordSelectionObserver: View {
    let browsing: NativeBrowserSession
    @Environment(AppModel.self) private var model

    private var visibleRecords: [RecordSelection] {
        if model.navigator.section == .search {
            switch browsing.search.phase {
            case .results(let groups):
                return groups.flatMap { group in
                    group.hits.map { RecordSelection(key: group.key, id: $0.id) }
                }
            case .idle:
                return browsing.search.recents.map { RecordSelection(key: $0.key, id: $0.row.id) }
            default: return []
            }
        }
        guard model.navigator.section == .browse, let key = model.navigator.browseKey else { return [] }
        let list = browsing.list(for: key)
        let rows = list.isSearching ? list.searchModel?.rows ?? [] : list.rows
        return rows.map { RecordSelection(key: key, id: $0.id) }
    }

    var body: some View {
        Color.clear
            .onChange(of: visibleRecords, initial: true) { _, records in
                model.navigator.selectFirstRecordIfNeeded(records, in: model.navigator.section)
            }
            .onChange(of: model.navigator.macDestination) { _, _ in
                model.navigator.selectFirstRecordIfNeeded(visibleRecords, in: model.navigator.section)
            }
    }
}

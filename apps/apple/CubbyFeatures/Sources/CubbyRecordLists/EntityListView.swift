import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import Foundation
import SwiftUI

private struct EntityRowFieldComparator: SortComparator {
    let fieldKey: String
    var order: SortOrder = .forward

    func compare(_ lhs: EntityRow, _ rhs: EntityRow) -> ComparisonResult {
        // Table emits header descriptors; the server orders the complete paginated result.
        .orderedSame
    }
}

package enum BrowsePresentation: String {
    case list
    case table
}

private struct EntityListSearchModifier: ViewModifier {
    let enabled: Bool
    @Binding var text: String
    @Binding var isPresented: Bool
    let prompt: String
    let plural: String
    var focused: FocusState<Bool>.Binding

    @ViewBuilder
    func body(content: Content) -> some View {
        if enabled {
            #if os(iOS)
                content.searchable(
                    text: $text, isPresented: $isPresented, placement: .navigationBarDrawer, prompt: prompt)
            #else
                // Edit › Find (⌘F) filters this list instead of leaving it for global Search.
                content.searchable(text: $text, isPresented: $isPresented, prompt: prompt)
                    .searchFocused(focused)
                    .focusedSceneValue(
                        \.listSearch, ListSearchAction(plural: plural) { focused.wrappedValue = true })
            #endif
        } else {
            content
        }
    }
}

#if os(iOS)
    /// iOS closes an open submenu whenever its menu is rebuilt. The list's body runs on every reload
    /// and hands its children a new refresh action and edit mode each time, so this view owns the
    /// bar's items: it runs again only for these inputs, or for model state `items` reads.
    private struct ListToolbarHost<Items: ToolbarContent>: View, Equatable {
        let key: EntityKey
        let model: GenericEntityListModel?
        let offersNativeTable: Bool
        let hasSearchText: Bool
        @ToolbarContentBuilder let items: () -> Items

        nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.key == rhs.key && lhs.model === rhs.model
                && lhs.offersNativeTable == rhs.offersNativeTable && lhs.hasSearchText == rhs.hasSearchText
        }

        var body: some View {
            Color.clear.accessibilityHidden(true).toolbar { items() }
        }
    }
#endif

/// The generic Browse list for one entity, with filters and creation where supported.
/// It renders declared tables, shelves, timelines, boards, and native specialist slots, with
/// browser handoff for views supported on the web.
package struct EntityListView: View {
    private struct PresentationChoice: Identifiable {
        let id: String
        let label: String
        let symbol: CubbyIcon
        let view: ListView
        let density: ListPresentationChoice?
        let browsePresentation: BrowsePresentation?
    }

    package let key: EntityKey
    @Environment(AppModel.self) private var appModel
    @Environment(\.openURL) private var openURL
    /// Regular-width iPad table columns take their declared `display.width` bucket and grow with
    /// Dynamic Type; the header and every row read the same widths, keeping columns aligned.
    @ScaledMetric(relativeTo: .body) private var tableColumnScale: CGFloat = 1
    #if os(iOS)
        @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif
    @State private var model: GenericEntityListModel?
    @State private var prices = ListPrices()
    private var priceIDs: [String] {
        guard key == .product, let model else { return [] }
        return model.visibleRows.flatMap { row -> [String] in
            if row.groupFold != nil {
                return model.expandedMembers(for: row.id).map(\.id)
            }
            return [row.id]
        }
    }
    private var priceRevision: Int {
        key == .product ? appModel.entityRevision(of: [.expense, .purchase, .product]) : 0
    }
    @State private var showingFilters = false
    @State private var creating = false
    @State private var searchText = ""
    @State private var searchPresented = false
    @FocusState private var searchFieldFocused: Bool
    @State private var retainedSearchText = ""
    @State private var clearingSearchExplicitly = false
    @State private var cardDensity = ListPresentationChoice.cards
    @State private var browsePresentation = BrowsePresentation.list
    @State private var hiddenTableColumns = Set<String>()
    #if os(macOS)
        @Environment(\.openWindow) private var openWindow
        /// Column hides, order and widths per entity, restored with the window.
        @SceneStorage private var columnCustomization: TableColumnCustomization<EntityRow>
        /// The data-quality inspector beside the table, shared by every list in the window. It
        /// starts closed so switching to Table inside the three-column split never squeezes the
        /// table unasked; ⌥⌘I opens it on demand.
        @SceneStorage("cubby.table.inspector") private var showsInspector = false
    #endif
    @State private var rowActions = EntityRowActionRunner()
    @State private var selection = EntitySelectionController()
    #if os(iOS)
        @State private var editMode: EditMode = .inactive
    #endif
    @State private var selectedTableRecordID: String?
    #if os(macOS)
        @State private var openedRecord: RecordSelection?
    #endif
    private let initialFilters: EntityFilterState
    private let initialSavedView: SavedView?
    private let usesBrowseSelection: Bool
    private let usesInventoryShelf: Bool

    package init(
        key: EntityKey, filters: EntityFilterState = EntityFilterState(), savedViewID: String? = nil,
        model: GenericEntityListModel? = nil,
        presentation: BrowsePresentation = .list,
        usesBrowseSelection: Bool = false,
        usesInventoryShelf: Bool = true
    ) {
        self.key = key
        self.initialFilters = filters
        self.initialSavedView = savedViewID.flatMap { id in
            EntityCatalog[key].presentation.savedViews.first { $0.id == id }
        }
        self.usesBrowseSelection = usesBrowseSelection
        self.usesInventoryShelf = usesInventoryShelf
        // Reached via `.navigationDestination(for: Route.self)` (`Route.entityList`, a fresh
        // path entry per distinct `key`/`filters`) or, on macOS, `.id(key)`-scoped in
        // `RootSplitView` — both guarantee a full remount, never a stale `model` reused in place.
        _model = State(initialValue: model)  // state-init-ok
        _browsePresentation = State(initialValue: presentation)  // state-init-ok: route-scoped lifetime
        _hiddenTableColumns = State(  // state-init-ok: manifest defaults for this route's entity
            initialValue: Self.defaultHiddenTableColumns(EntityCatalog[key]))
        #if os(macOS)
            // A declared `list.layoutRevision` starts saved layouts over on its new defaults.
            let revision = EntityCatalog[key].presentation.listLayoutRevision.map { ".r\($0)" } ?? ""
            _columnCustomization = SceneStorage(
                wrappedValue: TableColumnCustomization<EntityRow>(), "cubby.table.\(key.rawValue)\(revision)")
        #endif
    }

    private var descriptor: EntityDescriptor { EntityCatalog[key] }

    /// Table columns start hidden where the manifest declares `listHidden` or `priority:
    /// "optional"`, except a relation's context fields, which stand in for a column web shows.
    private static func defaultHiddenTableColumns(_ descriptor: EntityDescriptor) -> Set<String> {
        Set(descriptor.fields.filter { $0.listHidden || $0.priority == "optional" }.map(\.key))
            .subtracting(EntityRowPresentation.listContextKeys(descriptor: descriptor))
            .subtracting((descriptor.presentation.listRail ?? []).map(\.field))
    }

    /// Filtering by the coverage registry keeps an entity-qualified slot from being mistaken
    /// for a built-in view during initial selection or picker changes.
    private var renderableViews: [ListView] {
        NativePresentationCoverage.listViews(for: descriptor)
    }

    private var offersNativeTable: Bool {
        #if os(iOS)
            horizontalSizeClass == .regular
        #else
            true
        #endif
    }

    private var presentationChoices: [PresentationChoice] {
        if !offersNativeTable {
            let slots = renderableViews.compactMap { view -> PresentationChoice? in
                guard case .slot = view else { return nil }
                return PresentationChoice(
                    id: view.id, label: view.label, symbol: Self.symbol(for: view), view: view,
                    density: nil, browsePresentation: nil)
            }
            return [
                PresentationChoice(
                    id: "list", label: "List", symbol: .list,
                    view: .table, density: nil, browsePresentation: .list),
                PresentationChoice(
                    id: ListPresentationChoice.cards.rawValue, label: "Cards", symbol: .grid,
                    view: .shelf, density: .cards, browsePresentation: nil),
            ] + slots
        }

        let shared = renderableViews.filter { $0 == .shelf }
        let specialist = renderableViews.filter { $0 != .table && $0 != .shelf }
        let browse = [BrowsePresentation.list, .table].map { presentation in
            PresentationChoice(
                id: presentation.rawValue,
                label: presentation == .list ? "List" : "Table",
                symbol: presentation == .list ? .list : .table,
                view: .table, density: nil, browsePresentation: presentation)
        }
        return browse
            + (shared + specialist).flatMap { view -> [PresentationChoice] in
                switch view {
                case .table: []
                case .shelf:
                    [ListPresentationChoice.cards, .compact].map { density in
                        PresentationChoice(
                            id: density.rawValue, label: density.label, symbol: density.symbol,
                            view: view, density: density, browsePresentation: nil)
                    }
                case .timeline, .board, .slot:
                    [
                        PresentationChoice(
                            id: view.id, label: view.label, symbol: Self.symbol(for: view), view: view,
                            density: nil, browsePresentation: nil)
                    ]
                }
            }
    }

    /// A real glyph for a board or a declared list slot, by what the slot shows.
    package static func symbol(for view: ListView) -> CubbyIcon {
        switch view {
        case .table: return .table
        case .shelf: return .grid
        case .timeline: return .calendar
        case .board: return .layout
        case .slot(let id, _, _):
            let kind = id.split(separator: ".").last.map(String.init) ?? id
            switch kind {
            case "calendar": return .calendar
            case "catalog": return .grid
            case "analytics": return .breakdown
            case "gallery": return .grid
            case "visualizations": return .breakdown
            case "nutrition": return .breakdown
            case "schedule": return .calendar
            case "overview": return .outline
            case "agenda": return .task
            case "maintenance": return .maintenance
            default: return .list
            }
        }
    }

    package var body: some View {
        #if os(iOS)
            // Deep links may carry arbitrary kernel filters, including installed placements and
            // relationship filters. Keep their original list query.
            if key == .inventory, usesInventoryShelf, initialFilters.isEmpty, model == nil {
                InventoryShelfView(savedView: initialSavedView)
            } else {
                genericBody
            }
        #else
            genericBody
        #endif
    }

    private var genericBody: some View {
        Group {
            if let model {
                content(model)
            } else {
                LoadingIndicator.screen(label: "Loading \(descriptor.plural)")
            }
        }
        .cubbyScreen()
        .environment(\.fieldExplanationListFilters, model?.filters ?? initialFilters)
        .environment(\.logoPlate, key.showsLogo)
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 0) {
                if let model { productsCatalogSwitch(model) }
                resultMembershipStatus
                // Both platforms show what is filtering the list; Mac otherwise hides it in View.
                // Over a scrolling list on iOS the chips ride in the list itself instead: iOS 27's
                // search bar covers a top inset.
                if let model, !showsChipsInContent(model) {
                    filterChipBar(model)
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { selectionBar }
        .navigationTitle(descriptor.plural)
        #if os(macOS)
            .navigationSubtitle(Text(toolbarSubtitle))
        #endif
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("browse.\(key.rawValue).list")
        .modifier(
            EntityListSearchModifier(
                enabled: descriptor.primarySearch != nil,
                text: $searchText,
                isPresented: $searchPresented,
                prompt: descriptor.primarySearch?.placeholder
                    ?? "Search \(descriptor.plural.lowercased()) or shortcode",
                plural: descriptor.plural,
                focused: $searchFieldFocused
            )
        )
        .onChange(of: searchText) { _, value in applySearchText(value) }
        #if os(macOS)
            .toolbar { toolbarContent }
        #endif
        .task(id: prices.request(priceIDs)) {
            await prices.load(priceIDs, client: appModel.client)
        }
        .task(id: key) {
            if model == nil {
                // A saved view (else the route's filters, else the declared `initialFilters`) opens
                // the list in its own query and view mode in one step, so no unscoped first page
                // is ever requested.
                let created = GenericEntityListModel(
                    descriptor: descriptor, client: appModel.client,
                    sort: initialSavedView?.sortParameter,
                    filters: openingFilters,
                    view: initialSavedView?.listView(in: descriptor) ?? renderableViews.first ?? .table,
                    groupDimensions: initialSavedView?.groupBy)
                created.catchUp.images = appModel.imageChanges.revision
                model = created
            }
            await model?.loadInitial()
        }
        .task(id: priceRevision) {
            if priceRevision > 0 { prices.invalidate() }
        }
        .reloadsForEntityChanges(of: [key], catchUp: model?.catchUp) { [model] in
            model?.receiveChange(.all)
        }
        .reloadsForImageChanges(catchUp: model?.catchUp) { [model] change in
            guard let model else { return }
            // A filtered Images list can gain an image whose processing just moved on.
            model.receiveChange(change.rowChange(for: key, filtered: !model.filters.isEmpty))
        }
        .refreshControl { [model] in
            if let model { await model.refreshVisible() }
        }
        .entityRowActionHost(rowActions)
        .entitySelectionHost(selection, descriptor: descriptor)
        .onChange(of: isShowingPreviousSearchRows) { _, replacing in
            if replacing, !selection.selectedIDs.isEmpty {
                selection.selectedIDs = []
            }
        }
        #if os(iOS)
            .environment(\.editMode, $editMode)
            .onChange(of: editMode.isEditing) { _, editing in
                // A two-finger swipe enters editing on its own; leaving it always ends selection.
                if editing { selection.begin() } else { selection.end() }
            }
            .onChange(of: selection.isSelecting) { _, selecting in
                if !selecting, editMode.isEditing { editMode = .inactive }
            }
        #endif
        .sheet(isPresented: $showingFilters) {
            if let model {
                EntityFilterSheet(
                    descriptor: descriptor, filters: model.filters,
                    query: model.isSearching ? model.searchModel?.query : nil,
                    unresolved: model.resultMembership == .unresolved
                ) { filters in
                    await model.apply(filters: filters)
                }
                .environment(appModel)
            }
        }
        .sheet(isPresented: $creating) {
            EntityEditorSheet(key: key, mode: .create(prefill: [:])) { _ in
                Task {
                    if let model { await model.refreshVisible() }
                }
            }
            .environment(appModel)
        }
        #if os(iOS)
            // Outermost, so no environment value the list sets reaches the menu; see the type.
            .background {
                ListToolbarHost(
                    key: key, model: model, offersNativeTable: offersNativeTable,
                    hasSearchText: !searchText.isEmpty
                ) { toolbarContent }
                .equatable()
            }
        #endif
    }

    private var openingFilters: EntityFilterState {
        var filters = descriptor.openingFilters(savedView: initialSavedView, explicit: initialFilters)
        if key == .inventory, initialSavedView != nil {
            for (name, values) in initialFilters.values {
                filters.set(values, for: name)
            }
        }
        return filters
    }

    @ToolbarContentBuilder
    private var toolbarContent: some ToolbarContent {
        #if os(iOS)
            if selection.isSelecting {
                ToolbarItem(placement: .topBarLeading) {
                    let all = Set(visibleListRows.map(\.id))
                    Button(selection.selectedIDs == all && !all.isEmpty ? "Deselect All" : "Select All") {
                        selection.toggleSelectAll(in: model)
                    }
                    .disabled(isShowingPreviousSearchRows || all.isEmpty)
                    .accessibilityIdentifier("browse.\(key.rawValue).select-all")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { endSelection() }
                        .fontWeight(.semibold)
                        .accessibilityIdentifier("browse.\(key.rawValue).select-done")
                }
            } else {
                normalToolbar
            }
        #else
            if let model {
                ToolbarItem(placement: .primaryAction) {
                    presentationPicker(model)
                }
                ToolbarItem(placement: .primaryAction) {
                    macViewMenu(model)
                }
            }
            if key.nativeActions.contains(.create) {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        creating = true
                    } label: {
                        Image(.add)
                    }
                    .help("New \(descriptor.singular)")
                    .accessibilityLabel("New \(descriptor.singular)")
                    .accessibilityIdentifier("browse.\(key.rawValue).create")
                }
            }
        #endif
    }

    #if os(iOS)
        @ToolbarContentBuilder
        private var normalToolbar: some ToolbarContent {
            if key.nativeActions.contains(.create) {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        creating = true
                    } label: {
                        Label("New \(descriptor.singular)", icon: .add)
                    }
                    .accessibilityIdentifier("browse.\(key.rawValue).create")
                }
            }
            if hasControls {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        controlsMenu
                    } label: {
                        Label("Controls", icon: .options)
                    }
                    .accessibilityLabel("List controls")
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("Capture", systemImage: CubbyIcon.camera.systemName) {
                    appModel.navigator.openCamera(mode: nil)
                }
                .accessibilityHint("Opens the camera to scan, count, or photograph")
                .accessibilityIdentifier("capture.toolbar")
            }
        }
    #endif

    private var isShowingPreviousSearchRows: Bool {
        EntitySelectionController.isReplacingSearchRows(in: model)
    }

    /// The rows the visible list presents for selection, copy, context-menu, and bulk actions:
    /// empty while retained previous search rows are dimming behind a newer query.
    /// Folded Product group header rows cannot be bulk selected; expanded member rows are included.
    private var visibleListRows: [EntityRow] {
        guard let model else { return [] }
        return EntitySelectionController.actionableRows(in: model)
    }

    private var selectedRows: [EntityRow] {
        selection.selectedRows(in: model)
    }

    /// Selection applies to the List and Table presentations; Cards and specialist views keep
    /// their own interaction. Disabled while retained previous search rows are replacing.
    private var supportsSelection: Bool {
        guard let model, model.view == .table, key.nativeActions.contains(.list),
            !isShowingPreviousSearchRows
        else { return false }
        return !ActionPlacement.selectionBar(entity: descriptor, rows: []).isEmpty
    }

    private var rowSelectAction: ((EntityRow) -> Void)? {
        guard supportsSelection else { return nil }
        return { beginSelection($0) }
    }

    private func beginSelection(_ row: EntityRow) {
        guard !isShowingPreviousSearchRows else { return }
        selection.begin(with: row.id)
        #if os(iOS)
            editMode = .active
        #endif
    }

    private func endSelection() {
        selection.end()
        #if os(iOS)
            editMode = .inactive
        #endif
    }

    /// The bottom selection bar: while selecting on iPhone and iPad, or for a multi-row Mac selection.
    @ViewBuilder
    private var selectionBar: some View {
        #if os(iOS)
            if selection.isSelecting {
                BulkActionBar(
                    descriptor: descriptor, rows: selectedRows, controller: selection,
                    isDisabled: isShowingPreviousSearchRows)
            }
        #else
            if !isShowingPreviousSearchRows, selectedRows.count > 1 {
                BulkActionBar(
                    descriptor: descriptor, rows: selectedRows, controller: selection,
                    isDisabled: false)
            }
        #endif
    }

    private var hasControls: Bool {
        model != nil || !descriptor.filters.isEmpty
            || descriptor.primarySearch != nil || hasSavedViews
            || !descriptor.sortFields.isEmpty || supportsSelection
    }

    @ViewBuilder
    private var controlsMenu: some View {
        if supportsSelection {
            Button("Select", systemImage: CubbyIcon.approve.systemName) {
                selection.begin()
                #if os(iOS)
                    editMode = .active
                #endif
            }
            .accessibilityIdentifier("browse.\(key.rawValue).select")
        }
        if let model, hasSavedViews {
            savedViewsMenu(model)
        }
        if descriptor.primarySearch != nil {
            Button("Search", systemImage: CubbyIcon.search.systemName) { searchPresented = true }
                .accessibilityIdentifier("browse.\(key.rawValue).search")
            if !searchText.isEmpty {
                Button("Clear search", systemImage: CubbyIcon.clear.systemName) { clearSearch() }
            }
        }
        if let model {
            Menu("View") {
                ForEach(presentationChoices) { choice in
                    Button {
                        selectPresentation(choice.id, model: model)
                    } label: {
                        Label(choice.label, icon: choice.symbol)
                    }
                    .accessibilityIdentifier("browse.\(key.rawValue).view.\(choice.id)")
                }
                listHandoffItems
                if !offersNativeTable {
                    OpenOnWebButton(
                        target: .route(path: "/\(descriptor.basePath)"), label: "Open table on web"
                    )
                    .accessibilityIdentifier("browse.\(key.rawValue).open-table-web")
                }
            }
        }
        if let model, !descriptor.sortFields.isEmpty {
            sortMenu(model)
        }
        if let model, !descriptor.grouping.isEmpty {
            groupByMenu(model)
        }
        if let model { nestToggle(model) }
        filterMenuItem
    }

    @ViewBuilder
    private var filterMenuItem: some View {
        if !descriptor.filters.isEmpty {
            Button(filterAccessibilityLabel, systemImage: CubbyIcon.filter.systemName) {
                showingFilters = true
            }
            .accessibilityIdentifier("browse.\(key.rawValue).filter")
        }
    }

    #if os(macOS)
        private func macViewMenu(_ model: GenericEntityListModel) -> some View {
            Menu("View", systemImage: CubbyIcon.options.systemName) {
                if !descriptor.sortFields.isEmpty {
                    sortMenu(model)
                }
                nestToggle(model)
                if !descriptor.grouping.isEmpty {
                    groupByMenu(model)
                }
                if hasSavedViews {
                    savedViewsMenu(model)
                }
                filterMenuItem
                if !allTableFields.isEmpty {
                    columnsMenu
                }
                listHandoffItems
            }
            .accessibilityIdentifier("browse.\(key.rawValue).view-menu")
        }

        private var columnsMenu: some View {
            Menu("Columns", systemImage: CubbyIcon.table.systemName) {
                ForEach(allTableFields, id: \.key) { field in
                    Toggle(
                        isOn: Binding(
                            get: {
                                switch columnCustomization[visibility: field.key] {
                                case .visible: true
                                case .hidden: false
                                default: !hiddenTableColumns.contains(field.key)
                                }
                            },
                            set: { columnCustomization[visibility: field.key] = $0 ? .visible : .hidden })
                    ) {
                        Label(field.label, icon: field.icon)
                    }
                    .accessibilityIdentifier("browse.\(key.rawValue).column.\(field.key)")
                }
            }
            .labelStyle(.titleAndIcon)
            .accessibilityLabel("Show or hide table columns")
            .accessibilityIdentifier("browse.\(key.rawValue).columns")
        }
    #endif

    @ViewBuilder
    private var listHandoffItems: some View {
        ForEach(descriptor.presentation.listViews, id: \.id) { view in
            if case .slot(let id, _, _) = view,
                let web = NativePresentationCoverage.listSlot(id).handoff
            {
                OpenOnWebButton(
                    target: .route(path: "/\(descriptor.basePath)", query: web.query),
                    label: web.label)
            }
        }
    }

    private func sortMenu(_ model: GenericEntityListModel) -> some View {
        let active = model.sort.map { $0.hasPrefix("-") ? String($0.dropFirst()) : $0 }
        return Menu("Sort", systemImage: CubbyIcon.sort.systemName) {
            Picker(
                "Sort field",
                selection: Binding(
                    get: { active },
                    set: { field in Task { await model.apply(sort: field) } })
            ) {
                Text("Default").tag(String?.none)
                ForEach(descriptor.sortFields, id: \.self) { fieldKey in
                    Label(descriptor.sortLabel(fieldKey), icon: descriptor.sortIcon(fieldKey))
                        .tag(Optional(fieldKey))
                        .accessibilityIdentifier("browse.\(key.rawValue).sort-menu.\(fieldKey)")
                }
            }
            .pickerStyle(.inline)
            .labelsHidden()
            if let active {
                Section("Order") {
                    Picker(
                        "Order",
                        selection: Binding(
                            get: { model.sort == "-\(active)" },
                            set: { descending in
                                Task { await model.apply(sort: descending ? "-\(active)" : active) }
                            })
                    ) {
                        Text("Ascending").tag(false)
                        Text("Descending").tag(true)
                    }
                    .pickerStyle(.inline)
                    .labelsHidden()
                }
            }
        }
        .labelStyle(.titleAndIcon)
        .accessibilityIdentifier("browse.\(key.rawValue).sort-menu")
    }

    private func groupByMenu(_ model: GenericEntityListModel) -> some View {
        let unavailable = model.groupByUnavailableReason
        let choices = descriptor.visibleGroupChoices(activeKeys: model.groupDimensions.map(\.key))
        let active = model.groupBy.map(descriptor.groupMenuKey)
        return Menu("Group by", systemImage: CubbyIcon.cards.systemName) {
            if unavailable != nil || choices.contains(where: { $0.reason != nil }) {
                Button {
                    Task { await model.apply(groupBy: nil) }
                } label: {
                    if active == nil && unavailable == nil {
                        Label("None", icon: .check)
                    } else {
                        Text("None")
                    }
                }
                .accessibilityIdentifier("browse.\(key.rawValue).group.none")
                groupChoiceSections(choices) { choice in
                    if let reason = unavailable ?? choice.reason {
                        Button {
                        } label: {
                            Label(choice.label, icon: choice.icon)
                            Text(reason)
                        }
                        .disabled(true)
                        .accessibilityIdentifier("browse.\(key.rawValue).group.\(choice.id)")
                    } else {
                        Toggle(
                            isOn: Binding(
                                get: { active == choice.id },
                                set: { selected in
                                    Task { await model.apply(groupBy: selected ? choice.id : nil) }
                                })
                        ) {
                            Label(choice.label, icon: choice.icon)
                        }
                        .accessibilityIdentifier("browse.\(key.rawValue).group.\(choice.id)")
                    }
                }
            } else {
                Picker(
                    "Group by field",
                    selection: Binding(
                        get: { active },
                        set: { field in Task { await model.apply(groupBy: field) } })
                ) {
                    Text("None").tag(String?.none)
                        .accessibilityIdentifier("browse.\(key.rawValue).group.none")
                    groupChoiceSections(choices) { choice in
                        Label(choice.label, icon: choice.icon)
                            .tag(Optional(choice.id))
                            .accessibilityIdentifier("browse.\(key.rawValue).group.\(choice.id)")
                    }
                }
                .pickerStyle(.inline)
                .labelsHidden()
            }
            if descriptor.grouping.contains(where: { $0.levels > 0 }) {
                groupLevelSection(model)
            }
            if unavailable == nil, !model.groupDimensions.isEmpty {
                groupStackSection(model)
            }
        }
        .labelStyle(.titleAndIcon)
        .accessibilityIdentifier("browse.\(key.rawValue).group-by")
    }

    @ViewBuilder
    private func groupChoiceSections<Content: View>(
        _ choices: [GroupChoice], @ViewBuilder content: @escaping (GroupChoice) -> Content
    ) -> some View {
        if choices.count <= 6 {
            ForEach(choices, content: content)
        } else {
            let sections: [(section: AttributeSection, title: String)] = [
                (.core, "Core"), (.related, "Related records"), (.dates, "Dates"), (.quality, "Quality"),
            ]
            ForEach(sections, id: \.section) { section, title in
                let entries = choices.filter { $0.section == section }
                if !entries.isEmpty {
                    Section(title) {
                        ForEach(entries, content: content)
                    }
                }
            }
        }
    }

    /// The grouping as a stack, as web's Display → Group shows it: each dimension's own submenu
    /// (date bucket, hierarchy level, move up or down, remove), then "Then by" to stack another
    /// choice beneath, up to the list's three dimensions.
    @ViewBuilder
    private func groupStackSection(_ model: GenericEntityListModel) -> some View {
        let dimensions = model.groupDimensions
        let active = Set(dimensions.map { descriptor.groupMenuKey($0.key) })
        Section("Grouping") {
            ForEach(Array(dimensions.enumerated()), id: \.element.key) { index, dimension in
                if let choice = descriptor.groupChoice(dimension.key) {
                    groupDimensionMenu(model, choice: choice, dimension: dimension, at: index)
                }
            }
            if dimensions.count < GenericEntityListModel.maxGroupDimensions {
                Menu("Then by", systemImage: CubbyIcon.add.systemName) {
                    ForEach(
                        descriptor.grouping.filter { choice in
                            choice.listed && choice.reason == nil
                                && !active.contains(descriptor.groupMenuKey(choice.id))
                        }
                    ) { choice in
                        Button {
                            Task { await model.addGroupDimension(choice.id) }
                        } label: {
                            Label(choice.label, icon: choice.icon)
                        }
                        .accessibilityIdentifier("browse.\(key.rawValue).group-then.\(choice.id)")
                    }
                }
                .labelStyle(.titleAndIcon)
                .accessibilityIdentifier("browse.\(key.rawValue).group-then")
            }
        }
    }

    private func groupDimensionMenu(
        _ model: GenericEntityListModel, choice: GroupChoice, dimension: ListGroupDimension,
        at index: Int
    ) -> some View {
        let count = model.groupDimensions.count
        let detail =
            dimension.bucket.map { " / \($0)" }
            ?? dimension.level.map { $0 == 1 ? " / Top level" : " / Level \($0)" } ?? ""
        return Menu {
            if !choice.buckets.isEmpty {
                Section("Bucket") {
                    ForEach(choice.buckets, id: \.self) { bucket in
                        Button {
                            Task { await model.apply(groupBucket: bucket, at: index) }
                        } label: {
                            if (dimension.bucket ?? "day") == bucket {
                                Label(bucket.capitalized, icon: .check)
                            } else {
                                Text(bucket.capitalized)
                            }
                        }
                        .accessibilityIdentifier(
                            "browse.\(key.rawValue).group-bucket.\(index).\(bucket)")
                    }
                }
            }
            if index > 0, choice.levels > 0 {
                Section("Level") {
                    let levels: [Int?] = [nil] + (1...choice.levels).map { $0 }
                    ForEach(levels, id: \.self) { level in
                        let label =
                            level.map { $0 == 1 ? "Top level" : "Level \($0)" }
                            ?? "Exact \(choice.label.lowercased())"
                        Button {
                            Task { await model.apply(groupLevel: level, at: index) }
                        } label: {
                            if dimension.level == level {
                                Label(label, icon: .check)
                            } else {
                                Text(label)
                            }
                        }
                    }
                }
            }
            Section {
                if index > 0 {
                    Button("Move up", systemImage: CubbyIcon.moveUp.systemName) {
                        Task { await model.moveGroupDimension(at: index, to: index - 1) }
                    }
                }
                if index < count - 1 {
                    Button("Move down", systemImage: CubbyIcon.moveDown.systemName) {
                        Task { await model.moveGroupDimension(at: index, to: index + 1) }
                    }
                }
                Button("Remove", systemImage: CubbyIcon.excluded.systemName, role: .destructive) {
                    Task { await model.removeGroupDimension(at: index) }
                }
            }
        } label: {
            Label("\(index + 1). \(choice.label)\(detail)", icon: choice.icon)
        }
        .labelStyle(.titleAndIcon)
        .accessibilityIdentifier("browse.\(key.rawValue).group-dimension.\(index)")
    }

    /// Nests a `list.tree` list under each record's declared parent, or lists it flat.
    @ViewBuilder
    private func nestToggle(_ model: GenericEntityListModel) -> some View {
        if descriptor.presentation.listTree?.toggle == true {
            Toggle(
                "Nest under parent",
                isOn: Binding(
                    get: { model.nested }, set: { value in Task { await model.apply(nested: value) } })
            )
            .accessibilityIdentifier("browse.\(key.rawValue).nest")
        }
    }

    @ViewBuilder
    private func groupLevelSection(_ model: GenericEntityListModel) -> some View {
        Section("Level") {
            if let reason = model.groupLevelUnavailableReason {
                Button {
                } label: {
                    Text("By level")
                    Text(reason)
                }
                .disabled(true)
                .accessibilityIdentifier("browse.\(key.rawValue).group-level.unavailable")
            } else if let choice = model.groupChoice {
                let levels: [Int?] = [nil] + (1...max(1, choice.levels)).map { $0 }
                ForEach(levels, id: \.self) { level in
                    let label =
                        level.map { $0 == 1 ? "Top level" : "Level \($0)" }
                        ?? "Exact \(choice.label.lowercased())"
                    Button {
                        Task { await model.apply(groupLevel: level) }
                    } label: {
                        if model.activeGroupLevel == level {
                            Label(label, icon: .check)
                        } else {
                            Text(label)
                        }
                    }
                    .accessibilityIdentifier(
                        "browse.\(key.rawValue).group-level.\(level.map(String.init) ?? "exact")")
                }
            }
        }
    }

    /// A section header's disclosure, and "Filter to this" and "Hide", each nil when the
    /// choice's filter cannot express it for that section.
    private func sectionActions(
        _ model: GenericEntityListModel
    ) -> (EntityListSection) -> EntityListSectionHeader.Actions {
        { section in
            var actions = EntityListSectionHeader.Actions(
                toggle: { toggle(section, model) }, collapsed: model.isCollapsed(section))
            if model.filtering(to: section) != nil {
                actions.filter = { Task { await model.filter(to: section) } }
            }
            if model.hiding(section) != nil {
                actions.hide = { Task { await model.hide(section) } }
            }
            return actions
        }
    }

    /// Collapsing drops the rows it hides from the selection, so no bulk action reaches a record
    /// that is out of sight.
    private func toggle(_ section: EntityListSection, _ model: GenericEntityListModel) {
        model.toggle(section: section)
        let hidden = model.collapsedRowIDs
        if !selection.selectedIDs.isDisjoint(with: hidden) {
            selection.selectedIDs.subtract(hidden)
        }
    }

    private var offersResearch: Bool { descriptor.fields.contains { $0.listRenderer == .dataQuality } }

    private var hasSavedViews: Bool { offersResearch || !descriptor.presentation.savedViews.isEmpty }

    private func savedViewsMenu(_ model: GenericEntityListModel) -> some View {
        Menu("Saved views", systemImage: CubbyIcon.filter.systemName) {
            if offersResearch {
                Button("Research \(descriptor.plural)", systemImage: CubbyIcon.search.systemName) {
                    appModel.navigator.openResearch(entity: key)
                }
                .accessibilityIdentifier("browse.\(key.rawValue).saved-view.research")
            }
            ForEach(descriptor.presentation.savedViews) { savedView in
                Button {
                    #if os(iOS)
                        if key == .inventory, savedView.id == "wardrobe" {
                            appModel.navigator.open(.wardrobe)
                            return
                        }
                    #endif
                    Task { await model.apply(savedView: savedView) }
                } label: {
                    if model.activeSavedView?.id == savedView.id {
                        Label(savedView.label, icon: .check)
                    } else {
                        Text(savedView.label)
                    }
                }
                .accessibilityIdentifier("browse.\(key.rawValue).saved-view.\(savedView.id)")
            }
        }
        .accessibilityIdentifier("browse.\(key.rawValue).saved-views")
    }

    private func clearSearch() {
        clearingSearchExplicitly = true
        searchText = ""
    }

    /// Search cancellation can write an empty string after the field has already stopped being
    /// presented. Preserve that query; deliberate erasure while the field is presented and the
    /// explicit Controls command both clear it on every platform.
    private func applySearchText(_ value: String) {
        if value.isEmpty {
            if clearingSearchExplicitly || searchPresented {
                retainedSearchText = ""
                clearingSearchExplicitly = false
                model?.setSearchQuery("")
            } else if !retainedSearchText.isEmpty {
                searchText = retainedSearchText
            } else {
                model?.setSearchQuery("")
            }
        } else {
            retainedSearchText = value
            model?.setSearchQuery(value)
        }
    }

    private var filterAccessibilityLabel: String {
        let count = model?.filters.activeCount ?? 0
        return count == 0 ? "Filter" : "Filter, \(count) active"
    }

    private var toolbarSubtitle: String {
        guard let model else { return "" }
        let meta = model.visibleSummary
        guard let meta else { return "" }
        // Each declared total is labeled: two currency totals must not read as one repeated figure.
        let totals = descriptor.presentation.listTotals.map { total in
            "\(total.label) \(meta.totalLabels?[total.id] ?? "unavailable")"
        }
        return ([countSummary(meta)] + totals).joined(separator: " · ")
    }

    private func countSummary(_ meta: ListPageMeta) -> String {
        guard let totalCount = meta.totalCount else { return "Count unavailable" }
        let count = ValueFormat.count(Double(totalCount))
        if model?.resultMembership == .unresolved { return "\(count) unresolved" }
        if (meta.unresolvedCount ?? 0) > 0 { return "\(count) known" }
        return count
    }

    @ViewBuilder
    private var resultMembershipStatus: some View {
        if let model {
            let meta = model.visibleSummary
            if model.resultMembership == .unresolved || (meta?.unresolvedCount ?? 0) > 0 {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    Text(
                        model.resultMembership == .unresolved
                            ? "Unresolved records"
                            : "Count incomplete · \(ValueFormat.count(Double(meta?.unresolvedCount ?? 0))) unresolved"
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    if model.canSelectResultMembership {
                        Button {
                            Task {
                                await model.apply(
                                    resultMembership: model.resultMembership == .unresolved
                                        ? .known : .unresolved)
                            }
                        } label: {
                            Text(
                                model.resultMembership == .unresolved
                                    ? "Show known matches" : "Show unresolved"
                            )
                            #if os(iOS)
                                .frame(minHeight: 44)
                            #endif
                        }
                        .buttonStyle(.borderless)
                        .accessibilityIdentifier("browse.\(key.rawValue).membership")
                    }
                }
                .padding(.horizontal, CubbyTokens.Space.md)
                .padding(.vertical, CubbyTokens.Space.xs)
                .background(.background)
                .overlay(alignment: .bottom) { Divider() }
            }
        }
    }

    private var catalogSlotView: ListView? {
        guard key == .product else { return nil }
        return renderableViews.first { view in
            if case .slot(let id, _, _) = view { return id == "product.catalog" }
            return false
        }
    }

    @ViewBuilder
    private func productsCatalogSwitch(_ model: GenericEntityListModel) -> some View {
        #if os(iOS)
            if !offersNativeTable, !selection.isSelecting, let catalogView = catalogSlotView {
                let isCatalog =
                    if case .slot(let id, _, _) = model.view { id == catalogView.id } else { false }
                HStack(spacing: CubbyTokens.Space.xs) {
                    productsSwitchSegment(
                        title: "List", icon: .list, selected: !isCatalog
                    ) {
                        browsePresentation = .list
                        Task { await model.select(view: .table) }
                    }
                    .accessibilityIdentifier("browse.product.switch.list")

                    productsSwitchSegment(
                        title: "Catalog", icon: .grid, selected: isCatalog
                    ) {
                        Task { await model.select(view: catalogView) }
                    }
                    .accessibilityIdentifier("browse.product.switch.catalog")
                }
                .padding(CubbyTokens.Space.xs)
                .background(
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                        .fill(CubbyTokens.well)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                        .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                )
                .padding(.horizontal, CubbyTokens.Space.md)
                .padding(.vertical, CubbyTokens.Space.sm)
                .background(CubbyTokens.canvas)
            }
        #endif
    }

    #if os(iOS)
        private func productsSwitchSegment(
            title: String, icon: CubbyIcon, selected: Bool, action: @escaping () -> Void
        ) -> some View {
            Button(action: action) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    Image(icon)
                        .font(.subheadline)
                        .accessibilityHidden(true)
                    Text(title)
                        .font(.subheadline.weight(selected ? .semibold : .medium))
                }
                .foregroundStyle(selected ? CubbyTokens.foreground : CubbyTokens.graphiteSecondary)
                .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget - 6)
                .background(
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                        .fill(selected ? CubbyTokens.surface : Color.clear)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(selected ? .isSelected : [])
        }
    #endif

    @ViewBuilder
    private func specialistSlot(_ id: String, model: GenericEntityListModel) -> some View {
        let filters = specialistFilters(model)
        if let slot = ImplementedListSlotID(rawValue: id) {
            ListSlotRegistry.view(
                slot,
                client: appModel.client,
                filters: filters,
                onClearOtherFilters: { clearNonCategoryFilters(model) },
                onClearCategoryFilter: { clearCategoryFilters(model) }
            )
        } else if let web = NativePresentationCoverage.listSlot(id).handoff {
            OpenOnWebButton(
                target: .route(path: "/\(descriptor.basePath)", query: web.query), label: web.label)
        } else {
            ContentUnavailableView("View unavailable", systemImage: CubbyIcon.emptySlot.systemName)
        }
    }

    private func clearCategoryFilters(_ model: GenericEntityListModel) {
        let next = ProductCatalogListSlotView.clearingCategoryFilters(from: model.filters)
        Task { await model.apply(filters: next) }
    }

    private func clearNonCategoryFilters(_ model: GenericEntityListModel) {
        if !searchText.isEmpty { clearSearch() }
        var kept = EntityFilterState()
        let sentinels: Set<String> = ["__any__", "__none__", "__exact__", "__subtree__"]
        let categories = (model.filters["categoryFilter"] ?? []).filter { !sentinels.contains($0) }
        if categories.count == 1,
            (model.filters["categoryExclude"] ?? []).isEmpty,
            (model.filters["categoryPresenceFilter"] ?? []).isEmpty
        {
            kept.set(categories, for: "categoryFilter")
        }
        Task { await model.apply(filters: kept) }
    }

    private func specialistFilters(_ model: GenericEntityListModel) -> EntityFilterState {
        var filters = model.filters
        if let query = model.searchModel?.query, !query.isEmpty {
            filters.set([query], for: "search")
        }
        return filters
    }

    private func filterChipBar(_ model: GenericEntityListModel) -> some View {
        EntityFilterChipBar(
            descriptor: descriptor, filters: model.filters,
            query: model.isSearching ? model.searchModel?.query : nil,
            empty: model.resultMembership == .known && model.visibleSummary?.totalCount == 0
                && model.visibleSummary?.unresolvedCount ?? 0 == 0, onEdit: { showingFilters = true }
        ) { filters in
            Task { await model.apply(filters: filters) }
        }
    }

    /// Whether `content` is a row list or card grid that draws the filter chips as its own first
    /// row (iOS only); mirrors `content`'s branches.
    private func showsChipsInContent(_ model: GenericEntityListModel) -> Bool {
        #if os(iOS)
            switch model.view {
            case .board, .slot: return false
            case .timeline where !model.isSearching: return false
            default: break
            }
            let hasRows =
                model.isSearching ? !(model.searchModel?.rows.isEmpty ?? true) : !model.rows.isEmpty
            guard hasRows else { return false }
            return model.view == .shelf || !(browsePresentation == .table && offersNativeTable)
        #else
            return false
        #endif
    }

    @ViewBuilder
    private func presentationPicker(_ model: GenericEntityListModel) -> some View {
        let selection = Binding(
            get: {
                switch model.view {
                case .table: browsePresentation.rawValue
                case .shelf: cardDensity.rawValue
                case .timeline, .board, .slot: model.view.id
                }
            },
            set: { id in selectPresentation(id, model: model) })
        // A plain choice, not ViewThatFits: a toolbar item proposes unbounded width, so
        // ViewThatFits sized its pill to the widest candidate and drew a wide blank capsule.
        if presentationChoices.count <= 3 {
            Picker("View", selection: selection) {
                ForEach(presentationChoices) { choice in
                    Text(choice.label)
                        .tag(choice.id)
                        .accessibilityIdentifier("browse.\(key.rawValue).view.\(choice.id)")
                }
            }
            .pickerStyle(.segmented)
            .fixedSize()
            .accessibilityLabel("View")
        } else {
            Picker("View", selection: selection) {
                ForEach(presentationChoices) { choice in
                    Label(choice.label, icon: choice.symbol)
                        .tag(choice.id)
                        .accessibilityIdentifier("browse.\(key.rawValue).view.\(choice.id)")
                }
            }
            .pickerStyle(.menu)
            .fixedSize()
            .accessibilityLabel("View")
        }
    }

    private func selectPresentation(_ id: String, model: GenericEntityListModel) {
        guard let choice = presentationChoices.first(where: { $0.id == id }) else { return }
        if let density = choice.density { cardDensity = density }
        if let browsePresentation = choice.browsePresentation {
            self.browsePresentation = browsePresentation
        }
        Task { await model.select(view: choice.view) }
    }

    @ViewBuilder
    private func content(_ model: GenericEntityListModel) -> some View {
        if case .board(let spec) = model.view {
            EntityBoardView(
                descriptor: descriptor, spec: spec, client: appModel.client, filters: specialistFilters(model)
            )
        } else if case .slot(let id, _, _) = model.view {
            specialistSlot(id, model: model)
        } else if model.isSearching {
            searchContent(model)
        } else if model.view == .timeline {
            timeline(model)
        } else if model.rows.isEmpty {
            switch model.phase {
            case .idle, .loading:
                LoadingIndicator.screen(label: "Loading \(descriptor.plural)")
            case .unavailable(let message):
                ContentUnavailableView(message, systemImage: entitySymbol(for: key).systemName)
            case .failed(let message):
                LoadFailureView(title: "Couldn't load \(descriptor.plural)", message: message) {
                    await model.loadInitial()
                }
            case .loaded:
                VStack {
                    if hasBanner(model) { banner(model) }
                    #if !os(macOS)
                        if let meta = model.summaryMeta {
                            listSummary(meta: meta, filtered: !model.filters.isEmpty)
                        }
                    #endif
                    // Unfiltered copy and the create label are the declared `emptyState`, as on web.
                    let empty = descriptor.emptyState
                    ContentUnavailableView {
                        Label(
                            model.filters.isEmpty ? empty.title : "No matching \(descriptor.plural)",
                            systemImage: entitySymbol(for: key).systemName)
                    } description: {
                        if model.filters.isEmpty { Text(empty.description) }
                    } actions: {
                        if !model.filters.isEmpty {
                            Button("Clear filters") {
                                Task { await model.apply(filters: EntityFilterState()) }
                            }
                        } else if let actionLabel = empty.actionLabel, key.nativeActions.contains(.create) {
                            Button(actionLabel) { creating = true }
                                .accessibilityIdentifier("browse.\(key.rawValue).empty.create")
                        }
                    }
                }
            }
        } else {
            populatedList(model)
        }
    }

    @ViewBuilder
    private func populatedList(_ model: GenericEntityListModel) -> some View {
        if model.view == .shelf {
            cardGrid(model, rows: model.visibleRows, meta: model.visibleSummary)
        } else if model.view == .table && browsePresentation == .table && offersNativeTable {
            tableView(model)
        } else {
            rowList(model)
        }
    }

    @ViewBuilder
    private func searchContent(_ model: GenericEntityListModel) -> some View {
        if let search = model.searchModel {
            if search.rows.isEmpty {
                switch search.phase {
                case .idle, .debouncing, .loading:
                    LoadingIndicator.screen(label: "Searching \(descriptor.plural)")
                case .failed(let message):
                    LoadFailureView(title: "Couldn't search \(descriptor.plural)", message: message) {
                        search.retry()
                    }
                case .loaded:
                    VStack {
                        if hasBanner(model) { banner(model) }
                        #if !os(macOS)
                            if let meta = search.summaryMeta {
                                listSummary(meta: meta, filtered: !model.filters.isEmpty)
                            }
                        #endif
                        ContentUnavailableView(
                            "No matching \(descriptor.plural)", systemImage: CubbyIcon.search.systemName)
                    }
                }
            } else {
                let isReplacing = search.isShowingPreviousRows
                populatedList(model)
                    .opacity(isReplacing ? 0.55 : 1)
                    .allowsHitTesting(!isReplacing)
                    .disabled(isReplacing)
                    .animation(.easeOut(duration: 0.15), value: isReplacing)
                    .overlay(alignment: .top) {
                        if isReplacing {
                            LoadingIndicator(label: "Searching \(descriptor.plural)")
                                .padding(.top, CubbyTokens.Space.xs)
                        }
                    }
            }
        } else {
            ContentUnavailableView("Search unavailable", systemImage: CubbyIcon.search.systemName)
        }
    }

    private func cardGrid(
        _ model: GenericEntityListModel, rows: [EntityRow], meta: ListPageMeta?
    ) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if showsChipsInContent(model) { filterChipBar(model) }
                if hasBanner(model) { banner(model).padding(.horizontal) }
                #if !os(macOS)
                    if let meta {
                        listSummary(meta: meta, filtered: !model.filters.isEmpty)
                            .padding(.horizontal, CubbyTokens.Space.md)
                            .padding(.top, CubbyTokens.Space.sm)
                    }
                #endif
                EntityShelfView(
                    descriptor: descriptor, rows: rows, density: cardDensity,
                    section: appModel.navigator.section,
                    usesColumn: usesBrowseSelection,
                    sections: model.visibleSections,
                    sectionIcon: { groupIcon(for: $0, model: model) },
                    sectionActions: sectionActions(model))
                loadMore(model).padding(CubbyTokens.Space.md)
            }
        }
    }

    @ViewBuilder
    private func timeline(_ model: GenericEntityListModel) -> some View {
        List {
            if let error = model.timelineError {
                Section {
                    InlineLoadFailure(message: error) { await model.loadTimeline() }
                }
            } else if let timeline = model.timeline {
                EntityTimelineView(
                    timeline: timeline,
                    query: model.timelineQuery,
                    isLoading: model.isLoadingTimeline
                ) { next in
                    Task { await model.updateTimelineQuery(next) }
                }
            } else {
                LoadingIndicator(label: "Loading timeline")
            }
        }
        .recordListStyle()
    }

    private func hasBanner(_ model: GenericEntityListModel) -> Bool {
        model.refreshError != nil || model.searchModel?.refreshError != nil
    }

    @ViewBuilder
    private func banner(_ model: GenericEntityListModel) -> some View {
        if let error = model.refreshError {
            InlineLoadFailure(message: error) { await model.refresh() }
        }
        if let search = model.searchModel, let error = search.refreshError {
            InlineLoadFailure(message: error) { await search.refresh() }
        }
    }

    private var browseSelection: Binding<RecordSelection?>? {
        #if os(macOS)
            usesBrowseSelection
                ? Binding(
                    get: {
                        guard !isShowingPreviousSearchRows else { return nil }
                        return appModel.navigator.selectedRecords[.browse]
                    },
                    set: { record in
                        guard !isShowingPreviousSearchRows else { return }
                        if let record {
                            guard visibleListRows.contains(where: { $0.id == record.id }) else { return }
                            open(record)
                        } else {
                            appModel.navigator.selectRecord(nil, in: .browse)
                        }
                    }) : nil
        #else
            nil
        #endif
    }

    #if os(macOS)
        private func open(_ record: RecordSelection) {
            appModel.navigator.open(
                record,
                from: usesBrowseSelection
                    ? .column(.browse, compactDestination: $openedRecord) : .stack($openedRecord))
        }

        /// The selected record's validation rail, or a prompt while nothing (or several) is selected.
        @ViewBuilder
        private func inspectorRail(rows: [EntityRow]) -> some View {
            let ids = tableSelection.wrappedValue
            if ids.count == 1, let id = ids.first, let row = rows.first(where: { $0.id == id }) {
                EntityInspectorRail(descriptor: descriptor, row: row) {
                    openDossier(id: row.id)
                }
                .id(row.id)
            } else {
                ContentUnavailableView(
                    ids.count > 1 ? "\(ids.count) selected" : "No selection",
                    systemImage: CubbyIcon.verified.systemName,
                    description: Text(
                        ids.count > 1
                            ? "Select one record to check its data." : "Select a record to check its data."))
            }
        }

        /// The full Dossier: pushed in the list's own stack, or shown in the Browse detail column.
        private func openDossier(id: String) {
            let record = RecordSelection(key: key, id: id)
            if usesBrowseSelection {
                appModel.navigator.push(.entityDetail(key, id: id))
            } else {
                open(record)
            }
        }

        /// Edit › Copy (⌘C) puts the visible selected records on the pasteboard in display order.
        private func copyItems(_ ids: Set<String>, in rows: [EntityRow]) -> [String] {
            rows.filter { ids.contains($0.id) }
                .map { RecordCopyText.text(key: key, id: $0.id, title: $0.title) }
        }

        private var singleTableSelection: String? {
            usesBrowseSelection ? appModel.navigator.selectedRecords[.browse]?.id : selectedTableRecordID
        }

        /// Multi-selection over the native table. One selected row is also the record the detail
        /// column shows; more than one keeps that detail and raises the selection bar.
        private var tableSelection: Binding<Set<String>> {
            Binding(
                get: {
                    guard !isShowingPreviousSearchRows else { return [] }
                    let allowed = Set(visibleListRows.map(\.id))
                    let current =
                        selection.selectedIDs.count > 1
                        ? selection.selectedIDs : Set([singleTableSelection].compactMap { $0 })
                    return current.intersection(allowed)
                },
                set: { ids in
                    guard !isShowingPreviousSearchRows else { return }
                    let ids = selection.applySelection(ids, in: model)
                    guard ids.count <= 1 else { return }
                    let id = ids.first
                    if usesBrowseSelection {
                        browseSelection?.wrappedValue = id.map { RecordSelection(key: key, id: $0) }
                    } else {
                        selectedTableRecordID = id
                    }
                })
        }

        private func tableSortOrder(_ model: GenericEntityListModel) -> Binding<[EntityRowFieldComparator]> {
            Binding(
                get: {
                    guard let sort = model.sort else { return [] }
                    let descending = sort.hasPrefix("-")
                    return [
                        EntityRowFieldComparator(
                            fieldKey: descending ? String(sort.dropFirst()) : sort,
                            order: descending ? .reverse : .forward)
                    ]
                },
                set: { order in
                    guard let comparator = order.first,
                        descriptor.sortFields.contains(comparator.fieldKey)
                    else { return }
                    let sort = comparator.order == .forward ? comparator.fieldKey : "-\(comparator.fieldKey)"
                    Task { await model.apply(sort: sort) }
                })
        }
    #endif

    #if os(iOS)
        private var listSelection: Binding<Set<String>> {
            Binding(
                get: { isShowingPreviousSearchRows ? [] : selection.selectedIDs },
                set: { ids in _ = selection.applySelection(ids, in: model) })
        }
    #endif

    @ViewBuilder
    private func rowList(_ model: GenericEntityListModel) -> some View {
        #if os(iOS)
            // Multi-selection: Select from Controls or a row's menu, or a two-finger swipe.
            List(selection: listSelection) { rows(model) }
                .recordListStyle()
        #else
            macRowList(model)
        #endif
    }

    #if os(macOS)
        @ViewBuilder
        private func macRowList(_ model: GenericEntityListModel) -> some View {
            List(selection: browseSelection) { rows(model) }
                .recordListStyle()
                .copyable(
                    copyItems(
                        Set(
                            [browseSelection?.wrappedValue.flatMap { $0.key == key ? $0.id : nil }].compactMap
                            { $0 }),
                        in: visibleListRows)
                )
                .navigationDestination(item: $openedRecord) { record in
                    RouteDestinationView(route: .entityDetail(record.key, id: record.id))
                }
        }
    #endif

    private var tableFields: [FieldDescriptor] {
        allTableFields.filter { !hiddenTableColumns.contains($0.key) }
    }

    private var allTableFields: [FieldDescriptor] {
        descriptor.fields
            .filter {
                $0.showInList && $0.key != "id" && $0.key != descriptor.titleField
                    && ($0.kind != .json || $0.listRenderer != nil || $0.labelPath != nil
                        || $0.format != nil || $0.reference != nil || $0.mobileSlot != nil)
            }
            .sorted {
                let left = ($0.listOrder ?? .max, $0.key)
                let right = ($1.listOrder ?? .max, $1.key)
                return left < right
            }
    }

    private func sortKey(for field: FieldDescriptor) -> String? {
        let key = field.columnId ?? field.key
        return descriptor.sortFields.contains(key) ? key : nil
    }

    /// A declared short header; the full label stays the accessible name.
    private func columnHeader(_ field: FieldDescriptor) -> Text {
        Text(field.columnHeader).accessibilityLabel(Text(field.label))
    }

    private func sortHeading(
        _ title: String, accessibleTitle: String? = nil, icon: CubbyIcon, key: String?,
        model: GenericEntityListModel
    ) -> some View {
        Button {
            guard let key else { return }
            let current = model.sort
            let nextSort = current == key ? "-\(key)" : key
            Task { await model.apply(sort: nextSort) }
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                AttributeLabel(title, icon: icon)
                if let key, model.sort == key || model.sort == "-\(key)" {
                    Image(model.sort == key ? .moveUp : .moveDown)
                        .font(.caption2)
                }
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(key == nil)
        .accessibilityLabel(
            key == nil ? accessibleTitle ?? title : "Sort by \(accessibleTitle ?? title)"
        )
        .accessibilityValue(
            key.map { model.sort == $0 ? "Ascending" : model.sort == "-\($0)" ? "Descending" : "Not sorted" }
                ?? ""
        )
        .accessibilityIdentifier(key.map { "browse.\(self.key.rawValue).sort.\($0)" } ?? "")
    }

    private var tableTitleLabel: String {
        descriptor.fields.first(where: { $0.key == descriptor.titleField })?.label ?? descriptor.singular
    }

    /// A table's lines as table rows: tree-nested records/batches/status, folded Product group
    /// headers/status/expanded members (with unique synthetic IDs), or flat rows.
    private func tableRows(
        _ model: GenericEntityListModel, roots: [EntityRow], batches: [ListBatch]
    ) -> [EntityRow] {
        if model.nests {
            return model.treeNodes(roots: roots, batches: batches).map { node in
                if case .record(let row) = node.content { return row }
                return EntityRow(id: node.id, title: "", subtitle: nil, imageURL: nil, raw: .object([:]))
            }
        }
        if model.foldsProductGroups {
            return model.foldedDisplayEntries(for: roots).map(\.tableRow)
        }
        return roots
    }

    /// Every visible folded Product group entry by its synthetic or member id, for Table cells.
    private func foldedTableIndex(
        _ model: GenericEntityListModel, sections: [EntityListSection]?, rows: [EntityRow]
    ) -> [String: FoldedProductListEntry] {
        guard model.foldsProductGroups else { return [:] }
        let entries =
            sections.map { sections in
                sections.flatMap { model.foldedDisplayEntries(for: $0.rows) }
            } ?? model.foldedDisplayEntries(for: rows)
        return Dictionary(entries.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }

    private func toggleFoldedGroup(_ leaderID: String, model: GenericEntityListModel) {
        if model.expandedFoldedGroupIDs.contains(leaderID) {
            let memberIDs = Set(model.expandedMembers(for: leaderID).map(\.id))
            selection.selectedIDs.subtract(memberIDs)
        }
        Task { await model.toggleFoldedGroup(leaderID: leaderID) }
    }

    @ViewBuilder
    private func tableTitleCell(
        _ row: EntityRow,
        node: EntityTreeNode?,
        folded: FoldedProductListEntry?,
        model: GenericEntityListModel
    ) -> some View {
        switch folded {
        case .foldedHeader(let leader, let fold, let expanded)?:
            HStack(spacing: CubbyTokens.Space.xs) {
                Button {
                    toggleFoldedGroup(leader.id, model: model)
                } label: {
                    HStack(spacing: CubbyTokens.Space.xs) {
                        Image(expanded ? .chevronDown : .chevronRight)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(
                                expanded ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary
                            )
                            .frame(width: 18)
                        tableTitle(leader)
                        Text(fold.label)
                            .font(.caption2.weight(.semibold).monospacedDigit())
                            .foregroundStyle(CubbyTokens.interaction)
                            .padding(.horizontal, CubbyTokens.Space.sm)
                            .padding(.vertical, CubbyTokens.Space.xs)
                            .background(Capsule().fill(CubbyTokens.positiveSurface))
                            .overlay(
                                Capsule().strokeBorder(
                                    CubbyTokens.interaction.opacity(0.25),
                                    lineWidth: CubbyTokens.hairlineWidth
                                )
                            )
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(
                    expanded
                        ? "Collapse \(leader.title), \(fold.label)"
                        : "Expand \(leader.title), \(fold.label)"
                )
                .accessibilityIdentifier("browse.product.table.folded.\(leader.id)")
            }
        case .foldedStatus(let leaderID, let load)?:
            Group {
                switch load {
                case .loading:
                    LoadingIndicator(label: "Loading sizes…")
                        .font(.caption)
                case .failed(let message):
                    HStack(spacing: CubbyTokens.Space.sm) {
                        Text(message)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .lineLimit(1)
                        Button("Retry") {
                            Task { await model.retryFoldedGroup(leaderID: leaderID) }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                case .loaded:
                    EmptyView()
                }
            }
            .padding(.leading, CubbyTokens.Space.lg)
            .entityTableCell()
        case .foldedMember(let member)?:
            HStack(spacing: CubbyTokens.Space.xs) {
                Rectangle()
                    .fill(CubbyTokens.hairlineStrong)
                    .frame(width: 3)
                    .padding(.vertical, CubbyTokens.Space.xs)
                tableTitle(member)
                if let diff = member.groupDiff?.trimmingCharacters(in: .whitespacesAndNewlines),
                    !diff.isEmpty
                {
                    Text(diff)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .padding(.horizontal, CubbyTokens.Space.sm)
                        .padding(.vertical, CubbyTokens.Space.xs)
                        .background(
                            RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                                .fill(CubbyTokens.well)
                        )
                        .lineLimit(1)
                }
            }
            .padding(.leading, CubbyTokens.Space.md)
        case .row?, nil:
            treeTitle(row, node: node, model: model)
        }
    }

    /// Every visible nested line by id, for the table's cells.
    private func treeIndex(_ model: GenericEntityListModel, sections: [EntityListSection]?, rows: [EntityRow])
        -> [String: EntityTreeNode]
    {
        guard model.nests else { return [:] }
        let nodes =
            sections.map { sections in
                sections.flatMap { model.treeNodes(roots: $0.rows, batches: model.rootBatches(in: $0)) }
            } ?? model.treeNodes(roots: rows, batches: model.rootBatches(in: nil))
        return Dictionary(nodes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }

    @ViewBuilder
    private func treeTitle(_ row: EntityRow, node: EntityTreeNode?, model: GenericEntityListModel)
        -> some View
    {
        let toggle = { if let node { Task { await model.toggle(node: node.id) } } }
        switch node?.content {
        case .batch(let batch)?:
            let title = batch.summary?.title ?? ""
            HStack(spacing: CubbyTokens.Space.xs) {
                TreeDisclosure(
                    depth: node?.depth ?? 0, expandable: true, expanded: node?.expanded ?? false,
                    title: title, toggle: toggle)
                Image(.stack).foregroundStyle(.secondary).accessibilityHidden(true)
                Text(title).fontWeight(.medium)
                if let states = batch.summary?.states {
                    Text(states).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            .entityTableCell()
        case .more?, .loading?, .failed?:
            if let node { TreeStatusRow(node: node, model: model).entityTableCell() }
        default:
            HStack(spacing: 0) {
                if let node {
                    TreeDisclosure(
                        depth: node.depth, expandable: node.expandable, expanded: node.expanded,
                        title: row.title,
                        toggle: toggle)
                }
                tableTitle(row)
            }
        }
    }

    private func tableTitle(_ row: EntityRow) -> some View {
        let titleParts = EntityRowPresentation.titleParts(descriptor: descriptor, row: row)
        let subtitle = [
            EntityRowPresentation.titleSubtitle(descriptor: descriptor, row: row)?.value,
            row.subtitle, titleParts.subtitle,
        ].compactMap { $0 }.first(where: EntityRowPresentation.isVisibleListFactValue)
        return EntityTableTitleCell(
            title: titleParts.title,
            subtitle: descriptor.presentation.titleSubtitle ? subtitle : nil,
            imageURL: row.imageURL, symbol: descriptor.recordSymbol(in: row),
            emoji: descriptor.recordEmoji(in: row),
            shortcode: descriptor.shortcodePrefix != nil ? row.id : nil,
            domain: key.domain,
            people: EntityRowView.people(
                for: key,
                row: row,
                photoURL: { appModel.memberPhotos.photoURL(for: $0) })
        )
        .entityTableCell()
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("browse.\(key.rawValue).table.row.\(row.id)")
    }

    @ViewBuilder
    private func tableView(_ model: GenericEntityListModel) -> some View {
        let visibleRows = model.visibleRows
        let sections = model.visibleSections
        let actions = sectionActions(model)
        let hasMore = model.visibleHasMore
        #if os(macOS)
            let selectableTableRows = visibleListRows
            let tree = treeIndex(model, sections: sections, rows: visibleRows)
            let folded = foldedTableIndex(model, sections: sections, rows: visibleRows)
            // Every column is declared so hides persist; manifest `listHidden` sets the default.
            let fields = allTableFields
            let defaultHidden = hiddenTableColumns
            // Native table cells are rehosted when sorting replaces the rows, so capture the
            // owning model before that boundary for their reference actions.
            let cellAppModel = appModel
        #else
            let visibleMeta = model.visibleSummary
            let fields = tableFields
        #endif
        VStack(spacing: 0) {
            if hasBanner(model) { banner(model) }
            #if !os(macOS)
                if let visibleMeta {
                    listSummary(
                        meta: visibleMeta, filtered: !model.filters.isEmpty,
                        folded: model.foldsProductGroups
                    )
                    .padding(.horizontal, CubbyTokens.Space.md)
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("browse.\(key.rawValue).table.summary")
                }
            #endif
            #if os(macOS)
                Table(
                    of: EntityRow.self, selection: tableSelection, sortOrder: tableSortOrder(model),
                    columnCustomization: $columnCustomization
                ) {
                    if descriptor.presentation.listRowCommand != nil {
                        TableColumn("") { (row: EntityRow) in
                            if FoldedGroupRowID.isRecordID(row.id),
                                let command = ActionPlacement(entity: descriptor, row: row).rowCommand
                            {
                                LeadingRowCommand(
                                    action: command,
                                    busy: rowActions.busy,
                                    accessibilityHidden: true,
                                    accessibilityIdentifier:
                                        "browse.\(key.rawValue).command.\(command.id).\(row.id)"
                                ) {
                                    guard !isShowingPreviousSearchRows else { return }
                                    rowActions.run(
                                        command, key: key, row: row, appModel: cellAppModel, openURL: openURL,
                                        select: { _ in })
                                }
                                .controlSize(.small)
                                .frame(minHeight: EntityTableLayout.cellContentHeight)
                                .environment(cellAppModel)
                            }
                        }
                        .width(28)
                        .customizationID("rowCommand")
                        .disabledCustomizationBehavior(.visibility)
                    }
                    if descriptor.sortFields.contains(descriptor.titleField) {
                        TableColumn(
                            Text(tableTitleLabel),
                            sortUsing: EntityRowFieldComparator(fieldKey: descriptor.titleField)
                        ) { row in
                            tableTitleCell(row, node: tree[row.id], folded: folded[row.id], model: model)
                        }
                        .width(.title)
                        .customizationID("title")
                        .disabledCustomizationBehavior(.visibility)
                    }
                    if !descriptor.sortFields.contains(descriptor.titleField) {
                        TableColumn(Text(tableTitleLabel)) { (row: EntityRow) in
                            tableTitleCell(row, node: tree[row.id], folded: folded[row.id], model: model)
                        }
                        .width(.title)
                        .customizationID("title")
                        .disabledCustomizationBehavior(.visibility)
                    }
                    if key == .product {
                        TableColumn("Paid / pack") { (row: EntityRow) in
                            if FoldedGroupRowID.isRecordID(row.id) {
                                PaidPriceCell(id: row.id, prices: prices).environment(cellAppModel)
                            }
                        }.width(min: 145, ideal: 195).customizationID("paidPriceHistory")
                    }
                    TableColumnForEach(fields, id: \.key) { field in
                        if let sortKey = sortKey(for: field) {
                            TableColumn(
                                columnHeader(field), sortUsing: EntityRowFieldComparator(fieldKey: sortKey)
                            ) { row in
                                if FoldedGroupRowID.isRecordID(row.id) {
                                    treeCell(field, row: row, node: tree[row.id])
                                        .environment(cellAppModel)
                                }
                            }
                            .width(EntityTableColumnWidth(field))
                            .customizationID(field.key)
                            .defaultVisibility(defaultHidden.contains(field.key) ? .hidden : .automatic)
                        }
                        if sortKey(for: field) == nil {
                            TableColumn(columnHeader(field)) { (row: EntityRow) in
                                if FoldedGroupRowID.isRecordID(row.id) {
                                    treeCell(field, row: row, node: tree[row.id])
                                        .environment(cellAppModel)
                                }
                            }
                            .width(EntityTableColumnWidth(field))
                            .customizationID(field.key)
                            .defaultVisibility(defaultHidden.contains(field.key) ? .hidden : .automatic)
                        }
                    }
                } rows: {
                    if let sections {
                        ForEach(sections) { section in
                            Section {
                                ForEach(
                                    section.isParentGroup || model.isCollapsed(section)
                                        ? []
                                        : tableRows(
                                            model, roots: section.rows,
                                            batches: model.rootBatches(in: section))
                                ) { TableRow($0) }
                            } header: {
                                sectionHeader(section, model: model, actions: actions(section))
                            }
                        }
                    } else {
                        ForEach(tableRows(model, roots: visibleRows, batches: model.rootBatches(in: nil))) {
                            TableRow($0)
                        }
                    }
                    // Load more is the table's last row, so paging stays inside the scrolled
                    // content instead of a footer below it.
                    if hasMore {
                        Section {
                            ForEach([EntityRow]()) { TableRow($0) }
                        } header: {
                            HStack { loadMore(model) }.frame(maxWidth: .infinity)
                        }
                    }
                }
                .tableStyle(.inset(alternatesRowBackgrounds: true))
                .environment(\.defaultMinListRowHeight, EntityTableLayout.rowHeight)
                .copyable(copyItems(tableSelection.wrappedValue, in: selectableTableRows))
                .contextMenu(forSelectionType: String.self) { records in
                    let rows = selectableTableRows.filter { records.contains($0.id) }
                    if !isShowingPreviousSearchRows, rows.count == 1, let row = rows.first {
                        EntityRowContextMenu(
                            placement: ActionPlacement(entity: descriptor, row: row), key: key, row: row,
                            runner: rowActions)
                    } else if !isShowingPreviousSearchRows, rows.count > 1 {
                        ForEach(ActionPlacement.selectionBar(entity: descriptor, rows: rows)) { action in
                            Button(action.label, systemImage: action.symbol.systemName) {
                                guard !isShowingPreviousSearchRows else { return }
                                _ = selection.applySelection(records, in: model)
                                selection.run(action, descriptor: descriptor, in: model, appModel: appModel)
                            }
                            .disabled(!action.enabled)
                        }
                    }
                } primaryAction: { records in
                    guard !isShowingPreviousSearchRows,
                        let id = records.first,
                        EntityTreeNode.isRecordID(id),
                        FoldedGroupRowID.isRecordID(id),
                        selectableTableRows.contains(where: { $0.id == id })
                    else { return }
                    // Double-click and Return land here, and only while the table has focus; the
                    // inspector's Open Dossier button takes no Return shortcut so it never steals
                    // Return from search or an inline editor. ⌘-double-click (or ⌘Return) opens
                    // the record in its own window.
                    if NSEvent.modifierFlags.contains(.command) {
                        openWindow(id: RecordSelection.windowID, value: RecordSelection(key: key, id: id))
                    } else if !usesBrowseSelection {
                        open(RecordSelection(key: key, id: id))
                    }
                }
                .accessibilityIdentifier("browse.\(key.rawValue).table")
                .navigationDestination(item: $openedRecord) { record in
                    RouteDestinationView(route: .entityDetail(record.key, id: record.id))
                }
                .inspector(isPresented: $showsInspector) {
                    inspectorRail(rows: selectableTableRows)
                        .environment(cellAppModel)
                        .inspectorColumnWidth(min: 260, ideal: 300, max: 380)
                }
                .toolbar {
                    ToolbarItem {
                        // A distinct glyph and name from Detail's Properties (`sidebar.trailing`)
                        // and the window's Show Detail (`sidebar.right`) toggles.
                        Button(
                            showsInspector ? "Hide Table Inspector" : "Show Table Inspector",
                            systemImage: CubbyIcon.info.systemName
                        ) {
                            showsInspector.toggle()
                        }
                        .keyboardShortcut("i", modifiers: [.command, .option])
                        .help("Toggle Table Inspector: data quality for the selected record (⌥⌘I)")
                    }
                }
            #else
                ScrollView([.horizontal, .vertical]) {
                    LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                        HStack(spacing: 0) {
                            sortHeading(
                                tableTitleLabel,
                                icon: descriptor.sortIcon(descriptor.titleField),
                                key: descriptor.sortFields.contains(descriptor.titleField)
                                    ? descriptor.titleField : nil, model: model
                            )
                            .frame(width: regularColumnWidth(nil), alignment: .leading)
                            ForEach(fields, id: \.key) { field in
                                sortHeading(
                                    field.columnHeader, accessibleTitle: field.label, icon: field.icon,
                                    key: sortKey(for: field), model: model
                                )
                                .frame(width: regularColumnWidth(field), alignment: .leading)
                            }
                        }
                        .padding(.horizontal, CubbyTokens.Space.md)
                        .padding(.vertical, CubbyTokens.Space.sm)
                        .background(.quaternary.opacity(0.5))
                        if let sections {
                            ForEach(sections) { section in
                                Section {
                                    if !section.isParentGroup, !model.isCollapsed(section) {
                                        regularTableRows(
                                            model, roots: section.rows,
                                            batches: model.rootBatches(in: section), fields: fields)
                                    }
                                } header: {
                                    sectionHeader(section, model: model, actions: actions(section))
                                }
                            }
                        } else {
                            regularTableRows(
                                model, roots: visibleRows, batches: model.rootBatches(in: nil), fields: fields
                            )
                        }
                    }
                }
                .accessibilityIdentifier("browse.\(key.rawValue).table")
            #endif
            #if !os(macOS)
                if hasMore {
                    loadMore(model)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, CubbyTokens.Space.sm)
                }
            #endif
        }
    }

    #if !os(macOS)
        /// A regular-width iPad column's width: the field's declared `display.width` bucket (the
        /// title takes `lg`), scaled with Dynamic Type.
        private func regularColumnWidth(_ field: FieldDescriptor?) -> CGFloat {
            (field.map(EntityTableColumnWidth.init) ?? .title).ideal * tableColumnScale
        }

        /// The regular-width table's rows, nested under their declared parent when the list nests.
        @ViewBuilder
        private func regularTableRows(
            _ model: GenericEntityListModel, roots: [EntityRow], batches: [ListBatch],
            fields: [FieldDescriptor]
        ) -> some View {
            if model.nests {
                ForEach(model.treeNodes(roots: roots, batches: batches)) { node in
                    switch node.content {
                    case .record(let row):
                        regularTableRow(row, fields: fields, node: node) {
                            Task { await model.toggle(node: node.id) }
                        }
                    case .batch(let batch):
                        VStack(spacing: 0) {
                            BatchRow(
                                descriptor: descriptor, batch: batch, depth: node.depth,
                                expanded: node.expanded
                            ) {
                                Task { await model.toggle(node: node.id) }
                            }
                            .padding(.horizontal, CubbyTokens.Space.md)
                            Divider()
                        }
                    case .more, .loading, .failed:
                        TreeStatusRow(node: node, model: model).padding(
                            .horizontal, CubbyTokens.Space.md)
                    }
                }
            } else if model.foldsProductGroups {
                ForEach(model.foldedDisplayEntries(for: roots)) { entry in
                    switch entry {
                    case .foldedHeader(let leader, let fold, let expanded):
                        VStack(spacing: 0) {
                            FoldedProductGroupRow(row: leader, fold: fold, expanded: expanded) {
                                toggleFoldedGroup(leader.id, model: model)
                            }
                            .padding(.horizontal, CubbyTokens.Space.md)
                            Divider()
                        }
                    case .foldedStatus(let leaderID, let load):
                        VStack(spacing: 0) {
                            foldedGroupStatusRow(leaderID: leaderID, load: load, model: model)
                            Divider()
                        }
                    case .foldedMember(let member):
                        regularTableRow(
                            member, fields: fields, isFoldedMember: true,
                            foldedMemberDiff: member.groupDiff)
                    case .row(let row):
                        regularTableRow(row, fields: fields)
                    }
                }
            } else {
                ForEach(roots) { row in regularTableRow(row, fields: fields) }
            }
        }

        private func regularTableRow(
            _ row: EntityRow, fields: [FieldDescriptor], node: EntityTreeNode? = nil,
            isFoldedMember: Bool = false,
            foldedMemberDiff: String? = nil,
            toggle: @escaping () -> Void = {}
        ) -> some View {
            // A fact depends only on its own field, so one resolve serves every cell in the row.
            let facts = EntityRowPresentation.resolve(
                descriptor: descriptor, row: row, columns: fields.map(\.key)
            ).facts
            let declaredTitleSubtitle =
                EntityRowPresentation.titleSubtitle(
                    descriptor: descriptor, row: row)?.value ?? row.subtitle
            let titleParts = EntityRowPresentation.titleParts(
                descriptor: descriptor, row: row, subtitle: declaredTitleSubtitle)
            let titleSubtitle = [declaredTitleSubtitle, titleParts.subtitle].compactMap { $0 }
                .first(where: EntityRowPresentation.isVisibleListFactValue)
            return VStack(spacing: 0) {
                HStack(spacing: 0) {
                    HStack(spacing: 0) {
                        if isFoldedMember {
                            Color.clear.frame(width: CubbyTokens.Space.lg - CubbyTokens.Space.md)
                        }
                        if let node {
                            TreeDisclosure(
                                depth: node.depth, expandable: node.expandable, expanded: node.expanded,
                                title: row.title, toggle: toggle)
                        }
                        NavigationLink(value: Route.entityDetail(key, id: row.id)) {
                            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                Text(titleParts.title)
                                    .font(.body.weight(.medium))
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                                if let diff = foldedMemberDiff?.trimmingCharacters(
                                    in: .whitespacesAndNewlines),
                                    !diff.isEmpty
                                {
                                    Text(diff)
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                                        .lineLimit(1)
                                } else if let subtitle = titleSubtitle {
                                    Text(subtitle)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .frame(minHeight: CubbyTokens.touchTarget)
                            .contentShape(Rectangle())
                            .accessibilityIdentifier(
                                "browse.\(key.rawValue).table.row.\(row.id)")
                        }
                        .buttonStyle(.plain)
                    }
                    .frame(width: regularColumnWidth(nil), alignment: .leading)
                    .clipped()
                    ForEach(fields, id: \.key) { field in
                        tableCell(field, row: row, fact: facts.first { $0.id == field.key })
                            .frame(width: regularColumnWidth(field), alignment: .leading)
                    }
                }
                .padding(.leading, CubbyTokens.Space.md)
                .padding(.trailing, CubbyTokens.Space.md)
                .frame(minHeight: CubbyTokens.touchTarget)
                .background(isFoldedMember ? CubbyTokens.well.opacity(0.45) : Color.clear)
                .overlay(alignment: .leading) {
                    if isFoldedMember {
                        Rectangle()
                            .fill(CubbyTokens.hairlineStrong)
                            .frame(width: 3)
                            .padding(.leading, CubbyTokens.Space.md)
                    }
                }
                .contentShape(Rectangle())
                .contextMenu {
                    EntityRowContextMenu(
                        placement: ActionPlacement(entity: descriptor, row: row), key: key, row: row,
                        runner: rowActions)
                }
                Divider()
            }
        }
    #endif

    @ViewBuilder
    private func tableReference(_ reference: EntityFieldValue.Reference, value: String) -> some View {
        let label = Text(value)
            .lineLimit(1)
            .frame(
                minWidth: CubbyTokens.touchTarget,
                minHeight: tableCellMinimumHeight, alignment: .leading
            )
            .contentShape(Rectangle())
        if usesBrowseSelection {
            Button {
                appModel.navigator.openRecord(.init(key: reference.entity, id: reference.id))
            } label: {
                label
            }
        } else {
            NavigationLink(value: Route.entityDetail(reference.entity, id: reference.id)) {
                label
            }
        }
    }

    private var tableCellMinimumHeight: CGFloat? {
        #if os(macOS)
            nil
        #else
            CubbyTokens.touchTarget
        #endif
    }

    #if os(macOS)
        /// A nested table's cell: a record's own, a batch's rollup under the state and progress
        /// columns, nothing for a branch status line.
        @ViewBuilder
        private func treeCell(_ field: FieldDescriptor, row: EntityRow, node: EntityTreeNode?) -> some View {
            switch node?.content {
            case .batch(let batch)?:
                Group {
                    if field.key == descriptor.presentation.recordState?.field,
                        let lead = descriptor.leadState(of: batch)
                    {
                        StatusPill(state: lead, trailing: .some(nil))
                    } else if field.key == descriptor.presentation.recordProgress?.field {
                        ProgressMeter(value: descriptor.progress(of: batch), variant: .row)
                    }
                }
                .entityTableCell()
            case .more?, .loading?, .failed?:
                EmptyView()
            default:
                tableCell(
                    field, row: row,
                    fact: EntityRowPresentation.fact(field.key, descriptor: descriptor, row: row))
            }
        }
    #endif

    /// Mac cells are one line: the provenance caption iPhone stacks below a value is dropped,
    /// and only a cell with an action (a reference) takes keyboard focus.
    @ViewBuilder
    private func tableCell(
        _ field: FieldDescriptor, row: EntityRow, fact: EntityRowPresentation.Fact?
    ) -> some View {
        Group {
            if field.key == descriptor.presentation.recordState?.field,
                let state = descriptor.recordState(in: row.raw)
            {
                StatusPill(state: state)
            } else if field.key == descriptor.presentation.recordProgress?.field,
                let progress = descriptor.recordProgress(in: row.raw)
            {
                ProgressMeter(
                    value: progress, variant: .row,
                    paused: descriptor.recordState(in: row.raw)?.role == .paused)
            } else if let reason = field.displayApplicabilityRefusal(in: row.raw) {
                Text("—").foregroundStyle(.tertiary)
                    .help(reason)
                    .accessibilityLabel("\(field.label): Not applicable. \(reason)")
            } else if let fact {
                #if os(macOS)
                    tableValue(field, row: row, fact: fact)
                #else
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        tableValue(field, row: row, fact: fact)
                        FieldProvenanceCaption(raw: row.raw, field: field)
                    }
                #endif
            } else {
                Text("—").foregroundStyle(.tertiary)
            }
        }
        #if os(macOS)
            .entityTableCell()
        #else
            .frame(minHeight: tableCellMinimumHeight, alignment: .leading)
        #endif
    }

    @ViewBuilder
    private func tableValue(
        _ field: FieldDescriptor, row: EntityRow, fact: EntityRowPresentation.Fact
    ) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            FieldValueStatus(raw: row.raw, field: field)
            if field.listRenderer == .dataQuality {
                if let quality = QualityScore(row: row.raw) {
                    QualityTableCell(
                        quality: quality,
                        label: field.valueOptions?.first { $0.value == quality.status }?.label
                            ?? quality.statusLabel
                    )
                    .modifier(
                        FieldExplanationPresenter(
                            field: field, subject: EntityRef(entity: key, id: row.id),
                            surface: "list", opensOnClick: true,
                            displayed: FieldEnvelope.of(row.raw, field: field))
                    )
                    .accessibilityIdentifier(
                        "field.explanation.\(key.rawValue).\(row.id).\(field.key)")
                }
            } else if let reference = EntityFieldValue.reference(
                in: row.raw, field: field, surface: "list")
            {
                tableReference(reference, value: fact.value)
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier(
                        "browse.\(key.rawValue).table.reference.\(row.id).\(field.key)")
                if fact.inherited { InheritedMarker() }
            } else if let option = EntityFieldValue.option(
                in: row.raw, field: field, surface: "list"),
                let chip = StatusPill(text: fact.value, option: option)
            {
                chip
            } else {
                Group {
                    if let date = fact.dateValue {
                        #if os(macOS)
                            DateDisplay(date, compact: true)
                        #else
                            DateDisplay(date, compact: true, stacked: true)
                        #endif
                    } else {
                        InheritedMarker.text(fact.segments)
                            .accessibilityLabel(fact.spokenValue)
                    }
                }
                .lineLimit(1)
                .fixedSize(horizontal: false, vertical: true)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    @ViewBuilder
    private func rows(_ model: GenericEntityListModel) -> some View {
        if showsChipsInContent(model), !model.filters.isEmpty {
            filterChipBar(model)
                .listRowInsets(EdgeInsets())
                .listRowSeparator(.hidden)
        }
        if hasBanner(model) { Section { banner(model) } }
        #if !os(macOS)
            if let meta = model.visibleSummary {
                // The row's own trailing inset puts totals over the rail columns.
                listSummary(
                    meta: meta, filtered: !model.filters.isEmpty, folded: model.foldsProductGroups
                )
                .listRowInsets(
                    EdgeInsets(
                        top: CubbyTokens.Space.xs, leading: CubbyTokens.Space.md,
                        bottom: CubbyTokens.Space.xs, trailing: CubbyTokens.Space.md))
            }
        #endif
        if let sections = model.visibleSections {
            let actions = sectionActions(model)
            ForEach(sections) { section in
                Section {
                    if !section.isParentGroup, !model.isCollapsed(section) {
                        sectionRows(model, roots: section.rows, batches: model.rootBatches(in: section))
                    }
                } header: {
                    sectionHeader(section, model: model, actions: actions(section))
                        .listRowInsets(EdgeInsets())
                }
            }
        } else {
            sectionRows(model, roots: model.visibleRows, batches: model.rootBatches(in: nil))
        }
        loadMore(model)
    }

    private func sectionHeader(
        _ section: EntityListSection, model: GenericEntityListModel,
        actions: EntityListSectionHeader.Actions
    ) -> some View {
        EntityListSectionHeader(
            section: section, entity: key, icon: groupIcon(for: section, model: model),
            actions: actions,
            totals: EntityRowPresentation.railTotals(descriptor: descriptor, sums: section.sums)
        )
    }

    @ViewBuilder
    private func foldedGroupStatusRow(
        leaderID: String, load: GenericEntityListModel.FoldedMembersLoad,
        model: GenericEntityListModel
    ) -> some View {
        switch load {
        case .loading:
            FoldedProductGroupStatusRow(state: .loading)
        case .failed(let message):
            FoldedProductGroupStatusRow(
                state: .failed(
                    message,
                    retry: {
                        await model.retryFoldedGroup(leaderID: leaderID)
                    })
            )
        case .loaded:
            EmptyView()
        }
    }

    private func groupIcon(for section: EntityListSection, model: GenericEntityListModel) -> CubbyIcon? {
        let dimensions = model.groupDimensions
        guard !section.path.isEmpty, dimensions.indices.contains(section.depth) else { return nil }
        let key = dimensions[section.depth].key
        return descriptor.groupChoice(key)?.icon ?? descriptor.field(key)?.icon ?? .stack
    }

    /// A section's rows: flat, or nested under their declared parent with batch rows.
    @ViewBuilder
    private func sectionRows(
        _ model: GenericEntityListModel, roots: [EntityRow], batches: [ListBatch]
    ) -> some View {
        let contextFields = activeContextFields(model)
        if model.nests {
            let columns = EntityRowPresentation.defaultColumns(descriptor: descriptor)
            ForEach(model.treeNodes(roots: roots, batches: batches)) { node in
                switch node.content {
                case .record(let row):
                    listRow(row, columns: columns, contextFields: contextFields, node: node, model: model)
                case .batch(let batch):
                    BatchRow(
                        descriptor: descriptor, batch: batch, depth: node.depth, expanded: node.expanded
                    ) {
                        Task { await model.toggle(node: node.id) }
                    }
                    .recordListRowInsets()
                    .selectionDisabled()
                case .more, .loading, .failed:
                    TreeStatusRow(node: node, model: model).selectionDisabled()
                }
            }
        } else {
            listRows(roots, contextFields: contextFields, model: model)
        }
    }

    private func activeContextFields(_ model: GenericEntityListModel) -> Set<String> {
        guard model.sections != nil else { return [] }
        return Set(model.groupDimensions.map(\.key))
    }

    @ViewBuilder
    private func listRows(
        _ rows: [EntityRow], contextFields: Set<String> = [], model: GenericEntityListModel
    ) -> some View {
        let columns = EntityRowPresentation.defaultColumns(descriptor: descriptor)
        if model.foldsProductGroups {
            ForEach(model.foldedDisplayEntries(for: rows)) { entry in
                switch entry {
                case .foldedHeader(let leader, let fold, let expanded):
                    FoldedProductGroupRow(row: leader, fold: fold, expanded: expanded) {
                        toggleFoldedGroup(leader.id, model: model)
                    }
                    .recordListRowInsets()
                    .selectionDisabled()
                case .foldedStatus(let leaderID, let load):
                    foldedGroupStatusRow(leaderID: leaderID, load: load, model: model)
                        .selectionDisabled()
                case .foldedMember(let member):
                    FoldedGroupMemberChrome(diff: member.groupDiff) {
                        listRow(member, columns: columns, contextFields: contextFields, model: model)
                    }
                    #if os(iOS)
                        .tag(member.id)
                    #else
                        .tag(RecordSelection(key: key, id: member.id))
                    #endif
                case .row(let row):
                    listRow(row, columns: columns, contextFields: contextFields, model: model)
                }
            }
        } else {
            ForEach(rows) { row in
                listRow(row, columns: columns, contextFields: contextFields, model: model)
            }
        }
    }

    @ViewBuilder
    private func listRow(
        _ row: EntityRow, columns: [String], contextFields: Set<String>,
        node: EntityTreeNode? = nil, model: GenericEntityListModel
    ) -> some View {
        let placement = ActionPlacement(entity: descriptor, row: row)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            rowContent(row, columns: columns, contextFields: contextFields, placement: placement, node: node)
            {
                if let node { Task { await model.toggle(node: node.id) } }
            }
            if key == .product { PaidPriceCell(id: row.id, prices: prices, compact: true) }
        }
        #if os(iOS)
            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                ForEach(placement.leadingSwipe) { action in
                    PlacedActionItem(
                        action: action, key: key, row: row, runner: rowActions, inSwipe: true)
                }
            }
            // Delete confirms first, so a full swipe never runs a trailing action.
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                ForEach(placement.trailingSwipe) { action in
                    PlacedActionItem(
                        action: action, key: key, row: row, runner: rowActions, inSwipe: true)
                }
            }
            .tag(row.id)
        #endif
        .contextMenu {
            EntityRowContextMenu(
                placement: placement, key: key, row: row, runner: rowActions,
                onSelect: rowSelectAction)
        }
        .accessibilityIdentifier("browse.\(key.rawValue).row.\(row.id)")
    }

    /// The count with the entity's noun ("8 products"), then the summed rail columns' totals over
    /// their columns.
    private func listSummary(meta: ListPageMeta, filtered: Bool, folded: Bool = false) -> some View {
        let noun = (meta.totalCount == 1 ? descriptor.singular : descriptor.plural).lowercased()
        let count = meta.totalCount == nil ? countSummary(meta) : "\(countSummary(meta)) \(noun)"
        let tags = (filtered ? ["filtered"] : []) + (folded ? ["folded"] : [])
        return EntityListSummary(
            text: ([count] + tags).joined(separator: " · "),
            totals: EntityRowPresentation.railTotals(descriptor: descriptor, labels: meta.totalLabels))
    }

    @ViewBuilder
    private func loadMore(_ model: GenericEntityListModel) -> some View {
        if model.visibleHasMore {
            let nextPageError = model.isSearching ? model.searchModel?.nextPageError : model.nextPageError
            if let error = nextPageError { Text(error).foregroundStyle(.secondary) }
            Button {
                Task { await model.loadNextVisiblePage() }
            } label: {
                if model.isSearching
                    ? model.searchModel?.phase == .loading : model.activity == .loadingNextPage
                {
                    LoadingIndicator(label: "Loading more \(descriptor.plural)")
                } else {
                    Text(nextPageError == nil ? "Load more" : "Retry loading more")
                }
            }
            .disabled(model.isSearching ? model.searchModel?.phase != .loaded : model.activity != .idle)
            .accessibilityIdentifier("browse.\(key.rawValue).loadMore")
            // Scrolling to the row loads the next page; the button stays for retry after an error
            // (a failed page never auto-retries) and for VoiceOver.
            .onScrollVisibilityChange(threshold: 0.5) { visible in
                let idle = model.isSearching ? model.searchModel?.phase == .loaded : model.activity == .idle
                let noError =
                    model.isSearching ? model.searchModel?.nextPageError == nil : model.nextPageError == nil
                guard visible, idle, noError else { return }
                Task { await model.loadNextVisiblePage() }
            }
        }
    }

    /// One row: the optional row command, then the row's one link. While selecting, the row is
    /// plain so a tap toggles its selection mark.
    @ViewBuilder private func rowContent(
        _ row: EntityRow, columns: [String], contextFields: Set<String> = [],
        placement: ActionPlacement, node: EntityTreeNode? = nil,
        toggle: @escaping () -> Void = {}
    ) -> some View {
        let command = selection.isSelecting ? nil : placement.rowCommand
        HStack(spacing: 0) {
            if let node {
                TreeDisclosure(
                    depth: node.depth, expandable: node.expandable, expanded: node.expanded, title: row.title,
                    toggle: toggle)
            }
            if let command {
                LeadingRowCommand(
                    action: command,
                    busy: rowActions.busy,
                    accessibilityHidden: true,
                    accessibilityIdentifier: "browse.\(key.rawValue).command.\(command.id).\(row.id)"
                ) {
                    guard !isShowingPreviousSearchRows else { return }
                    rowActions.run(
                        command, key: key, row: row, appModel: appModel, openURL: openURL, select: { _ in })
                }
            }
            Group {
                #if os(macOS)
                    if usesBrowseSelection {
                        EntityRowView(
                            key: key, row: row, columns: columns, contextFields: contextFields,
                            showsFallbackImage: command == nil
                        )
                        .tag(RecordSelection(key: key, id: row.id))
                    } else {
                        rowLink(
                            row, columns: columns, contextFields: contextFields,
                            showsFallbackImage: command == nil)
                    }
                #else
                    if selection.isSelecting {
                        EntityRowView(key: key, row: row, columns: columns, contextFields: contextFields)
                    } else {
                        rowLink(
                            row, columns: columns, contextFields: contextFields,
                            showsFallbackImage: command == nil)
                    }
                #endif
            }
            .accessibilityHint(command.map(RowCommandGlyph.hint) ?? "")
            .accessibilityActions {
                if !isShowingPreviousSearchRows, let command, command.enabled {
                    Button(command.label) {
                        guard !isShowingPreviousSearchRows else { return }
                        rowActions.run(
                            command, key: key, row: row, appModel: appModel, openURL: openURL,
                            select: { _ in })
                    }
                }
            }
        }
        .recordListRowInsets(hasLeadingCommand: command != nil)
    }

    @ViewBuilder private func rowLink(
        _ row: EntityRow, columns: [String], contextFields: Set<String> = [],
        showsFallbackImage: Bool = true
    ) -> some View {
        let label = EntityRowView(
            key: key, row: row, columns: columns, contextFields: contextFields,
            showsFallbackImage: showsFallbackImage)
        #if os(iOS)
            // Keep the row and subsequent reference links on the same value-based path.
            // An item destination is restored above a new value push by NavigationStack.
            NavigationLink(value: Route.entityDetail(key, id: row.id)) { label }
                .navigationLinkIndicatorVisibility(.hidden)
                .buttonStyle(.plain)
        #else
            Button {
                open(RecordSelection(key: key, id: row.id))
            } label: {
                label
            }
            .buttonStyle(.plain)
        #endif
    }
}

private extension GenericEntityListModel {
    var visibleRows: [EntityRow] {
        isSearching ? (searchModel?.rows ?? []) : rows
    }

    var visibleSummary: ListPageMeta? {
        isSearching ? searchModel?.summaryMeta : summaryMeta
    }

    var visibleHasMore: Bool {
        isSearching ? (searchModel?.hasMore ?? false) : hasMore
    }

    func loadNextVisiblePage() async {
        if isSearching {
            await searchModel?.loadNextPage()
        } else {
            await loadNextPage()
        }
    }
}

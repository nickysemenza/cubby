#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import CubbyRecordWorkflows
    import SwiftUI

    enum InventoryShelfLayout: String, CaseIterable, Identifiable {
        case grid, rows

        var id: String { rawValue }
        var title: String { self == .grid ? "Grid" : "List" }
        var icon: CubbyIcon { self == .grid ? .grid : .list }
    }

    struct InventoryShelfView: View {
        @Environment(AppModel.self) private var appModel
        @Environment(\.horizontalSizeClass) private var horizontalSizeClass

        private var horizontalPadding: CGFloat {
            horizontalSizeClass == .compact ? CubbyTokens.Space.md : CubbyTokens.Space.xl
        }
        @Environment(\.dynamicTypeSize) private var typeSize
        @FocusState private var searchFocused: Bool
        @State private var model = InventoryShelfBrowserModel()
        @State private var writes = InventoryShelfWriteModel()
        @State private var actions = RecordActionPresenter(entity: .inventory)
        @State private var query: InventoryShelfQuery
        @State private var layout: InventoryShelfLayout
        @State private var searchText = ""
        @State private var visibleID: InventoryEntryCode?
        @State private var browsePositions = InventoryShelfBrowsePositions()
        @State private var detail: DetailDestination?
        @State private var edit: InventoryShelfEditorRequest?
        @State private var loadingAction = false
        @State private var creating = false
        @State private var showingOutfits = false
        @State private var openedRecord: RecordSelection?
        @State private var fullListFilters: EntityFilterState?
        @State private var pendingFullList: InventoryShelfFullList?
        @State private var selectedMaker: InventoryShelfMaker?

        private struct DetailDestination: Hashable {
            let item: InventoryShelfItem
            let scope: InventoryShelfScope
            let choices: InventoryShelfOutChoices?
        }

        private static let defaultPresentation = InventoryPresentation(
            layout: "rows",
            facets: ["category", "maker", "tag"],
            cardFields: ["location", "quantity", "category", "owner"],
            features: []
        )

        private let savedView: SavedView?
        private let presentation: InventoryPresentation
        private let onReturn: (() -> Void)?
        private let onCapture: (() -> Void)?
        private var isCloset: Bool { onReturn != nil }

        init(
            savedView: SavedView?, onReturn: (() -> Void)? = nil, onCapture: (() -> Void)? = nil
        ) {
            self.savedView = savedView
            self.onReturn = onReturn
            self.onCapture = onCapture
            let presentation = savedView?.inventoryPresentation ?? Self.defaultPresentation
            self.presentation = presentation
            _query = State(initialValue: .init(savedViewID: savedView?.id))  // state-init-ok
            let defaultLayout = InventoryShelfLayout(rawValue: presentation.layout) ?? .rows
            _layout = State(initialValue: defaultLayout)  // state-init-ok
        }

        private var title: String {
            isCloset ? "Wardrobe" : savedView?.label ?? EntityCatalog[.inventory].plural
        }
        private var summary: InventoryShelfOut? { model.loadedQuery == query ? model.summary : nil }
        private var visibleItems: [InventoryShelfItem] { model.loadedQuery == query ? model.items : [] }
        private var supportsOutfits: Bool { presentation.features.contains("outfits") }
        private var showsGarmentFields: Bool { presentation.features.contains("garment") }
        private var opensFullRecord: Bool { savedView?.inventoryPresentation?.layout == "rows" }

        private var facets: [InventoryShelfFacet] {
            presentation.facets.compactMap(InventoryShelfFacet.init(rawValue:))
        }

        private var quickAction: HeroActionPlan? {
            presentation.quickAction
                .flatMap(EntityHeroActionID.init(rawValue:))
                .flatMap { HeroActionRunner.plan(for: $0, on: .inventory) }
        }

        var body: some View {
            VStack(spacing: 0) {
                searchBar
                if facets.contains(.type),
                    model.loadedQuery?.scope == query.scope,
                    let types = model.summary?.facets.types,
                    types.contains(where: { $0.value != "@all" && $0.value != "@unknown" && $0.count > 0 })
                {
                    quickTypes(types)
                        .opacity(summary == nil ? 0 : 1)
                        .disabled(summary == nil)
                        .accessibilityHidden(summary == nil)
                }
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        results
                    }
                    .padding(.horizontal, horizontalPadding)
                    .padding(.bottom, CubbyTokens.Space.xl + CubbyTokens.touchTarget)
                    .frame(maxWidth: 920)
                    .frame(maxWidth: .infinity)
                }
                .scrollDismissesKeyboard(.interactively)
                .scrollPosition(id: $visibleID, anchor: .top)
                .refreshable { await refreshResults() }
            }
            .cubbyScreen()
            .background(CubbyTokens.canvas)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { toolbar }
            .navigationDestination(item: $detail) { destination in
                InventoryShelfDetailView(
                    initial: destination.item,
                    choices: destination.choices,
                    scope: destination.scope,
                    writes: writes,
                    filterMaker: applyMaker,
                    showsWardrobeActions: showsGarmentFields
                )
            }
            .navigationDestination(isPresented: $showingOutfits) {
                WardrobePairingDestination()
            }
            .navigationDestination(item: $openedRecord) { record in
                RouteDestinationView(route: .entityDetail(record.key, id: record.id), stack: .local)
            }
            .navigationDestination(item: $fullListFilters) { filters in
                fullListDestination(filters: filters)
            }
            .confirmationDialog(
                "Open full list?",
                isPresented: Binding(
                    get: { pendingFullList != nil },
                    set: { if !$0 { pendingFullList = nil } }
                ),
                titleVisibility: .visible,
                presenting: pendingFullList
            ) { request in
                Button("Open full list") { fullListFilters = request.filters }
                Button("Cancel", role: .cancel) {}
            } message: { request in
                Text(
                    "The full list will omit filters for \(request.omitted.formatted(.list(type: .and)))."
                )
            }
            .sheet(item: $edit) { request in
                InventoryShelfEditorSheet(request: request, writes: writes, choices: summary?.choices)
            }
            .sheet(isPresented: $creating) {
                EntityEditorSheet(key: .inventory, mode: .create(prefill: [:])) { _ in
                    Task { await refreshResults() }
                }
            }
            .recordActionPresentation(actions, onFinished: { _, _ in })
            .safeAreaInset(edge: .bottom, spacing: 0) { InventoryShelfNotice(writes: writes) }
            .onChange(of: searchText) { _, newValue in updateSearch(newValue) }
            .task(id: query) {
                await loadQuery(query)
            }
            .reloadsForEntityChanges(of: [.inventory, .product, .productCategory, .location, .vendor, .task])
            {
                guard model.loadedQuery == query else { return }
                await refreshResults()
            }
            .reloadsForImageChanges { _ in
                guard model.loadedQuery == query else { return }
                Task { await refreshResults() }
            }
            .onDisappear { searchFocused = false }
            .accessibilityIdentifier(screenID)
        }

        private var screenID: String { "browse.inventory.\(savedView?.id ?? "shelf")" }
        private var controlsID: String { savedView?.id ?? "inventory" }

        private var searchBar: some View {
            HStack(spacing: CubbyTokens.Space.sm) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    Image(.search)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .accessibilityHidden(true)
                    TextField("Search \(title.lowercased())", text: $searchText)
                        .focused($searchFocused)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                        .onSubmit { searchFocused = false }
                        .accessibilityIdentifier("\(controlsID).search")
                    if !searchText.isEmpty {
                        Button {
                            searchText = ""
                        } label: {
                            Image(.clear)
                                .foregroundStyle(CubbyTokens.foregroundSecondary)
                                .frame(width: CubbyTokens.touchTarget, height: CubbyTokens.touchTarget)
                                .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Clear search")
                        .padding(.trailing, -CubbyTokens.Space.sm)
                    }
                }
                .font(.subheadline)
                .padding(.horizontal, CubbyTokens.Space.md)
                .frame(minHeight: CubbyTokens.touchTarget)
                .background(CubbyTokens.surface, in: .rect(cornerRadius: CubbyTokens.Radius.sheet))
                .overlay {
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet)
                        .strokeBorder(searchFocused ? CubbyTokens.interaction : CubbyTokens.hairline)
                        .allowsHitTesting(false)
                }

                filterMenu
            }
            .padding(.vertical, CubbyTokens.Space.xs)
            .padding(.horizontal, horizontalPadding)
            .frame(maxWidth: 920)
        }

        private var filterMenu: some View {
            Menu {
                Picker("Owner scope", selection: queryBinding(\.scope)) {
                    Text(isCloset ? "My clothes" : "View default").tag(nil as InventoryShelfScope?)
                    ForEach(InventoryShelfScope.allCases.filter { !isCloset || $0 != .me }, id: \.self) {
                        scope in
                        Text(scope.inventoryShelfLabel).tag(Optional(scope))
                    }
                }
                if let summary {
                    ForEach(facets) { facet in
                        let choices = facet.choices(in: summary)
                        if choices.count > 1 {
                            facetMenu(facet, choices: choices)
                        }
                    }
                    if facets.contains(.color), query.color != nil, query.color != "@unknown" {
                        Toggle("Include nearby colors", isOn: queryBinding(\.includeNearbyColors))
                    }
                }
                if query.hasFilters {
                    Button("Clear filters", systemImage: CubbyIcon.close.systemName) {
                        updateQuery { $0.clearFilters() }
                    }
                }
            } label: {
                Image(.filter)
                    .font(.title3)
                    .foregroundStyle(CubbyTokens.interaction)
                    .frame(width: CubbyTokens.touchTarget, height: CubbyTokens.touchTarget)
                    .background(
                        query.hasFilters || query.scope != nil
                            ? CubbyTokens.linkSurface : CubbyTokens.surface,
                        in: .rect(cornerRadius: CubbyTokens.Radius.sheet)
                    )
                    .overlay {
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet)
                            .strokeBorder(CubbyTokens.hairline)
                            .allowsHitTesting(false)
                    }
            }
            .accessibilityLabel("Filter \(title.lowercased())")
            .accessibilityValue((query.scope ?? summary?.scope)?.inventoryShelfLabel ?? "View default")
            .accessibilityIdentifier("\(controlsID).filters")
        }

        private func facetMenu(_ facet: InventoryShelfFacet, choices: [InventoryShelfFacetChoice])
            -> some View
        {
            let chosen = choices.dropFirst().first { $0.value == query[keyPath: facet.selection] }
            return Menu {
                // The response puts its clear option first. A real tag may also be named "@all".
                if let all = choices.first {
                    facetChoice(all, facet: facet, value: nil)
                }
                ForEach(Array(choices.dropFirst()), id: \.value) { choice in
                    facetChoice(choice, facet: facet, value: choice.value)
                }
            } label: {
                if let shade = chosen?.hex {
                    Label {
                        Text(facet.title)
                    } icon: {
                        Image(menuSwatch: shade)
                    }
                } else {
                    Text(facet.title)
                }
            }
        }

        private func facetChoice(
            _ choice: InventoryShelfFacetChoice, facet: InventoryShelfFacet, value: String?
        ) -> some View {
            let label = "\(choice.label) (\(choice.count.formatted(.number)))"
            // A toggle checks the chosen row and leaves its image free for the shade.
            return Toggle(
                isOn: Binding(
                    get: { query[keyPath: facet.selection] == value },
                    set: { _ in setFacet(facet, to: value) })
            ) {
                if let shade = choice.hex {
                    Label {
                        Text(label)
                    } icon: {
                        Image(menuSwatch: shade)
                    }
                } else {
                    Text(label)
                }
            }
        }

        private func quickTypes(_ choices: [InventoryShelfFacetChoice]) -> some View {
            ScrollView(.horizontal) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    ForEach(choices, id: \.value) { choice in
                        let type = choice.value == "@all" ? nil : choice.value
                        Button {
                            setFacet(.type, to: type)
                        } label: {
                            InventoryShelfPill(
                                title: type == nil ? "All" : choice.label, selected: type == query.type)
                        }
                        .buttonStyle(.plain)
                        .accessibilityValue(recordCount(choice.count))
                        .accessibilityAddTraits(type == query.type ? .isSelected : [])
                    }
                }
                .padding(.horizontal, horizontalPadding)
            }
            .scrollIndicators(.hidden)
            .frame(maxWidth: 920)
        }

        @ViewBuilder
        private var results: some View {
            if let summary {
                let filtered = query.hasFilters || !query.text.isEmpty || query.scope != nil
                if isCloset || filtered {
                    HStack {
                        Text(
                            query.text.isEmpty
                                ? (filtered ? "Filtered items" : "My clothes") : "Search results"
                        )
                        .font(.subheadline.weight(.semibold))
                        .accessibilityAddTraits(.isHeader)
                        Spacer()
                        Text(
                            isCloset ? inventoryShelfPieceCount(summary.quantity) : recordCount(summary.count)
                        )
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                    .padding(.top, CubbyTokens.Space.sm)
                    if filtered { activeFilters(summary) }
                }
                if let error = model.loadError {
                    InlineLoadFailure(diagnostic: .from(message: error), isRetrying: model.isLoading) {
                        await refreshResults()
                    }
                    .padding(.vertical, CubbyTokens.Space.sm)
                }
                if visibleItems.isEmpty {
                    emptyState
                } else {
                    items
                    pagination
                }
            } else if !model.isLoading, model.failedQuery == query, let error = model.loadError {
                LoadFailureView(title: title.lowercased(), message: error) {
                    await loadQuery(query, debounce: false)
                }
            } else {
                LoadingIndicator.screen(label: "Loading \(title.lowercased())")
            }
        }

        private func activeFilters(_ summary: InventoryShelfOut) -> some View {
            ScrollView(.horizontal) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    if let scope = query.scope {
                        removeFilter(scope.inventoryShelfLabel) { $0.scope = nil }
                    }
                    ForEach(InventoryShelfFacet.allCases) { facet in
                        if let value = query[keyPath: facet.selection] {
                            let choice = facet.choices(in: summary).dropFirst().first {
                                $0.value == value
                            }
                            removeFilter(
                                choice?.label ?? facetLabel(facet, value: value),
                                swatch: choice?.hex.map { ColorSwatch(hexes: [$0], size: .small) }
                            ) {
                                $0[keyPath: facet.selection] = nil
                                if facet == .color { $0.includeNearbyColors = false }
                            }
                        }
                    }
                    if query.includeNearbyColors {
                        removeFilter("Nearby colors") { $0.includeNearbyColors = false }
                    }
                }
            }
            .scrollIndicators(.hidden)
        }

        /// Names a chosen filter the current choices no longer include.
        private func facetLabel(_ facet: InventoryShelfFacet, value: String) -> String {
            if facet == .maker, let selectedMaker, selectedMaker.id == value {
                return selectedMaker.name
            }
            if facet == .size {
                if value == "@unknown" { return "No size" }
                if value.hasPrefix("size:") { return String(value.dropFirst(5)) }
                return value
            }
            return facet == .tag ? value : facet.title
        }

        private func removeFilter(
            _ title: String, swatch: ColorSwatch? = nil,
            action: @escaping (inout InventoryShelfQuery) -> Void
        ) -> some View {
            Button {
                updateQuery(action)
            } label: {
                InventoryShelfPill(title: title, selected: true, swatch: swatch, icon: .close)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove \(title) filter")
        }

        @ViewBuilder
        private var items: some View {
            if layout == .grid {
                let column = GridItem(
                    .adaptive(minimum: typeSize.isAccessibilitySize ? 265 : 150),
                    spacing: CubbyTokens.Space.md, alignment: .topLeading)
                LazyVGrid(columns: [column], alignment: .leading, spacing: CubbyTokens.Space.md) {
                    ForEach(visibleItems, id: \.id, content: tile)
                }
                .scrollTargetLayout()
                .padding(.top, CubbyTokens.Space.sm)
            } else {
                LazyVStack(spacing: CubbyTokens.Space.xs) {
                    ForEach(visibleItems, id: \.id, content: tile)
                }
                .scrollTargetLayout()
                .padding(.top, CubbyTokens.Space.sm)
            }
        }

        private func tile(_ item: InventoryShelfItem) -> some View {
            InventoryShelfTile(
                item: item,
                layout: layout,
                fields: presentation.cardFields,
                showGarmentFields: showsGarmentFields,
                showExtraOwner: summary?.scope == .all || summary?.scope == .mineAndShared,
                selectedTag: query.tag
            ) {
                if opensFullRecord { openRecord(item) } else { openStock(item) }
            } filterMaker: { maker in
                applyMaker(maker)
            } editColor: {
                searchFocused = false
                edit = InventoryShelfEditorRequest(item: item, section: .color)
            } editSize: {
                searchFocused = false
                edit = InventoryShelfEditorRequest(item: item, section: .size)
            } action: {
                if let quickAction {
                    Button {
                        Task { await runQuickAction(quickAction, on: item) }
                    } label: {
                        Label(quickAction.label, icon: quickAction.symbol)
                    }
                    .font(.subheadline)
                    .buttonStyle(.bordered)
                    .frame(minHeight: CubbyTokens.touchTarget)
                    .disabled(loadingAction || actions.isBusy)
                    .accessibilityHint(item.title)
                }
            }
            .contextMenu {
                if opensFullRecord {
                    Button("Open stock details", systemImage: CubbyIcon.inventory.systemName) {
                        openStock(item)
                    }
                    if item.canEdit {
                        Button("Edit stock tags", systemImage: CubbyIcon.tags.systemName) {
                            searchFocused = false
                            edit = InventoryShelfEditorRequest(item: item, section: .tags)
                        }
                    }
                } else {
                    Button("Open inventory record", systemImage: CubbyIcon.inventory.systemName) {
                        openRecord(item)
                    }
                }
            }
        }

        @ViewBuilder
        private var pagination: some View {
            if model.isPaging {
                LoadingIndicator.spinner(label: "Loading more items")
                    .padding(CubbyTokens.Space.lg)
            } else if let error = model.pageError {
                InlineLoadFailure(diagnostic: .from(message: error)) {
                    await model.loadMore(query, client: appModel.client)
                }
                .padding(.vertical)
            } else if model.nextOffset != nil {
                Button("Load more items") {
                    Task { await model.loadMore(query, client: appModel.client) }
                }
                .buttonStyle(.bordered)
                .padding(.vertical)
                .disabled(model.isLoading)
            }
        }

        private var emptyState: some View {
            let filtered = query.hasFilters || !query.text.isEmpty || query.scope != nil
            return EmptyState(
                filtered ? "No matching items" : "No items in this view",
                icon: filtered ? .search : .inventory,
                style: .page
            ) {
                if !query.text.isEmpty {
                    Button("Clear search") { searchText = "" }.buttonStyle(.bordered)
                }
                if query.hasFilters || query.scope != nil {
                    Button("Reset filters") {
                        updateQuery {
                            $0.clearFilters()
                            $0.scope = nil
                        }
                    }
                    .buttonStyle(.bordered)
                }
            }
        }

        @ToolbarContentBuilder
        private var toolbar: some ToolbarContent {
            if let onReturn {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cubby", systemImage: CubbyIcon.back.systemName, action: onReturn)
                        .accessibilityIdentifier("wardrobe.return")
                }
            } else {
                savedViewsToolbar
            }
            if !isCloset, EntityKey.inventory.nativeActions.contains(.create) {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("New inventory item", systemImage: CubbyIcon.add.systemName) {
                        searchFocused = false
                        creating = true
                    }
                    .accessibilityIdentifier("browse.inventory.create")
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    if isCloset {
                        NavigationLink {
                            WardrobeInsightsView()
                        } label: {
                            Label("Wardrobe insights", icon: .insights)
                        }
                    }
                    Picker("Layout", selection: $layout) {
                        ForEach(InventoryShelfLayout.allCases) { choice in
                            Label(choice.title, icon: choice.icon).tag(choice)
                        }
                    }
                    if supportsOutfits {
                        Button("Outfit ideas") {
                            searchFocused = false
                            showingOutfits = true
                        }
                    }
                    Button("Open full list", systemImage: CubbyIcon.list.systemName) {
                        openFullList()
                    }
                } label: {
                    Label("Inventory controls", icon: .more)
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("Capture", systemImage: CubbyIcon.camera.systemName) {
                    searchFocused = false
                    if let onCapture {
                        onCapture()
                    } else {
                        appModel.navigator.openCamera(mode: nil)
                    }
                }
                .accessibilityHint("Opens the camera to photograph or scan")
                .accessibilityIdentifier("capture.toolbar")
            }
        }

        private var savedViewsToolbar: some ToolbarContent {
            ToolbarItem(placement: .principal) {
                Menu {
                    if savedView != nil {
                        Button("Inventory") { openView(nil) }
                    }
                    ForEach(EntityCatalog[.inventory].presentation.savedViews) { view in
                        Button {
                            openView(view.id)
                        } label: {
                            if view.id == savedView?.id {
                                Label(view.label, icon: .check)
                            } else {
                                Text(view.label)
                            }
                        }
                        .accessibilityIdentifier("browse.inventory.saved-view.\(view.id)")
                    }
                } label: {
                    HStack(spacing: CubbyTokens.Space.xs) {
                        Text(title)
                            .font(.headline)
                            .lineLimit(1)
                        Image(.chevronDown)
                            .font(.caption2.weight(.semibold))
                            .accessibilityHidden(true)
                    }
                }
                .accessibilityLabel("Saved inventory views")
                .accessibilityValue(title)
                .accessibilityIdentifier("browse.inventory.saved-views")
            }
        }

        private func openFullList() {
            searchFocused = false
            var current = query
            current.text = normalizedSearch(searchText)
            let request = current.fullList(savedView: savedView)
            if request.omitted.isEmpty {
                fullListFilters = request.filters
            } else {
                pendingFullList = request
            }
        }

        private func fullListDestination(filters: EntityFilterState) -> some View {
            let descriptor = EntityCatalog[.inventory]
            let model = GenericEntityListModel(
                descriptor: descriptor, client: appModel.client,
                sort: savedView?.sortParameter,
                filters: filters,
                view: savedView?.listView(in: descriptor) ?? descriptor.presentation.listViews.first
                    ?? .table,
                groupDimensions: savedView?.groupBy, nativePresentation: true
            )
            model.catchUp.images = appModel.imageChanges.revision
            return EntityListView(
                key: .inventory, filters: filters, savedViewID: savedView?.id, model: model,
                usesInventoryShelf: false
            )
        }

        private func openView(_ id: String?) {
            guard id != savedView?.id else { return }
            searchFocused = false
            appModel.navigator.push(.entityList(.inventory, savedView: id))
        }

        private func openStock(_ item: InventoryShelfItem) {
            guard let summary else { return }
            searchFocused = false
            detail = DetailDestination(item: item, scope: summary.scope, choices: summary.choices)
        }

        private func openRecord(_ item: InventoryShelfItem) {
            searchFocused = false
            if isCloset {
                openedRecord = RecordSelection(key: .inventory, id: item.id.rawValue)
            } else {
                appModel.navigator.push(.entityDetail(.inventory, id: item.id.rawValue))
            }
        }

        private func runQuickAction(_ plan: HeroActionPlan, on item: InventoryShelfItem) async {
            guard !loadingAction, !actions.isBusy else { return }
            searchFocused = false
            loadingAction = true
            defer { loadingAction = false }
            do {
                guard let row = try await appModel.client.row(EntityCatalog[.inventory], id: item.id.rawValue)
                else {
                    await refreshResults()
                    return
                }
                if let id = presentation.quickAction,
                    let availability = row.actionAvailability?.first(where: { $0.id == id }),
                    !availability.enabled
                {
                    appModel.presentDiagnostic(
                        .from(message: availability.reason ?? "This action is unavailable."))
                    return
                }
                actions.start(plan, row: row, appModel: appModel) { _, _ in }
            } catch {
                appModel.handle(error, context: "inventory.quickAction") {
                    await runQuickAction(plan, on: item)
                }
            }
        }

        private func recordCount(_ count: Int) -> String {
            count == 1 ? "1 inventory item" : "\(count.formatted(.number)) inventory items"
        }

        private func applyMaker(_ maker: InventoryShelfMaker) {
            selectedMaker = maker
            setFacet(.maker, to: maker.id)
        }

        private func setFacet(_ facet: InventoryShelfFacet, to value: String?) {
            searchFocused = false
            updateQuery {
                $0[keyPath: facet.selection] = value
                if facet == .color, value == nil || value == "@unknown" { $0.includeNearbyColors = false }
            }
        }

        private func updateSearch(_ value: String) {
            updateQuery { $0.text = normalizedSearch(value) }
        }

        private func normalizedSearch(_ value: String) -> String {
            String(value.trimmingCharacters(in: .whitespacesAndNewlines).prefix(240))
        }

        private func queryBinding<Value>(_ keyPath: WritableKeyPath<InventoryShelfQuery, Value>) -> Binding<
            Value
        > {
            Binding(
                get: { query[keyPath: keyPath] },
                set: { value in
                    updateQuery { $0[keyPath: keyPath] = value }
                }
            )
        }

        private func updateQuery(_ update: (inout InventoryShelfQuery) -> Void) {
            var next = query
            update(&next)
            guard next != query else { return }
            if model.loadedQuery == query {
                browsePositions.save(query, id: visibleID, depth: model.browsingDepth)
            }
            visibleID = nil
            query = next
        }

        private func loadQuery(_ requested: InventoryShelfQuery, debounce: Bool = true) async {
            if debounce, model.loadedQuery?.text != requested.text, !requested.text.isEmpty {
                try? await Task.sleep(for: .milliseconds(250))
            }
            guard !Task.isCancelled, requested == query else { return }
            let restore = browsePositions[requested]
            if model.loadedQuery == requested, restore == nil {
                await refreshResults()
            } else {
                await model.load(requested, client: appModel.client, minimumDepth: restore?.depth)
            }
            guard !Task.isCancelled, requested == query, model.loadedQuery == requested,
                model.failedQuery != requested
            else { return }
            if let restore {
                visibleID = restore.id.flatMap { id in model.items.contains { $0.id == id } ? id : nil }
                browsePositions.remove(requested)
            }
        }

        private func refreshResults() async {
            let requested = query
            let previous = visibleItems.map(\.id)
            let fallback = visibleID
            await model.load(requested, client: appModel.client)
            guard !Task.isCancelled, requested == query, model.loadedQuery == requested,
                let anchor = visibleID ?? fallback, previous.contains(anchor)
            else { return }
            let updated = model.items.map(\.id)
            if visibleID == nil || !updated.contains(anchor) {
                visibleID = InventoryShelfBrowserModel.replacementAnchor(
                    anchor, before: previous, after: updated)
            }
        }
    }
#endif

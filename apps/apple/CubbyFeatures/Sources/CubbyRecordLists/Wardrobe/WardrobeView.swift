#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import CubbyRecordWorkflows
    import SwiftUI

    struct WardrobeView: View {
        @Environment(AppModel.self) private var appModel
        @Environment(\.dynamicTypeSize) private var typeSize
        @FocusState private var searchFocused: Bool
        @State private var model = WardrobeBrowserModel()
        @State private var writes = WardrobeWriteModel()
        @State private var query = WardrobeQuery()
        @State private var searchText = ""
        @State private var visibleID: InventoryEntryCode?
        @State private var browsePositions = WardrobeBrowsePositions()
        @State private var detail: DetailDestination?
        @State private var edit: WardrobeEditorRequest?
        @State private var creating = false
        @State private var showingOutfits = false

        private struct DetailDestination: Hashable {
            let item: WardrobeItem
        }

        private var summary: WardrobeOut? { model.loadedQuery == query ? model.summary : nil }
        private var visibleItems: [WardrobeItem] { model.loadedQuery == query ? model.items : [] }

        var body: some View {
            VStack(spacing: 0) {
                searchBar
                if model.loadedQuery?.scope == query.scope,
                    let types = model.summary?.facets.types,
                    types.contains(where: { $0.value != "@all" && $0.value != "@unknown" && $0.quantity > 0 })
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
                    .padding(.horizontal, CubbyTokens.Space.xl)
                    .padding(.bottom, CubbyTokens.Space.xl + CubbyTokens.touchTarget)
                    .frame(maxWidth: 920)
                    .frame(maxWidth: .infinity)
                }
                .scrollDismissesKeyboard(.interactively)
                .scrollPosition(id: $visibleID, anchor: .top)
                .refreshable { await refreshGrid() }
            }
            .cubbyScreen()
            .background(CubbyTokens.canvas)
            .navigationTitle("Wardrobe")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { toolbar }
            .navigationDestination(item: $detail) { destination in
                WardrobeDetailView(
                    initial: destination.item,
                    choices: summary?.choices,
                    scope: query.scope,
                    writes: writes,
                    filterMaker: applyMaker
                )
            }
            .navigationDestination(isPresented: $showingOutfits) {
                WardrobeOutfitView()
            }
            .sheet(item: $edit) { request in
                WardrobeEditorSheet(request: request, writes: writes, choices: summary?.choices)
            }
            .sheet(isPresented: $creating) {
                EntityEditorSheet(key: .inventory, mode: .create(prefill: [:])) { _ in }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { WardrobeNotice(writes: writes) }
            .onChange(of: searchText) { _, newValue in updateSearch(newValue) }
            .task(id: query) {
                await loadQuery(query)
            }
            .reloadsForEntityChanges(of: [.inventory, .product, .vendor, .task]) {
                guard model.loadedQuery == query else { return }
                await refreshGrid()
            }
            .reloadsForImageChanges { _ in
                guard model.loadedQuery == query else { return }
                Task { await refreshGrid() }
            }
            .onDisappear { searchFocused = false }
            .accessibilityIdentifier("browse.inventory.wardrobe")
        }

        private var searchBar: some View {
            HStack(spacing: CubbyTokens.Space.sm) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    Image(.search)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .accessibilityHidden(true)
                    TextField(
                        query.scope == .me ? "Search my wardrobe" : "Search wardrobe",
                        text: $searchText
                    )
                    .focused($searchFocused)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .onSubmit { searchFocused = false }
                    .accessibilityIdentifier("wardrobe.search")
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
            .padding(.horizontal, CubbyTokens.Space.xl)
            .frame(maxWidth: 920)
        }

        private var filterMenu: some View {
            Menu {
                scopePicker
                if let summary {
                    facetMenu("Type", rows: summary.facets.types, selection: query.type) { type in
                        updateQuery { $0.type = type }
                    }
                    facetMenu("Maker", rows: summary.facets.makers, selection: query.maker) { maker in
                        updateQuery { $0.maker = maker }
                    }
                    facetMenu("Color", rows: summary.facets.colors, selection: query.color) { color in
                        updateQuery { $0.color = color }
                    }
                    facetMenu(
                        "Garment actions", rows: summary.facets.actions, selection: query.action?.rawValue
                    ) { action in
                        updateQuery { $0.action = action.map(WardrobeAction.init(rawValue:)) }
                    }
                    Toggle("Include nearby colors", isOn: queryBinding(\.includeNearbyColors))
                }
                if query.hasFilters || query.includeNearbyColors {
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
                        query.hasFilters ? CubbyTokens.linkSurface : CubbyTokens.surface,
                        in: .rect(cornerRadius: CubbyTokens.Radius.sheet)
                    )
                    .overlay {
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet)
                            .strokeBorder(CubbyTokens.hairline)
                            .allowsHitTesting(false)
                    }
            }
            .accessibilityLabel("Filter wardrobe")
            .accessibilityValue(query.scope.wardrobeLabel)
            .accessibilityIdentifier("wardrobe.filters")
        }

        private var scopePicker: some View {
            Picker("Scope", selection: queryBinding(\.scope)) {
                ForEach(WardrobeScope.allCases, id: \.self) { scope in
                    Text(scope.wardrobeLabel).tag(scope)
                }
            }
        }

        private func facetMenu(
            _ title: String, rows: [WardrobeFacetChoice], selection: String?,
            select: @escaping (String?) -> Void
        ) -> some View {
            Menu(title) {
                ForEach(rows, id: \.value) { row in
                    let value = row.value == "@all" ? nil : row.value
                    let label = "\(row.label) (\(row.quantity.formatted(.number)))"
                    Button {
                        select(value)
                    } label: {
                        if value == selection {
                            Label(label, icon: .check)
                        } else {
                            Text(label)
                        }
                    }
                    .accessibilityAddTraits(value == selection ? .isSelected : [])
                }
            }
        }

        private func quickTypes(_ choices: [WardrobeFacetChoice]) -> some View {
            ScrollView(.horizontal) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    ForEach(choices, id: \.value) { choice in
                        let type = choice.value == "@all" ? nil : choice.value
                        Button {
                            searchFocused = false
                            updateQuery { $0.type = type }
                        } label: {
                            WardrobePill(
                                title: type == nil ? "All" : choice.label, selected: type == query.type)
                        }
                        .buttonStyle(.plain)
                        .accessibilityValue(wardrobePieceCount(choice.quantity))
                        .accessibilityAddTraits(type == query.type ? .isSelected : [])
                    }
                }
                .padding(.horizontal, CubbyTokens.Space.xl)
            }
            .scrollIndicators(.hidden)
            .frame(maxWidth: 920)
        }

        @ViewBuilder
        private var results: some View {
            if let summary {
                if query.hasFilters || !query.text.isEmpty || query.scope != .me {
                    HStack {
                        Text(
                            query.hasFilters
                                ? "Filtered items"
                                : (query.text.isEmpty ? query.scope.wardrobeLabel : "Search results")
                        )
                        .font(.headline)
                        .accessibilityAddTraits(.isHeader)
                        Spacer()
                        Text(wardrobePieceCount(summary.quantity))
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                            .accessibilityValue(
                                summary.count == 1
                                    ? "1 inventory record" : "\(summary.count) inventory records")
                    }
                    .padding(.top, CubbyTokens.Space.sm)
                }
                activeFilters(summary)
                if let error = model.loadError {
                    InlineLoadFailure(diagnostic: .from(message: error), isRetrying: model.isLoading) {
                        await refreshGrid()
                    }
                    .padding(.vertical, CubbyTokens.Space.sm)
                }
                if visibleItems.isEmpty {
                    emptyState
                } else {
                    grid
                    pagination
                }
            } else if !model.isLoading, model.failedQuery == query, let error = model.loadError {
                LoadFailureView(title: "Couldn’t load wardrobe", message: error) {
                    await loadQuery(query, debounce: false)
                }
            } else {
                LoadingIndicator.screen(label: "Loading wardrobe")
            }
        }

        private func activeFilters(_ summary: WardrobeOut) -> some View {
            ScrollView(.horizontal) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    if query.scope != .me {
                        removeFilter(query.scope.wardrobeLabel) { $0.scope = .me }
                    }
                    if let type = query.type {
                        let title =
                            summary.facets.types.first { $0.value == type }?.label ?? wardrobeLabel(type)
                        removeFilter(title) { $0.type = nil }
                    }
                    if let maker = query.maker {
                        let title = summary.facets.makers.first { $0.value == maker }?.label ?? "Maker"
                        removeFilter(title) { $0.maker = nil }
                    }
                    if let color = query.color {
                        let title =
                            summary.facets.colors.first { $0.value == color }?.label ?? wardrobeLabel(color)
                        let hex = visibleItems.first { $0.colorFamily?.rawValue == color }?.colorSwatchHex
                        removeFilter(title, hex: hex) { $0.color = nil }
                    }
                    if let action = query.action {
                        let title =
                            summary.facets.actions.first { $0.value == action.rawValue }?.label
                            ?? wardrobeLabel(action.rawValue)
                        removeFilter(title) { $0.action = nil }
                    }
                    if query.includeNearbyColors {
                        removeFilter("Nearby colors") { $0.includeNearbyColors = false }
                    }
                }
            }
            .scrollIndicators(.hidden)
        }

        private func removeFilter(
            _ title: String, hex: String? = nil, action: @escaping (inout WardrobeQuery) -> Void
        )
            -> some View
        {
            Button {
                updateQuery(action)
            } label: {
                WardrobePill(title: title, selected: true, swatchHex: hex, icon: .close)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove \(title) filter")
        }

        private var grid: some View {
            let column = GridItem(
                .adaptive(minimum: typeSize.isAccessibilitySize ? 265 : 150),
                spacing: CubbyTokens.Space.md, alignment: .topLeading)
            return LazyVGrid(columns: [column], alignment: .leading, spacing: CubbyTokens.Space.md) {
                ForEach(visibleItems, id: \.id) { item in
                    WardrobeTile(item: item, showsOwner: query.scope == .all) {
                        searchFocused = false
                        detail = DetailDestination(item: item)
                    } filterBrand: { maker in
                        applyMaker(maker)
                    } editColor: {
                        searchFocused = false
                        edit = WardrobeEditorRequest(item: item, section: .color)
                    }
                }
            }
            .scrollTargetLayout()
            .padding(.top, CubbyTokens.Space.sm)
        }

        @ViewBuilder
        private var pagination: some View {
            if model.isPaging {
                LoadingIndicator.spinner(label: "Loading more garments")
                    .padding(CubbyTokens.Space.lg)
            } else if let error = model.pageError {
                InlineLoadFailure(diagnostic: .from(message: error)) {
                    await model.loadMore(query, client: appModel.client)
                }
                .padding(.vertical)
            } else if model.nextOffset != nil {
                Button("Load more garments") {
                    Task { await model.loadMore(query, client: appModel.client) }
                }
                .buttonStyle(.bordered)
                .padding(.vertical)
                .disabled(model.isLoading)
            }
        }

        private var emptyState: some View {
            let filtered = query.hasFilters || !query.text.isEmpty
            return CubbyEmptyState(
                filtered ? "No matching items" : "No garments in this wardrobe",
                icon: filtered ? .search : .apparel,
                style: .page
            ) {
                if !query.text.isEmpty {
                    Button("Clear search") { searchText = "" }.buttonStyle(.bordered)
                }
                if query.hasFilters {
                    Button("Clear filters") { updateQuery { $0.clearFilters() } }.buttonStyle(.bordered)
                }
                if !filtered {
                    NavigationLink("Open full inventory", value: Route.entityList(.inventory))
                        .buttonStyle(.bordered)
                }
            }
        }

        @ToolbarContentBuilder
        private var toolbar: some ToolbarContent {
            if EntityKey.inventory.nativeActions.contains(.create) {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("New Inventory", systemImage: CubbyIcon.add.systemName) {
                        searchFocused = false
                        creating = true
                    }
                    .accessibilityIdentifier("browse.inventory.create")
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("Outfit ideas") {
                        searchFocused = false
                        showingOutfits = true
                    }
                    scopePicker
                    Button {
                        searchFocused = false
                        appModel.navigator.push(.entityList(.inventory))
                    } label: {
                        Label("Open full inventory", icon: .inventory)
                    }
                } label: {
                    Label("Wardrobe controls", icon: .more)
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("Capture", systemImage: CubbyIcon.camera.systemName) {
                    searchFocused = false
                    appModel.navigator.openCamera(mode: nil)
                }
                .accessibilityHint("Opens the camera to scan, count, or photograph")
                .accessibilityIdentifier("capture.toolbar")
            }
        }

        private func applyMaker(_ maker: WardrobeMaker) {
            searchFocused = false
            updateQuery { $0.maker = maker.id }
        }

        private func updateSearch(_ value: String) {
            let text = String(value.trimmingCharacters(in: .whitespacesAndNewlines).prefix(240))
            updateQuery { $0.text = text }
        }

        private func queryBinding<Value>(_ keyPath: WritableKeyPath<WardrobeQuery, Value>) -> Binding<Value> {
            Binding(
                get: { query[keyPath: keyPath] },
                set: { value in
                    updateQuery { $0[keyPath: keyPath] = value }
                })
        }

        private func updateQuery(_ update: (inout WardrobeQuery) -> Void) {
            var next = query
            update(&next)
            guard next != query else { return }
            if model.loadedQuery == query {
                browsePositions.save(query, id: visibleID, depth: model.browsingDepth)
            }
            query = next
        }

        private func loadQuery(_ requested: WardrobeQuery, debounce: Bool = true) async {
            if debounce, model.loadedQuery?.text != requested.text, !requested.text.isEmpty {
                try? await Task.sleep(for: .milliseconds(250))
            }
            guard !Task.isCancelled, requested == query else { return }
            let restore = browsePositions[requested]
            if model.loadedQuery == requested, restore == nil {
                await refreshGrid()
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

        private func refreshGrid() async {
            let requested = query
            let previous = visibleItems.map(\.id)
            let fallback = visibleID
            await model.load(requested, client: appModel.client)
            guard !Task.isCancelled, requested == query, model.loadedQuery == requested,
                let anchor = visibleID ?? fallback, previous.contains(anchor)
            else { return }
            let updated = model.items.map(\.id)
            if visibleID == nil || !updated.contains(anchor) {
                visibleID = WardrobeBrowserModel.replacementAnchor(anchor, before: previous, after: updated)
            }
        }
    }
#endif

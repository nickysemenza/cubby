import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordLists
import CubbyRecordUI
import SwiftUI

/// The Search tab: search-as-you-type across every intent-exposed entity, scoped by kind, with a
/// scanner sheet for the barcode/ISBN/label path on iOS (Mac resolves codes typed into the field).
/// Owns a `SearchModel` created per host, mirroring `CameraView`/`CameraModel`.
struct SearchView: View {
    @Environment(AppModel.self) private var model
    @State private var search: SearchModel?

    init(search: SearchModel? = nil) {
        // `search` is a test/preview injection seam; every production call site is
        // `SearchView()` with no argument, and this is the persistent Search tab root — never
        // re-presented via an item-keyed sheet with a changing `search` value.
        _search = State(initialValue: search)  // state-init-ok
    }

    var body: some View {
        Group {
            if let search {
                SearchContent(search: search)
            } else {
                LoadingIndicator.screen(label: "Loading Search")
            }
        }
        .task(id: model.host) {
            if search == nil { search = SearchModel(client: model.client) }
            if let search {
                applyPendingQuery(to: search)
                await search.start()
            }
        }
        .onChange(of: model.navigator.pendingSearchQuery) {
            if let search { applyPendingQuery(to: search) }
        }
    }

    /// An intent's fallback ("Find eggs" with no single match) lands here as prefilled text, not
    /// as an immediate server round trip — the same debounced watch a typed query goes through.
    private func applyPendingQuery(to search: SearchModel) {
        if let query = model.navigator.takeSearchQuery() { search.query = query }
    }
}

/// Plain-state search UI, split out so snapshot tests can render it directly (seeded via
/// `SearchModel`'s `#if DEBUG` preview initializer) without `SearchView`'s network-backed `.task`.
struct SearchContent: View {
    @Bindable var search: SearchModel
    @Environment(AppModel.self) private var model
    @Environment(\.dismissSearch) private var dismissSearch
    #if os(iOS)
        @State private var scanning = false
    #endif
    @State private var creatingProduct = false
    @State private var presentation = ListPresentationChoice.list
    @FocusState private var searchFieldFocused: Bool
    /// The last `navigator.focusSearchRequest` this view already acted on, so a fresh mount (the
    /// common case: switching to the Search tab normally) doesn't steal focus, while a request
    /// from ⌘F (`CubbyCommands`) does — whether it lands before this view exists (`.task` below)
    /// or after (`.onChange` below).
    @State private var lastHandledFocusRequest = 0

    /// The search-role tab supplies the field on iOS; pinning it in the drawer keeps it visible
    /// while results scroll. macOS has no drawer, so the toolbar field is the only placement.
    private static var searchPlacement: SearchFieldPlacement {
        #if os(iOS)
            .navigationBarDrawer(displayMode: .always)
        #else
            .automatic
        #endif
    }

    /// "Search Cubby" unscoped; "Search Products" (etc.) once a kind is picked from the toolbar
    /// menu below. A segmented `.searchScopes` control can't fit 15 kinds on iPhone without
    /// collapsing to "…", so the scope shows only here and in the menu.
    private var searchPrompt: String {
        guard let scope = search.scope else { return "Search Cubby" }
        return "Search \(EntityCatalog[scope].plural)"
    }

    var body: some View {
        content
            .cubbyScreen()
            .navigationTitle("Search")
            .searchable(text: $search.query, placement: Self.searchPlacement, prompt: searchPrompt)
            #if os(iOS)
                .searchToolbarBehavior(.minimize)
            #endif
            .searchFocused($searchFieldFocused)
            .accessibilityIdentifier("search.content")
            .onSubmit(of: .search) {
                Task { await handleSubmit() }
            }
            .scrollDismissesKeyboard(.immediately)
            .refreshControl { await search.refreshRecents() }
            .toolbar {
                ToolbarItem(placement: .navigation) {
                    searchOptions
                }
                #if os(iOS)
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Look up a code", systemImage: CubbyIcon.scanBarcode.systemName) {
                            scanning = true
                        }
                        .accessibilityHint("Scan or enter a barcode, ISBN, or label")
                        .accessibilityIdentifier("search.lookupCode")
                    }
                #endif
            }
            #if os(iOS)
                .sheet(isPresented: $scanning) {
                    ScanLookupSheet(onTextResolved: { search.query = $0 }).nativeSheet(.picker)
                }
            #endif
            .task { applyPendingFocusRequest() }
            .onChange(of: model.navigator.focusSearchRequest) { applyPendingFocusRequest() }
    }

    /// Handles ⌘F landing either before this view exists (the `.task` above, on first appearance)
    /// or after (the `.onChange` above, while it's already on screen) — see
    /// `lastHandledFocusRequest`'s doc comment for why both are needed.
    private func applyPendingFocusRequest() {
        let request = model.navigator.focusSearchRequest
        guard request != lastHandledFocusRequest else { return }
        lastHandledFocusRequest = request
        searchFieldFocused = true
    }

    @ViewBuilder
    private var content: some View {
        if let error = search.lookupError {
            LoadFailureView(title: "Couldn't look up code", message: error) {
                await handleSubmit()
            }
        } else if let outcome = search.lookupOutcome {
            ScrollView {
                codePanel(for: outcome)
                    .padding(CubbyTokens.Space.md)
            }
            .cubbyScreen()
        } else {
            switch search.phase {
            case .idle:
                emptyState
            case .searching:
                List { LoadingIndicator(label: "Searching") }.listStyle(.plain)
            case .results(let groups):
                if presentation == .list {
                    resultsList(groups)
                } else {
                    resultsGrid(groups, density: presentation)
                }
            case .empty:
                ContentUnavailableView.search(text: search.query)
            case .failed(let message):
                LoadFailureView(title: "Couldn't search Cubby", message: message) { search.retry() }
            }
        }
    }

    private var searchOptions: some View {
        Menu {
            Picker("Kind", selection: $search.scope) {
                Text("All").tag(EntityKey?.none)
                ForEach(EntityCatalog.intentExposed, id: \.key) { descriptor in
                    Label(descriptor.plural, icon: entitySymbol(for: descriptor.key))
                        .tag(EntityKey?.some(descriptor.key))
                }
            }
            Picker("View", selection: $presentation) {
                ForEach(ListPresentationChoice.allCases, id: \.self) { choice in
                    Label(choice.label, icon: choice.symbol).tag(choice)
                }
            }
        } label: {
            Label(
                "Search options",
                icon: .filter
            ).symbolVariant(search.scope == nil ? .none : .fill)
        }
    }

    @ViewBuilder
    private var emptyState: some View {
        if search.recents.isEmpty {
            Text("Find records by name, or enter a barcode, label, or Cubby link.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .padding(CubbyTokens.Space.lg)
        } else {
            List {
                Section("Recent records") {
                    ForEach(search.recents) { recent in
                        Button {
                            openEntity(recent.key, id: recent.row.id)
                        } label: {
                            EntityRowView(
                                key: recent.key, row: recent.row,
                                note: .init(EntityCatalog[recent.key].singular)
                            )
                            .frame(
                                maxWidth: .infinity, minHeight: CubbyTokens.touchTarget, alignment: .leading
                            )
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .recordListRowInsets()
                        .accessibilityIdentifier("search.recent.\(recent.id)")
                    }
                }
            }
            .recordListStyle()
        }
    }

    private func resultsList(_ groups: [SearchModel.ResultGroup]) -> some View {
        List(
            selection: Binding<RecordSelection?>(
                get: { model.navigator.selectedRecords[.search] },
                set: { model.navigator.selectRecord($0, in: .search) }
            )
        ) {
            ForEach(groups) { group in
                Section(group.heading ?? EntityCatalog[group.key].plural) {
                    ForEach(group.entries) { entry in
                        let hasSiblings = !entry.foldedSiblings.isEmpty
                        let isExpanded = search.expandedFoldedIDs.contains(entry.id)

                        #if os(macOS)
                            HStack(spacing: 0) {
                                SearchHitRow(hit: entry.hit)
                                if hasSiblings, let foldLabel = entry.foldLabel {
                                    foldedDisclosureButton(
                                        label: foldLabel,
                                        title: entry.hit.title,
                                        expanded: isExpanded
                                    ) {
                                        search.toggleFoldedGroup(entry.id)
                                    }
                                    .accessibilityIdentifier("search.result.expand.\(entry.id)")
                                }
                            }
                            .tag(RecordSelection(key: group.key, id: entry.id))
                            .recordListRowInsets()
                            .accessibilityIdentifier("search.result.\(entry.id)")
                        #else
                            HStack(spacing: 0) {
                                // Primary hit stays directly tappable; disclosure chevron sits outside this button.
                                Button {
                                    openEntity(group.key, id: entry.id)
                                } label: {
                                    SearchHitRow(hit: entry.hit)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if hasSiblings, let foldLabel = entry.foldLabel {
                                    foldedDisclosureButton(
                                        label: foldLabel,
                                        title: entry.hit.title,
                                        expanded: isExpanded
                                    ) {
                                        search.toggleFoldedGroup(entry.id)
                                    }
                                    .accessibilityIdentifier("search.result.expand.\(entry.id)")
                                }
                            }
                            .recordListRowInsets()
                            .accessibilityIdentifier("search.result.\(entry.id)")
                        #endif

                        if hasSiblings, isExpanded {
                            ForEach(entry.foldedSiblings) { sibling in
                                #if os(macOS)
                                    SearchFoldedSiblingRow(key: group.key, sibling: sibling)
                                        .tag(RecordSelection(key: group.key, id: sibling.id))
                                        .recordListRowInsets()
                                        .listRowBackground(CubbyTokens.well.opacity(0.45))
                                        .accessibilityIdentifier("search.result.sibling.\(sibling.id)")
                                #else
                                    Button {
                                        openEntity(group.key, id: sibling.id)
                                    } label: {
                                        SearchFoldedSiblingRow(key: group.key, sibling: sibling)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .recordListRowInsets()
                                    .listRowBackground(CubbyTokens.well.opacity(0.45))
                                    .accessibilityIdentifier("search.result.sibling.\(sibling.id)")
                                #endif
                            }
                        }
                    }
                }
            }
        }
        .recordListStyle()
        #if os(macOS)
            .copyable(copyItems(groups))
        #endif
    }

    private func foldedDisclosureButton(
        label: String,
        title: String,
        expanded: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Text(label)
                    .font(.caption2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(CubbyTokens.interaction)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .padding(.vertical, 3)
                    .background(
                        Capsule().fill(CubbyTokens.positiveSurface)
                    )
                    .overlay(
                        Capsule().strokeBorder(
                            CubbyTokens.interaction.opacity(0.25),
                            lineWidth: CubbyTokens.hairlineWidth
                        )
                    )
                Image(expanded ? .chevronDown : .chevronRight)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(
                        expanded ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary
                    )
                    .frame(width: 24)
            }
            .frame(minHeight: CubbyTokens.touchTarget)
            .padding(.leading, CubbyTokens.Space.xs)
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(
            expanded ? "Hide \(label) for \(title)" : "Show \(label) for \(title)"
        )
    }

    #if os(macOS)
        /// Edit › Copy (⌘C) on the selected hit puts its `RecordCopyText` on the pasteboard.
        private func copyItems(_ groups: [SearchModel.ResultGroup]) -> [String] {
            guard let selected = model.navigator.selectedRecords[.search],
                let hit = groups.first(where: { $0.key == selected.key })?.hits.first(where: {
                    $0.id == selected.id
                })
            else { return [] }
            return [RecordCopyText.text(key: selected.key, id: hit.id, title: hit.title)]
        }
    #endif

    private func resultsGrid(
        _ groups: [SearchModel.ResultGroup], density: ListPresentationChoice
    ) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                ForEach(groups) { group in
                    let descriptor = EntityCatalog[group.key]
                    Text(group.heading ?? descriptor.plural)
                        .font(.headline)
                        .padding(.horizontal, CubbyTokens.Space.md)
                        .accessibilityAddTraits(.isHeader)
                    EntityShelfView(
                        descriptor: descriptor,
                        rows: group.hits.map(Self.row),
                        density: density,
                        section: .search)
                }
            }
            .padding(.vertical, CubbyTokens.Space.sm)
        }
    }

    private static func row(_ hit: SearchHit) -> EntityRow {
        EntityRow(
            id: hit.id, title: hit.title, subtitle: hit.subtitle, imageURL: hit.imageURL,
            raw: .object([:]))
    }

    @ViewBuilder
    private func codePanel(for outcome: LookupOutcome) -> some View {
        switch outcome {
        case .products(let rows, let code):
            ProductMatchesPanel(rows: rows, code: code) { row in openEntity(.product, id: row.id) }
        case .unknownCode(let code, let catalog):
            UnknownCodePanel(code: code, catalog: catalog, creating: creatingProduct) {
                Task { await createProduct(code: code) }
            } onStock: {
                model.navigator.pendingCaptureCode = code
                dismissSearch()
                model.navigator.open(.capture(location: nil))
            }
        case .link, .text:
            EmptyView()
        }
    }

    private func openEntity(_ key: EntityKey, id: String) {
        RecentEntities.record(id)
        dismissSearch()
        model.navigator.openInPlace(.entity(key, id: id))
    }

    private func handleSubmit() async {
        let outcome = await search.submit()
        switch outcome {
        case .link(let link):
            dismissSearch()
            model.navigator.openInPlace(link)
        case .products(let rows, _) where rows.count == 1:
            if let row = rows.first { openEntity(.product, id: row.id) }
        case .products, .unknownCode, .text:
            // A multi-product match or an unknown code renders inline via `lookupOutcome`;
            // plain text is already what `query` is driving the ordinary search with.
            break
        }
    }

    private func createProduct(code: String) async {
        creatingProduct = true
        defer { creatingProduct = false }
        do {
            let found = try await model.client.findOrCreateProduct(raw: code)
            RecentEntities.record(found.product.id.rawValue)
            dismissSearch()
            model.navigator.openInPlace(.entity(.product, id: found.product.id.rawValue))
        } catch {
            model.handle(error, context: "search.createProduct") { await createProduct(code: code) }
        }
    }
}

/// A `search.find` hit rendered like a Browse row: same thumb, same two-line title/subtitle.
struct SearchHitRow: View {
    let hit: SearchHit
    /// What line 2 says when the hit carries no context, for a list that mixes kinds.
    var fallbackContext: String? = nil

    var body: some View {
        CompactEntityRow(
            title: hit.title, imageURL: hit.imageURL,
            symbol: hit.key.map(entitySymbol(for:)) ?? .unknown,
            emoji: hit.emoji.valueIfPresent.flatMap { $0 }
        ) {
            if let context = hit.context ?? fallbackContext { Text(context) }
        }
    }
}

/// An expanded folded sibling hit under a Search leader row: 3 pt left rail, thumbnail, title,
/// server-formatted distinguishing fact pill, and mono shortcode.
struct SearchFoldedSiblingRow: View {
    let key: EntityKey
    let sibling: SearchModel.FoldedSibling

    var body: some View {
        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            Thumb(
                url: sibling.imageURL,
                size: 36,
                symbol: entitySymbol(for: key),
                contentMode: .fit
            )

            VStack(alignment: .leading, spacing: 3) {
                Text(sibling.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(CubbyTokens.foreground)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)

                HStack(spacing: CubbyTokens.Space.xs) {
                    if let factSummary = sibling.factSummary, !factSummary.isEmpty {
                        Text(factSummary)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                RoundedRectangle(
                                    cornerRadius: CubbyTokens.Radius.chip, style: .continuous
                                )
                                .fill(CubbyTokens.surface)
                            )
                            .overlay(
                                RoundedRectangle(
                                    cornerRadius: CubbyTokens.Radius.chip, style: .continuous
                                )
                                .strokeBorder(
                                    CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                            )
                    }
                    if let context = sibling.hit.context, !context.isEmpty {
                        Text(context)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .lineLimit(1)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Text(sibling.id)
                .font(.cubbyCode)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .lineLimit(1)
        }
        .padding(.leading, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.xs)
        .frame(minHeight: CubbyTokens.touchTarget)
        .overlay(alignment: .leading) {
            Rectangle()
                .fill(CubbyTokens.hairlineStrong)
                .frame(width: 3)
        }
        .accessibilityElement(children: .combine)
    }
}

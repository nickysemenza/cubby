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
        // The Mac browsing shell supplies its persistent model. The phone tab creates its own.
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
            if search == nil {
                search = SearchModel(
                    client: model.client,
                    localCatalog: { [weak model] in model?.localCatalogStore }
                )
            }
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

/// Search content driven by the model supplied by the tab or browsing shell.
struct SearchContent: View {
    @Bindable var search: SearchModel
    @Environment(AppModel.self) private var model
    @Environment(\.dismissSearch) private var dismissSearch
    @Environment(\.openURL) private var openURL
    #if os(macOS)
        @Environment(\.openSettings) private var openSettings
    #endif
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
            LoadFailureView(headline: "Couldn't look up code.", message: error) {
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
                if matchingDestinations.isEmpty && search.partialFailures.isEmpty {
                    ContentUnavailableView.search(text: search.query)
                } else {
                    resultsList([])
                }
            case .failed(let message):
                LoadFailureView(headline: "Couldn't search Cubby.", message: message) { search.retry() }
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

    private enum DestinationMatch: Identifiable {
        case manifest(SidebarManifest.Destination)
        case photos
        case capture
        case nutrition
        case settings

        var id: String {
            switch self {
            case .manifest(let destination): "manifest:\(destination.id.rawValue)"
            case .photos: "native:photos"
            case .capture: "native:capture"
            case .nutrition: "native:nutrition"
            case .settings: "native:settings"
            }
        }

        var label: String {
            switch self {
            case .manifest(let destination): destination.label
            case .photos: "Photos"
            case .capture: AppSection.capture.title
            case .nutrition: "Nutrition diary"
            case .settings: "Settings"
            }
        }

        var icon: CubbyIcon {
            switch self {
            case .manifest(let destination):
                destination.entity.map { EntityCatalog[$0].icon } ?? destination.icon ?? .openInBrowser
            case .photos: .photos
            case .capture: AppSection.capture.symbol
            case .nutrition: .food
            case .settings: .settings
            }
        }

        var isWebOnly: Bool {
            if case .manifest(let destination) = self {
                #if os(iOS)
                    if destination.id == .wardrobe { return false }
                #endif
                return destination.nativeDestination == nil && destination.id != .health
            }
            return false
        }
    }

    private var matchingDestinations: [DestinationMatch] {
        let needle = search.query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard search.scope == nil, needle.count >= 2 else { return [] }
        var matches: [DestinationMatch] = []
        if "Photos Library Camera Roll".localizedCaseInsensitiveContains(needle) {
            matches.append(.photos)
        }
        if "Capture Camera Scan Barcode Count".localizedCaseInsensitiveContains(needle) {
            matches.append(.capture)
        }
        if "Nutrition Diary Food Log".localizedCaseInsensitiveContains(needle) {
            matches.append(.nutrition)
        }
        if "Settings Preferences Server".localizedCaseInsensitiveContains(needle) {
            matches.append(.settings)
        }
        for section in SidebarManifest.sections {
            for destination in section.destinations where destination.matchesSearch(needle) {
                matches.append(.manifest(destination))
            }
        }
        return Array(matches.prefix(8))
    }

    private func openDestination(_ match: DestinationMatch) {
        dismissSearch()
        switch match {
        case .photos:
            model.navigator.open(.photos)
        case .capture:
            model.navigator.openCamera(mode: nil)
        case .nutrition:
            model.navigator.push(.nutrition(day: HouseholdDay.string(for: .now)))
        case .settings:
            #if os(iOS)
                model.navigator.push(.settings)
            #else
                openSettings()
            #endif
        case .manifest(let destination):
            if destination.id == .health {
                #if os(macOS)
                    model.navigator.macDestination = .section(.browse)
                #endif
                model.navigator.push(.healthArchive)
            } else if destination.id == .wardrobe {
                #if os(iOS)
                    model.navigator.openWardrobe()
                #else
                    model.navigator.showsSearch = false
                    openURL(model.webHandoff.url(destination.webTarget))
                #endif
            } else if let entity = destination.entity, destination.nativeDestination != nil {
                model.navigator.openEntityList(entity)
            } else if let native = destination.nativeDestination {
                switch native {
                case .section(.today): model.navigator.open(.today)
                case .section(.activity): model.navigator.openActivity(nil)
                case .section(.calendar): model.navigator.openCalendar()
                case .section(.explore): model.navigator.openExplore()
                case .section(.graph): model.navigator.openGraph()
                case .workResearch: model.navigator.openResearch(entity: nil)
                case .section(let section):
                    model.navigator.showsSearch = false
                    model.navigator.section = section
                case .entity(let key):
                    model.navigator.openEntityList(key)
                }
            } else {
                model.navigator.showsSearch = false
                openURL(model.webHandoff.url(destination.webTarget))
            }
        }
    }

    private func resultsList(_ groups: [SearchModel.ResultGroup]) -> some View {
        List(
            selection: Binding<RecordSelection?>(
                get: { model.navigator.selectedRecords[.search] },
                set: { model.navigator.selectRecord($0, in: .search) }
            )
        ) {
            if !matchingDestinations.isEmpty {
                Section("Go to") {
                    ForEach(matchingDestinations) { match in
                        Button {
                            openDestination(match)
                        } label: {
                            HStack(spacing: CubbyTokens.Space.sm) {
                                Image(match.icon)
                                    .foregroundStyle(CubbyTokens.interaction)
                                    .cubbyIconSlot()
                                Text(match.label)
                                    .foregroundStyle(CubbyTokens.foreground)
                                Spacer(minLength: CubbyTokens.Space.sm)
                                if match.isWebOnly {
                                    Image(.open).foregroundStyle(.secondary)
                                }
                            }
                            .frame(
                                maxWidth: .infinity, minHeight: CubbyTokens.touchTarget, alignment: .leading
                            )
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .recordListRowInsets()
                        .accessibilityIdentifier("search.destination.\(match.id)")
                    }
                }
            }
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
            if !search.partialFailures.isEmpty {
                Section("Incomplete results") {
                    if groups.isEmpty && matchingDestinations.isEmpty {
                        Text("No matches in the results that loaded.")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }
                    ForEach(search.partialFailures) { failure in
                        InlineLoadFailure(
                            title: failure.lane.title,
                            diagnostic: failure.diagnostic
                        ) {
                            search.retry()
                        }
                        .accessibilityIdentifier("search.partialFailure.\(failure.id)")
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
            ProductFamilyIndicator(label: label, expanded: expanded)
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
                let hit = groups.lazy
                    .filter({ $0.key == selected.key })
                    .flatMap(\.hits)
                    .first(where: { $0.id == selected.id })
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
                if !search.partialFailures.isEmpty {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                        Text("Incomplete results")
                            .font(.headline)
                            .accessibilityAddTraits(.isHeader)
                        ForEach(search.partialFailures) { failure in
                            InlineLoadFailure(
                                title: failure.lane.title,
                                diagnostic: failure.diagnostic
                            ) {
                                search.retry()
                            }
                            .accessibilityIdentifier("search.partialFailure.\(failure.id)")
                        }
                    }
                    .padding(.horizontal, CubbyTokens.Space.md)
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
            openEntity(.product, id: rows[0].id)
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
            openEntity(.product, id: found.product.id.rawValue)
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
            MediaCover(
                url: sibling.imageURL,
                size: 36,
                symbol: entitySymbol(for: key),
                contentMode: .fit
            )

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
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
                            .padding(.horizontal, CubbyTokens.Space.sm)
                            .padding(.vertical, CubbyTokens.Space.xs)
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

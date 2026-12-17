import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// One chosen record: the id the field stores and the title the editor shows beside it.
package struct EntityPick: Hashable, Identifiable {
    package let id: String
    package let title: String

    package var selectedRowIdentity: EntityPickerRowIdentity { .selected(id) }
}

/// A record can appear in both the selected and result sections; the section is therefore part
/// of its SwiftUI identity even though both rows represent the same stored record.
package enum EntityPickerRowIdentity: Hashable {
    case selected(String)
    case result(String)
}

private extension EntityRow {
    var entityPickerResultIdentity: EntityPickerRowIdentity { .result(id) }
}

/// A searchable picker over one entity, for `id`/`idMulti` filters and `entity-select` controls.
/// Search uses the declared primary search key without replacing dependent scope filters.
/// An unscoped indexed target without a list search key uses `search.find`.
///
/// Compare opens two records side by side above the results. It never selects: the reference is
/// the current choice (or a record the member fixed in place), the candidate follows keyboard
/// focus or a row's Compare button, and a row or the panel's Choose still makes the pick.
package struct EntityPickerSheet: View {
    package let target: EntityKey
    package let multiple: Bool
    package let onPick: ([EntityPick]) -> Void
    package let scope: EntityPickerScope?
    private let injectedSource: EntityListPageSource?

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var term = ""
    @State private var selected: [EntityPick]
    @State private var model: GenericEntityListModel?
    @State private var resolution = RecordSelectionResolver()
    @State private var revealPending = true
    @State private var selectionOutsideScope = false
    @State private var comparing = false
    /// A record fixed as the comparison's reference in place of the current choice.
    @State private var pinnedReference: EntityRow?
    /// The last compared result, kept when a new search no longer lists it.
    @State private var candidate: EntityRow?
    @FocusState private var focusedResult: String?
    @FocusState private var searchFocused: Bool

    package init(
        target: EntityKey, multiple: Bool = false, selected: [String] = [],
        scope: EntityPickerScope? = nil,
        source: EntityListPageSource? = nil, resolvedSelections: [EntityRow] = [],
        onPick: @escaping ([EntityPick]) -> Void
    ) {
        self.target = target
        self.multiple = multiple
        self.onPick = onPick
        self.scope = scope
        self.injectedSource = source
        let resolution = RecordSelectionResolver()
        for row in resolvedSelections { resolution.remember(row) }
        _resolution = State(initialValue: resolution)  // state-init-ok: sheet presentation
        // Every call site presents this via `.sheet(isPresented:)`, not `.sheet(item:)` —
        // dismissing tears the subtree down, so re-presenting rebuilds this seed fresh.
        _revealPending = State(initialValue: !multiple && !selected.isEmpty)
        _selected = State(initialValue: selected.map { EntityPick(id: $0, title: $0) })  // state-init-ok
    }

    private var descriptor: EntityDescriptor { EntityCatalog[target] }
    private var searchKey: String? {
        if let primarySearch = descriptor.primarySearch { return primarySearch.key }
        if let textFilter = descriptor.filters.first(where: { $0.kind == .text }),
            case .param(let name) = textFilter.wire
        {
            return name
        }
        return nil
    }
    private var usesSearchRPC: Bool {
        searchKey == nil && descriptor.searchable && scope == nil
    }

    package var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                List {
                    if multiple {
                        Section("Selected (\(selected.count))") {
                            if selected.isEmpty { Text("No selections").foregroundStyle(.secondary) }
                            ForEach(selected, id: \.selectedRowIdentity) { pick in
                                HStack {
                                    selectionIdentity(pick.id)
                                    Spacer()
                                    Button {
                                        selected.removeAll { $0.id == pick.id }
                                    } label: {
                                        Image(.clear)
                                            .frame(
                                                minWidth: selectionActionTarget,
                                                minHeight: selectionActionTarget
                                            )
                                            .contentShape(Rectangle())
                                    }
                                    .foregroundStyle(.secondary)
                                    .buttonStyle(.borderless)
                                    .accessibilityLabel(
                                        "Remove \(resolution.title(pick.id, descriptor: descriptor))")
                                }
                                .frame(minHeight: CubbyTokens.touchTarget)
                            }
                        }
                    }
                    if !multiple, let id = selected.first?.id {
                        if resolution.missing.contains(id) || resolution.errors[id] != nil {
                            Section { selectionIdentity(id) }
                        } else if selectionOutsideScope, resolution.rows[id] != nil {
                            Section {
                                Label(
                                    "\(resolution.title(id, descriptor: descriptor)) is outside the available options",
                                    icon: .info
                                )
                                .foregroundStyle(.secondary)
                            }
                        }
                    }
                    Section {
                        if let model {
                            if model.isSearching, let search = model.searchModel {
                                searchRows(search)
                            } else {
                                listRows(model)
                            }
                        }
                    }
                }
                .task(id: revealPage) { await revealCurrentSelection(using: proxy) }
                .onScrollPhaseChange { _, phase in
                    if phase == .tracking || phase == .interacting { revealPending = false }
                }
                .simultaneousGesture(DragGesture(minimumDistance: 2).onChanged { _ in revealPending = false })
                .recordListStyle()
                .cubbyScreen()
                .safeAreaInset(edge: .top, spacing: 0) {
                    if comparing, let reference = comparisonReference {
                        comparison(reference)
                    }
                }
                .searchable(text: $term, prompt: "Search \(descriptor.plural)")
                .searchFocused($searchFocused)
                .onChange(of: searchFocused) { _, value in if value { revealPending = false } }
                .navigationTitle(multiple ? "Choose \(descriptor.plural)" : "Choose \(descriptor.singular)")
                #if os(iOS)
                    .navigationBarTitleDisplayMode(.inline)
                #endif
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                    }
                    ToolbarItem(placement: .primaryAction) {
                        Toggle(isOn: $comparing) { Label("Compare", icon: .transfer) }
                            .help("Compare two records side by side")
                            .keyboardShortcut("c", modifiers: [.command, .option])
                            .disabled(!comparing && !canCompare)
                            .accessibilityIdentifier("picker.compare")
                    }
                    if multiple {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") {
                                onPick(
                                    selected.map { pick in
                                        EntityPick(
                                            id: pick.id,
                                            title: resolution.title(pick.id, descriptor: descriptor))
                                    })
                                dismiss()
                            }
                        }
                    }
                }
                .task(id: scope) {
                    let source = injectedSource ?? pageSource()
                    if let model {
                        await model.setSource(source)
                        await model.loadInitial()
                    } else {
                        let fresh = GenericEntityListModel(
                            descriptor: descriptor, client: appModel.client, source: source)
                        model = fresh
                        fresh.setSearchQuery(term)
                        await fresh.loadInitial()
                    }
                }
                .onChange(of: term) { _, value in
                    revealPending = false
                    model?.setSearchQuery(value)
                }
                .onChange(of: scope) { _, _ in
                    revealPending = false
                    pinnedReference = nil
                    candidate = nil
                }
                .onChange(of: focusedResult) { _, id in
                    guard comparing, let id, let row = visibleRows.first(where: { $0.id == id })
                    else { return }
                    compare(row)
                }
                .onKeyPress(.downArrow) { moveFocus(by: 1) }
                .onKeyPress(.upArrow) { moveFocus(by: -1) }
                .onKeyPress(.return) {
                    guard let id = focusedResult, let row = visibleRows.first(where: { $0.id == id }) else {
                        return .ignored
                    }
                    choose(row)
                    return .handled
                }
                .task(id: selected.map(\.id)) {
                    await resolution.resolve(
                        selected.map(\.id), descriptor: descriptor, client: appModel.client)
                }
            }
        }
        .nativeSheet(.picker)
    }

    private var selectionActionTarget: CGFloat {
        #if os(iOS)
            CubbyTokens.touchTarget
        #else
            24
        #endif
    }

    private func selectionIdentity(_ id: String) -> some View {
        RecordSelectionIdentity(id: id, descriptor: descriptor, resolver: resolution) {
            await resolution.resolve([id], descriptor: descriptor, client: appModel.client, retry: true)
        }
    }

    // A completed page (including one containing only duplicate ids) advances the opening scan.
    // Search and member interaction permanently cancel it for this presentation.
    private var revealPage: Int? {
        guard revealPending, !multiple, term.isEmpty, model?.phase == .loaded else { return nil }
        return model?.page
    }

    private func revealCurrentSelection(using proxy: ScrollViewProxy) async {
        guard revealPending, !multiple, term.isEmpty, let id = selected.first?.id,
            let model, model.phase == .loaded
        else { return }
        if model.rows.contains(where: { $0.id == id }) {
            revealPending = false
            proxy.scrollTo(EntityPickerRowIdentity.result(id), anchor: .center)
        } else if model.hasMore, model.nextPageError == nil {
            await model.loadNextPage()
        } else if !model.hasMore {
            revealPending = false
            selectionOutsideScope = scope != nil
        }
    }

    @ViewBuilder
    private func searchRows(_ search: EntityListSearchModel) -> some View {
        switch search.phase {
        case .idle: EmptyView()
        case .debouncing, .loading: LoadingIndicator(label: "Searching")
        case .failed(let message):
            InlineLoadFailure(message: message) { search.retry() }
        case .loaded:
            if search.rows.isEmpty {
                Text("No matches for “\(search.query)”").foregroundStyle(.secondary)
                Button("Clear search") { term = "" }
                    .accessibilityIdentifier("picker.clear-search")
            }
        }
        ForEach(search.rows, id: \.entityPickerResultIdentity) { row in
            pickRow(row)
        }
        if let message = search.refreshError {
            InlineLoadFailure(message: message) { await search.refresh() }
        }
        if let message = search.nextPageError {
            InlineLoadFailure(message: message) { await search.loadNextPage() }
        }
        if search.hasMore && search.nextPageError == nil {
            Button("Load more") { Task { await search.loadNextPage() } }
                .disabled(search.phase != .loaded)
        }
    }

    @ViewBuilder
    private func listRows(_ model: GenericEntityListModel) -> some View {
        switch model.phase {
        case .idle, .loading:
            LoadingIndicator(label: "Loading \(descriptor.plural)")
        case .unavailable(let message), .failed(let message):
            InlineLoadFailure(message: message) {
                revealPending = false
                await model.loadInitial()
            }
        case .loaded:
            if model.rows.isEmpty { Text("No matches").foregroundStyle(.secondary) }
            ForEach(model.rows, id: \.entityPickerResultIdentity) { row in
                pickRow(row)
            }
            if let message = model.refreshError {
                InlineLoadFailure(message: message, isRetrying: model.activity != .idle) {
                    revealPending = false
                    await model.refresh()
                }
            }
            if let message = model.nextPageError {
                InlineLoadFailure(message: message, isRetrying: model.activity != .idle) {
                    revealPending = false
                    await model.loadNextPage()
                }
            }
            if model.hasMore && model.nextPageError == nil {
                Button("Load more") {
                    revealPending = false
                    Task { await model.loadNextPage() }
                }
                .disabled(model.activity != .idle)
            }
        }
    }

    private func pickRow(_ row: EntityRow) -> some View {
        let isSelected = selected.contains { $0.id == row.id }
        let status = EntityRowPresentation.status(descriptor: descriptor, row: row)
        let detailParts: [String] =
            [row.subtitle.flatMap { $0 != row.id && !$0.isEmpty ? $0 : nil }].compactMap { $0 }
            + EntityRowPresentation.rail(descriptor: descriptor, row: row)
            .compactMap { cell in cell.value.map { "\(cell.label) \($0)" } }
        return HStack(spacing: CubbyTokens.Space.xs) {
            Button {
                choose(row)
            } label: {
                CompactEntityRow(
                    title: title(of: row),
                    imageURL: row.imageURL, symbol: descriptor.recordSymbol(in: row),
                    emoji: descriptor.recordEmoji(in: row), titleLineLimit: 2
                ) {
                    HStack(spacing: CubbyTokens.Space.xs) {
                        if let status {
                            HStack(spacing: 2) {
                                Image(status.option?.glyph ?? .valuePresent)
                                    .imageScale(.small)
                                Text(status.text)
                            }
                            .foregroundStyle(
                                CubbyTokens.optionColor(status.option?.color) ?? .secondary
                            )
                            .fixedSize()
                        }
                        if !detailParts.isEmpty {
                            Text(detailParts.prefix(2).joined(separator: " · "))
                        }
                    }
                } rail: {
                    if isSelected {
                        Image(.check)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(CubbyTokens.interaction)
                    }
                }
            }
            .buttonStyle(.plain)
            .focused($focusedResult, equals: row.id)
            .accessibilityIdentifier("picker.option.\(row.id)")
            .accessibilityAddTraits(isSelected ? .isSelected : [])
            .accessibilityAction(named: "Compare") { openComparison(with: row) }
            if comparing { compareButton(row) }
        }
        .recordListRowInsets()
        .id(row.entityPickerResultIdentity)
        .contextMenu {
            Button("Compare", systemImage: CubbyIcon.transfer.systemName) { openComparison(with: row) }
            Button("Use as reference", systemImage: CubbyIcon.pin.systemName) {
                pinnedReference = row
                comparing = true
            }
        }
    }

    // MARK: - Comparison

    /// The record compared against: one fixed in place, else the current choice, else the first
    /// result. A missing or unread current choice is never shown as an empty column.
    private var comparisonReference: EntityRow? {
        pinnedReference ?? selected.first.flatMap { resolution.rows[$0.id] } ?? visibleRows.first
    }

    private func comparisonCandidate(against reference: EntityRow) -> EntityRow? {
        if let candidate, candidate.id != reference.id { return candidate }
        return visibleRows.first { $0.id != reference.id }
    }

    private var canCompare: Bool {
        comparisonReference.map { comparisonCandidate(against: $0) != nil } ?? false
    }

    private func comparison(_ reference: EntityRow) -> some View {
        let other = comparisonCandidate(against: reference)
        return EntityPickerComparison(
            descriptor: descriptor, reference: reference, candidate: other,
            selectedIDs: Set(selected.map(\.id)), multiple: multiple,
            referencePinned: pinnedReference != nil,
            pin: {
                if pinnedReference != nil {
                    pinnedReference = nil
                } else if let other {
                    pinnedReference = other
                    candidate = reference
                }
            },
            choose: multiple ? nil : { choose($0) },
            close: { comparing = false })
    }

    private func compareButton(_ row: EntityRow) -> some View {
        let reference = comparisonReference
        let isReference = reference?.id == row.id
        let isCandidate = reference.flatMap(comparisonCandidate(against:))?.id == row.id
        return Button {
            compare(row)
        } label: {
            Image(isReference ? .pin : .transfer)
                .foregroundStyle(isCandidate ? CubbyTokens.interaction : .secondary)
                .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .disabled(isReference)
        .help(isReference ? "Reference" : "Compare")
        .accessibilityLabel(
            isReference ? "Reference: \(title(of: row))" : "Compare \(title(of: row))"
        )
        .accessibilityAddTraits(isCandidate ? .isSelected : [])
        .accessibilityIdentifier("picker.compare.\(row.id)")
    }

    private func title(of row: EntityRow) -> String { descriptor.pickerTitle(of: row) }

    private func compare(_ row: EntityRow) {
        revealPending = false
        if row.id != comparisonReference?.id { candidate = row }
    }

    private func openComparison(with row: EntityRow) {
        compare(row)
        comparing = true
    }

    private var visibleRows: [EntityRow] {
        if let model, model.isSearching { return model.searchModel?.rows ?? [] }
        return model?.rows ?? []
    }

    private func moveFocus(by offset: Int) -> KeyPress.Result {
        revealPending = false
        let rows = visibleRows
        guard !rows.isEmpty else { return .ignored }
        let index = focusedResult.flatMap { id in rows.firstIndex(where: { $0.id == id }) }
        let next = index.map { min(max($0 + offset, 0), rows.count - 1) } ?? (offset > 0 ? 0 : rows.count - 1)
        focusedResult = rows[next].id
        return .handled
    }

    private func choose(_ row: EntityRow) {
        revealPending = false
        resolution.remember(row)
        let pick = EntityPick(id: row.id, title: resolution.title(row.id, descriptor: descriptor))
        if multiple {
            if selected.contains(where: { $0.id == row.id }) {
                selected.removeAll { $0.id == row.id }
            } else {
                selected.append(pick)
            }
        } else {
            onPick([pick])
            dismiss()
        }
    }

    private func pageSource() -> EntityListPageSource {
        let client = appModel.client
        let descriptor = descriptor
        let target = target
        let scope = scope
        let filters = scope?.filters ?? EntityFilterState()
        let ready = scope?.ready ?? true
        let searchRPC = usesSearchRPC
        let searchKey = searchKey
        let emptyPage: @Sendable (Int) -> ListPage<EntityRow> = { page in
            ListPage(
                items: [],
                meta: ListPageMeta(pageIndex: page, pageSize: 25, totalCount: 0, hasNextPage: false))
        }
        return EntityListPageSource(
            id: scope,
            loadPage: { page in
                guard ready else { return emptyPage(page) }
                return try await client.list(
                    descriptor, page: page, pageSize: 25, filters: filters)
            },
            searchPage: { query, page in
                guard ready else { return emptyPage(page) }
                if searchRPC {
                    do {
                        let hits = try await client.search(
                            query, kinds: [target], limit: 25, offset: (page - 1) * 25)
                        let rows = hits.map {
                            EntityRow(
                                id: $0.id, title: $0.title, subtitle: $0.context, imageURL: $0.imageURL,
                                raw: .object([
                                    "emoji": $0.emoji.valueIfPresent.flatMap { $0 }.map(JSONValue.string)
                                        ?? .null
                                ]))
                        }
                        return ListPage(
                            items: rows,
                            meta: ListPageMeta(
                                pageIndex: page, pageSize: 25,
                                totalCount: (page - 1) * 25 + rows.count + (rows.count == 25 ? 1 : 0),
                                hasNextPage: rows.count == 25))
                    } catch {
                        await MainActor.run { _ = Diagnostics.report(error, context: "picker.search") }
                        throw error
                    }
                }
                // Search stays on the scoped list route; a global search would widen candidates.
                var scopedFilters = filters
                if let searchKey { scopedFilters.set([query], for: searchKey) }
                return try await client.list(
                    descriptor, page: page, pageSize: 25, filters: scopedFilters)
            })
    }
}

private extension EntityDescriptor {
    /// A row's name, never its code.
    func pickerTitle(of row: EntityRow) -> String {
        row.title == row.id || row.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "Unnamed \(singular)" : row.title
    }

    /// The facts a comparison lists, in reading order: the declared rail (price, quantity), the
    /// declared subtitle, then the list's other columns. Photos and data quality describe the
    /// record keeping, not the record, so they stay out.
    var comparisonKeys: [String] {
        let rail = (presentation.listRail ?? []).flatMap { [$0.field, $0.sub].compactMap(\.self) }
        let subtitle =
            fields.filter { $0.mobileSlot == "subtitle" }
            .sorted { ($0.mobilePriority ?? .max) < ($1.mobilePriority ?? .max) }
            .map(\.key)
        var seen: Set<String> = [titleField, "id", "images", "dataQuality"]
        return (rail + subtitle + EntityRowPresentation.defaultColumns(descriptor: self))
            .filter { seen.insert($0).inserted }
    }

    /// The list fields those facts are read from: each declared key or the root of its path.
    var comparisonFields: [String] {
        let readable = Set(fields.compactMap(\.readKey))
        var selected: Set<String> = [titleField, "displayCover"]
        for key in [recordEmojiField, recordGlyph?.field, recordIconEntityField].compactMap(\.self)
        where field(key) != nil {
            selected.insert(key)
        }
        for key in comparisonKeys {
            guard let field = field(key) else { continue }
            for path in [
                field.readKey, field.readPath, field.labelPath, field.explanation?.projections["list"],
            ] {
                if let root = path?.prefix(while: { $0 != "." && $0 != "[" }) {
                    selected.insert(String(root))
                }
            }
            if field.reference != nil {
                let stem = field.key.hasSuffix("Id") ? String(field.key.dropLast(2)) : field.key
                selected.formUnion([stem, "\(stem)Name", "\(stem)Allocations"].filter(readable.contains))
            }
        }
        selected.remove("images")
        return selected.sorted()
    }
}

/// Two records' recorded facts side by side, differences first and matching facts folded.
/// Both columns are read in one projection, so a fact one search result happened not to carry
/// never reads as a difference.
private struct EntityPickerComparison: View {
    let descriptor: EntityDescriptor
    let reference: EntityRow
    let candidate: EntityRow?
    let selectedIDs: Set<String>
    let multiple: Bool
    let referencePinned: Bool
    let pin: () -> Void
    /// Nil in a multiple picker, whose rows toggle and whose Done applies.
    let choose: ((EntityRow) -> Void)?
    let close: () -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dynamicTypeSize) private var textSize
    @ScaledMetric(relativeTo: .caption) private var labelWidth: CGFloat = 84
    @State private var details: [String: EntityRow] = [:]
    @State private var failure: String?
    @State private var attempt = 0
    @State private var showsMatching = false
    @State private var contentHeight: CGFloat = 0

    private struct Load: Hashable {
        let ids: [String]
        let attempt: Int
    }

    private struct FactPair: Identifiable {
        let id: String
        /// The short visible label, and the full one read aloud.
        let label: String
        let fullLabel: String
        let reference: EntityRowPresentation.Fact?
        let candidate: EntityRowPresentation.Fact?
        let differs: Bool
    }

    /// Dedicated reads such as USDA Food take no id list; their search rows already match.
    private var readsDetails: Bool {
        descriptor.key.nativeReadKind == .kernel && descriptor.key.httpActions.contains(.list)
    }

    private var ids: [String] { [reference.id, candidate?.id].compactMap(\.self) }

    private func detail(_ row: EntityRow) -> EntityRow? { readsDetails ? details[row.id] : row }

    var body: some View {
        VStack(spacing: 0) {
            header
            ScrollView {
                content
                    .padding(.horizontal, CubbyTokens.Space.md)
                    .padding(.bottom, CubbyTokens.Space.sm)
                    .onGeometryChange(for: CGFloat.self) {
                        $0.size.height
                    } action: {
                        contentHeight = $0
                    }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: min(contentHeight, textSize.isAccessibilitySize ? 320 : 240))
        }
        .background(CubbyTokens.surface)
        .overlay(alignment: .bottom) { Divider() }
        .task(id: Load(ids: ids, attempt: attempt)) { await load() }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Comparison")
        .accessibilityIdentifier("picker.comparison")
    }

    private var header: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            Text("Compare")
                .font(.caption.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: CubbyTokens.Space.sm)
            if candidate != nil || referencePinned {
                Button(referencePinned ? "Reset reference" : "Use candidate as reference", action: pin)
                    .font(.caption)
                    .buttonStyle(.borderless)
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .accessibilityIdentifier("picker.comparison.pin")
            }
            Button(action: close) {
                Image(.close)
                    .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .foregroundStyle(.secondary)
            .buttonStyle(.borderless)
            .accessibilityLabel("Close comparison")
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.top, CubbyTokens.Space.xs)
    }

    @ViewBuilder
    private var content: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            columns {
                identity(reference, role: role(reference, fallback: "Reference"))
            } trailing: {
                if let candidate {
                    identity(candidate, role: role(candidate, fallback: "Candidate"))
                } else {
                    Text("No other record to compare.").font(.caption).foregroundStyle(.secondary)
                }
            }
            if let candidate {
                if let left = detail(reference), let right = detail(candidate) {
                    facts(left, right)
                } else if let failure {
                    InlineLoadFailure(message: failure) { attempt += 1 }
                } else {
                    LoadingIndicator(label: "Loading facts")
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The label column and two equal record columns; accessibility sizes stack them.
    private func columns(
        label: String = "", @ViewBuilder leading: () -> some View, @ViewBuilder trailing: () -> some View
    ) -> some View {
        let layout =
            textSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm))
        return layout {
            if !textSize.isAccessibilitySize || !label.isEmpty {
                Text(label)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .frame(
                        width: textSize.isAccessibilitySize ? nil : labelWidth, alignment: .leading
                    )
                    .accessibilityHidden(label.isEmpty)
            }
            leading().frame(maxWidth: .infinity, alignment: .leading)
            trailing().frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func role(_ row: EntityRow, fallback: String) -> String {
        guard selectedIDs.contains(row.id) else { return fallback }
        return multiple ? "Selected" : "Current"
    }

    private func identity(_ row: EntityRow, role: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(role).font(.caption2).foregroundStyle(.secondary)
            HStack(spacing: CubbyTokens.Space.xs) {
                Thumb(
                    url: row.imageURL, size: 20, symbol: descriptor.recordSymbol(in: row),
                    emoji: descriptor.recordEmoji(in: row)
                )
                .accessibilityHidden(true)
                Text(descriptor.pickerTitle(of: row))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                    .lineLimit(textSize.isAccessibilitySize ? nil : 3)
            }
            if let choose, !selectedIDs.contains(row.id) {
                Button("Choose") { choose(row) }
                    .font(.caption.weight(.medium))
                    .buttonStyle(.borderless)
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .accessibilityLabel("Choose \(descriptor.pickerTitle(of: row))")
                    .accessibilityIdentifier("picker.comparison.choose.\(row.id)")
            }
        }
    }

    @ViewBuilder
    private func facts(_ left: EntityRow, _ right: EntityRow) -> some View {
        let pairs = pairs(left, right)
        let different = pairs.filter(\.differs)
        let matching = pairs.filter { !$0.differs }
        if different.isEmpty {
            Text(pairs.isEmpty ? "No recorded facts to compare." : "No recorded differences.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        ForEach(different) { factRow($0) }
        if !matching.isEmpty {
            DisclosureGroup(isExpanded: $showsMatching) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    ForEach(matching) { factRow($0) }
                }
            } label: {
                Text("\(matching.count) matching \(matching.count == 1 ? "fact" : "facts")")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .frame(minHeight: CubbyTokens.hitTarget)
            }
            .accessibilityIdentifier("picker.comparison.matching")
        }
    }

    private func factRow(_ pair: FactPair) -> some View {
        VStack(spacing: CubbyTokens.Space.xs) {
            Divider()
            columns(label: pair.label) {
                value(pair.reference, emphasized: pair.differs)
            } trailing: {
                value(pair.candidate, emphasized: pair.differs)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(pair.fullLabel)
        .accessibilityValue(
            pair.differs
                ? "\(descriptor.pickerTitle(of: reference)): \(spoken(pair.reference)). "
                    + "\(candidate.map(descriptor.pickerTitle(of:)) ?? "Candidate"): \(spoken(pair.candidate))"
                : "Both \(spoken(pair.reference))")
    }

    private func spoken(_ fact: EntityRowPresentation.Fact?) -> String {
        fact?.spokenValue ?? "not recorded"
    }

    private func value(_ fact: EntityRowPresentation.Fact?, emphasized: Bool) -> some View {
        (fact.map { InheritedMarker.text($0.segments) } ?? Text(verbatim: "—"))
            .font(.caption.weight(emphasized && fact != nil ? .medium : .regular))
            .monospacedDigit()
            .foregroundStyle(fact == nil ? Color.secondary : CubbyTokens.foreground)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func pairs(_ left: EntityRow, _ right: EntityRow) -> [FactPair] {
        descriptor.comparisonKeys.compactMap { key in
            guard let field = descriptor.field(key) else { return nil }
            let leading = fact(field, in: left)
            let trailing = fact(field, in: right)
            guard leading != nil || trailing != nil else { return nil }
            // Two linked records can share a name, or both still be waiting for one.
            let leadingID = EntityFieldValue.reference(in: left.raw, field: field, surface: "list")?.id
            let trailingID = EntityFieldValue.reference(in: right.raw, field: field, surface: "list")?.id
            return FactPair(
                id: key, label: field.columnHeader, fullLabel: field.label, reference: leading,
                candidate: trailing,
                differs: leading?.value != trailing?.value || leadingID != trailingID)
        }
    }

    private func fact(_ field: FieldDescriptor, in row: EntityRow) -> EntityRowPresentation.Fact? {
        EntityRowPresentation.fact(field.key, descriptor: descriptor, row: row).flatMap {
            EntityRowPresentation.isVisibleListFactValue($0.value) ? $0 : nil
        }
    }

    private func load() async {
        guard readsDetails else { return }
        failure = nil
        let unread = ids.filter { details[$0] == nil }
        guard !unread.isEmpty else { return }
        // Holding an arrow key passes many candidates; only the one it rests on is read.
        if !details.isEmpty { try? await Task.sleep(for: .milliseconds(150)) }
        guard !Task.isCancelled else { return }
        do {
            let rows = try await appModel.client.rows(
                descriptor, ids: unread, fields: descriptor.comparisonFields)
            guard !Task.isCancelled else { return }
            for row in rows { details[row.id] = row }
            if unread.contains(where: { details[$0] == nil }) {
                failure = "One of these records is no longer available."
            }
        } catch {
            guard !Task.isCancelled else { return }
            Diagnostics.report(error, context: "picker.compare")
            failure = error.userMessage
        }
    }
}

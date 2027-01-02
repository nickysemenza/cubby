import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// ⌘K: one field over Go destinations (the sidebar's rows, in sidebar order and under the
/// sidebar's names) and grouped record results. Arrow keys move, Return opens, and
/// ⌘Return opens a record in its own window. It only navigates; it never writes.
struct CommandPalette: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.openWindow) private var openWindow
    @State private var search: SearchModel?
    @State private var query = ""
    @State private var selected: Item.ID?
    @FocusState private var fieldFocused: Bool

    enum Item: Identifiable, Hashable {
        case go(label: String, aliases: [String], symbol: CubbyIcon, destination: SidebarDestination)
        case health(label: String, aliases: [String], symbol: CubbyIcon)
        case web(SidebarManifest.Destination)
        case designSystem
        case hit(RecordSelection, SearchHit)
        case recent(RecordSelection, EntityRow)

        var isRecord: Bool {
            switch self {
            case .go, .health, .web, .designSystem: false
            case .hit, .recent: true
            }
        }

        var id: String {
            switch self {
            case .go(let label, _, _, _): "go:\(label)"
            case .health: "go:health"
            case .web(let destination): "web:\(destination.id.rawValue)"
            case .designSystem: "action:designSystem"
            case .hit(let record, _), .recent(let record, _): "record:\(record.id)"
            }
        }
    }

    var body: some View {
        let goItems = self.goItems
        let recordItems = self.recordItems
        let items = goItems + recordItems
        let selectedItem = items.first { $0.id == selected } ?? items.first
        VStack(spacing: 0) {
            TextField("Go to or search", text: $query)
                .textFieldStyle(.plain)
                .font(.title3)
                .padding(CubbyTokens.Space.md)
                .focused($fieldFocused)
                .onKeyPress(.downArrow) { move(1, in: items) }
                .onKeyPress(.upArrow) { move(-1, in: items) }
                // The field holds focus the whole time, so Escape reaches it before the sheet.
                .onKeyPress(.escape) {
                    dismiss()
                    return .handled
                }
                .onKeyPress(keys: [.return]) { press in
                    open(selectedItem, inNewWindow: press.modifiers.contains(.command))
                    return .handled
                }
                .accessibilityIdentifier("palette.field")
            Divider()
            ScrollViewReader { proxy in
                List(selection: $selected) {
                    if !goItems.isEmpty {
                        Section("Go to") { ForEach(goItems) { row($0, selectedID: selectedItem?.id) } }
                    }
                    if !recordItems.isEmpty {
                        Section(trimmedQuery.isEmpty ? "Recent" : "Records") {
                            ForEach(recordItems) { row($0, selectedID: selectedItem?.id) }
                        }
                    }
                    if case .failed(let message) = search?.phase {
                        InlineLoadFailure(title: "search results", message: message) {
                            search?.retry()
                        }
                    } else if search?.phase == .searching, recordItems.isEmpty {
                        LoadingIndicator(label: "Searching")
                    } else if goItems.isEmpty, recordItems.isEmpty, search?.phase == .empty,
                        search?.partialFailures.isEmpty ?? true
                    {
                        ContentUnavailableView.search(text: trimmedQuery)
                    }
                    if let partialFailures = search?.partialFailures, !partialFailures.isEmpty {
                        Section("Incomplete results") {
                            ForEach(partialFailures) { failure in
                                InlineLoadFailure(
                                    title: failure.lane.title,
                                    diagnostic: failure.diagnostic
                                ) {
                                    search?.retry()
                                }
                            }
                        }
                    }
                }
                .listStyle(.inset)
                .onChange(of: selected) { _, id in
                    if let id { proxy.scrollTo(id) }
                }
            }
            .contextMenu(forSelectionType: Item.ID.self) { ids in
                if let item = items.first(where: { ids.contains($0.id) }), item.isRecord {
                    Button("Open in New Window", systemImage: CubbyIcon.newWindow.systemName) {
                        open(item, inNewWindow: true)
                    }
                }
            } primaryAction: { ids in
                open(items.first { ids.contains($0.id) }, inNewWindow: false)
            }
        }
        .frame(width: 560, height: 440)
        .onExitCommand { dismiss() }
        .task {
            let search =
                search
                ?? SearchModel(
                    client: model.client,
                    localCatalog: { [weak model] in model?.localCatalogStore }
                )
            self.search = search
            if search.query != query { search.query = query }
            fieldFocused = true
            await search.start()
        }
        .onDisappear { search?.stop() }
        .onChange(of: query) { _, value in search?.query = value }
        .onChange(of: items.map(\.id)) { _, ids in
            if selected.map(ids.contains) != true { selected = ids.first }
        }
    }

    private func row(_ item: Item, selectedID: Item.ID?) -> some View {
        Group {
            switch item {
            case .go(let label, _, let symbol, _), .health(let label, _, let symbol):
                Label(label, icon: symbol)
            case .web(let destination):
                HStack {
                    Label(destination.label, icon: destination.icon ?? .openInBrowser)
                    Spacer(minLength: 4)
                    Image(.open).foregroundStyle(.secondary)
                }
            case .designSystem:
                Label("Design System", icon: .appearance)
            case .hit(let record, let hit):
                SearchHitRow(
                    hit: hit, fallbackContext: EntityCatalog[record.key].singular, entityBadge: true)
            case .recent(let record, let recent):
                EntityRowView(
                    key: record.key, row: recent, entityBadge: true,
                    note: .init(EntityCatalog[record.key].singular))
            }
        }
        .tag(item.id)
        .id(item.id)
        // The field keeps keyboard focus, so the List draws its selection unemphasized (nearly
        // invisible); the row Return opens is marked here instead.
        .listRowBackground(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                .fill(item.id == selectedID ? CubbyTokens.interaction.opacity(0.18) : .clear)
                .padding(.horizontal, CubbyTokens.Space.xs)
        )
        .accessibilityAddTraits(item.id == selectedID ? .isSelected : [])
    }

    private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// The five shared roots, the links the sidebar nests under them, native device tools,
    /// then the rest of the shared manifest catalogue (with alias search) and Design System.
    private var goItems: [Item] {
        var seenDestinations = Set<SidebarDestination>()
        var seenWebIDs = Set<SidebarManifest.DestinationID>()
        var all: [Item] = []

        func appendNative(
            label: String, aliases: [String], symbol: CubbyIcon, destination: SidebarDestination
        ) {
            guard seenDestinations.insert(destination).inserted else { return }
            all.append(.go(label: label, aliases: aliases, symbol: symbol, destination: destination))
        }

        for root in SidebarManifest.Root.allCases {
            let rootAliases: [String] =
                switch root {
                case .today: SidebarManifest.destination(.today).aliases
                case .work: SidebarManifest.destination(.work).aliases
                case .plan: ["Calendar"] + SidebarManifest.destination(.calendar).aliases
                case .records: ["All lists", "Browse"]
                case .explore: SidebarManifest.destination(.explore).aliases
                }
            appendNative(
                label: root.label, aliases: rootAliases, symbol: root.icon,
                destination: .section(root.section))
        }

        func append(_ destination: SidebarManifest.Destination) {
            if destination.id == .health {
                guard !all.contains(where: { $0.id == "go:health" }) else { return }
                all.append(
                    .health(
                        label: destination.label, aliases: destination.aliases,
                        symbol: destination.icon ?? .activity))
            } else if let native = destination.nativeDestination {
                let symbol = destination.entity.map { EntityCatalog[$0].icon } ?? destination.icon ?? .link
                appendNative(
                    label: destination.label, aliases: destination.aliases, symbol: symbol,
                    destination: native)
            } else if seenWebIDs.insert(destination.id).inserted {
                all.append(.web(destination))
            }
        }

        for root in SidebarManifest.Root.allCases {
            for link in model.navigator.sidebarLinks(in: root) { append(link) }
        }

        for section in [AppSection.capture, .photos, .search] {
            appendNative(
                label: section.title, aliases: [], symbol: section.symbol,
                destination: .section(section))
        }

        for section in SidebarManifest.sections {
            for destination in section.destinations { append(destination) }
        }

        all.append(.designSystem)

        let needle = trimmedQuery
        guard !needle.isEmpty else { return all }
        return all.filter {
            switch $0 {
            case .go(let label, let aliases, _, _), .health(let label, let aliases, _):
                return label.localizedCaseInsensitiveContains(needle)
                    || aliases.contains { $0.localizedCaseInsensitiveContains(needle) }
            case .web(let destination):
                return destination.matchesSearch(needle)
            case .designSystem:
                return "Design System Kitchen Sink UI".localizedCaseInsensitiveContains(needle)
            case .hit, .recent:
                return false
            }
        }
    }

    private var recordItems: [Item] {
        guard let search else { return [] }
        switch search.phase {
        case .results(let groups) where !trimmedQuery.isEmpty:
            return groups.flatMap { group in
                group.hits.map {
                    .hit(RecordSelection(key: group.key, id: $0.id), $0)
                }
            }
        case .idle where trimmedQuery.isEmpty:
            return search.recents.prefix(8).map {
                .recent(RecordSelection(key: $0.key, id: $0.row.id), $0.row)
            }
        default:
            return []
        }
    }

    private func move(_ offset: Int, in items: [Item]) -> KeyPress.Result {
        let ids = items.map(\.id)
        guard !ids.isEmpty else { return .ignored }
        let current = selected.flatMap(ids.firstIndex(of:)) ?? 0
        selected = ids[min(max(current + offset, 0), ids.count - 1)]
        return .handled
    }

    private func open(_ item: Item?, inNewWindow: Bool) {
        guard let item else { return }
        switch item {
        case .go(_, _, _, let destination):
            model.navigator.macDestination = destination
        case .health:
            model.navigator.macDestination = .section(.browse)
            model.navigator.push(.healthArchive)
        case .web(let destination):
            openURL(model.webHandoff.url(destination.webTarget))
        case .designSystem:
            model.navigator.openDesignSystem()
        case .hit(let record, _), .recent(let record, _):
            if inNewWindow {
                openWindow(id: RecordSelection.windowID, value: record)
            } else {
                model.navigator.open(.entity(record.key, id: record.id))
            }
        }
        dismiss()
    }
}

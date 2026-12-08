import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// ⌘K: one field over Go destinations (the sidebar's rows, in sidebar order and under the
/// sidebar's names) and Search's own `search.find` results. Arrow keys move, Return opens, and
/// ⌘Return opens a record in its own window. It only navigates; it never writes.
struct CommandPalette: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openWindow) private var openWindow
    @State private var search: SearchModel?
    @State private var query = ""
    @State private var selected: Item.ID?
    @FocusState private var fieldFocused: Bool

    enum Item: Identifiable, Hashable {
        case go(label: String, symbol: String, destination: SidebarDestination)
        case designSystem
        case record(RecordSelection, title: String, context: String?)

        var id: String {
            switch self {
            case .go(let label, _, _): "go:\(label)"
            case .designSystem: "action:designSystem"
            case .record(let record, _, _): "record:\(record.id)"
            }
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            TextField("Go to or search", text: $query)
                .textFieldStyle(.plain)
                .font(.title3)
                .padding(CubbyTokens.Space.md)
                .focused($fieldFocused)
                .onKeyPress(.downArrow) { move(1) }
                .onKeyPress(.upArrow) { move(-1) }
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
                        Section("Go to") { ForEach(goItems) { row($0) } }
                    }
                    if !recordItems.isEmpty {
                        Section(query.isEmpty ? "Recent" : "Records") { ForEach(recordItems) { row($0) } }
                    }
                    if case .failed(let message) = search?.phase {
                        Text(message).foregroundStyle(.secondary)
                    } else if search?.phase == .searching, recordItems.isEmpty {
                        LoadingIndicator(label: "Searching")
                    }
                }
                .listStyle(.inset)
                .onChange(of: selected) { _, id in
                    if let id { proxy.scrollTo(id) }
                }
            }
            .contextMenu(forSelectionType: Item.ID.self) { ids in
                if let item = items.first(where: { ids.contains($0.id) }), case .record = item {
                    Button("Open in New Window") { open(item, inNewWindow: true) }
                }
            } primaryAction: { ids in
                open(items.first { ids.contains($0.id) }, inNewWindow: false)
            }
        }
        .frame(width: 560, height: 440)
        .onExitCommand { dismiss() }
        .task {
            let search = search ?? SearchModel(client: model.client)
            self.search = search
            fieldFocused = true
            await search.start()
        }
        .onDisappear { search?.stop() }
        .onChange(of: query) { _, value in search?.query = value }
        .onChange(of: items.map(\.id)) { _, ids in
            if selected.map(ids.contains) != true { selected = ids.first }
        }
    }

    private func row(_ item: Item) -> some View {
        Group {
            switch item {
            case .go(let label, let symbol, _):
                Label(label, systemImage: symbol)
            case .designSystem:
                Label("Design System", systemImage: "paintpalette")
            case .record(let record, let title, let context):
                Label {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title)
                        Text(context ?? EntityCatalog[record.key].singular)
                            .font(.caption).foregroundStyle(.secondary)
                    }
                } icon: {
                    Image(systemName: entitySymbol(for: record.key))
                }
            }
        }
        .tag(item.id)
        .id(item.id)
        // The field keeps keyboard focus, so the List draws its selection unemphasized (nearly
        // invisible); the row Return opens is marked here instead.
        .listRowBackground(
            RoundedRectangle(cornerRadius: CubbyTokens.radiusControl, style: .continuous)
                .fill(item.id == selectedItem?.id ? CubbyTokens.interaction.opacity(0.18) : .clear)
                .padding(.horizontal, CubbyTokens.Space.xs)
        )
        .accessibilityAddTraits(item.id == selectedItem?.id ? .isSelected : [])
    }

    private var items: [Item] { goItems + recordItems }

    private var selectedItem: Item? {
        items.first { $0.id == selected } ?? items.first
    }

    /// Sidebar order: the unlabeled top section, then Scan & count, Photos and Search (which the
    /// sidebar lists inside that top section), then each domain.
    private var goItems: [Item] {
        let native: [Item] = [AppSection.capture, .photos, .search].map {
            .go(label: $0.title, symbol: $0.symbol, destination: .section($0))
        }
        let ordered: [Item] = SidebarManifest.sections.flatMap { section -> [Item] in
            let rows: [Item] = section.destinations.compactMap { destination in
                guard let native = destination.nativeDestination else { return nil }
                let symbol =
                    destination.entity.map { EntityCatalog[$0].sfSymbol } ?? destination.sfSymbol ?? "link"
                return .go(label: destination.label, symbol: symbol, destination: native)
            }
            return section.label.isEmpty ? rows + native : rows
        }
        let all =
            (SidebarManifest.sections.contains { $0.label.isEmpty } ? ordered : ordered + native)
            + [.designSystem]
        let needle = query.trimmingCharacters(in: .whitespaces)
        guard !needle.isEmpty else { return all }
        return all.filter {
            switch $0 {
            case .go(let label, _, _):
                return label.localizedCaseInsensitiveContains(needle)
            case .designSystem:
                return "Design System Kitchen Sink UI".localizedCaseInsensitiveContains(needle)
            case .record:
                return false
            }
        }
    }

    private var recordItems: [Item] {
        guard let search else { return [] }
        switch search.phase {
        case .results(let groups) where !query.isEmpty:
            return groups.flatMap { group in
                group.hits.map {
                    .record(RecordSelection(key: group.key, id: $0.id), title: $0.title, context: $0.context)
                }
            }
        case .idle where query.isEmpty:
            return search.recents.prefix(8).map {
                .record(
                    RecordSelection(key: $0.key, id: $0.row.id), title: $0.row.title, context: $0.row.subtitle
                )
            }
        default:
            return []
        }
    }

    private func move(_ offset: Int) -> KeyPress.Result {
        let ids = items.map(\.id)
        guard !ids.isEmpty else { return .ignored }
        let current = selected.flatMap(ids.firstIndex(of:)) ?? -offset
        selected = ids[min(max(current + offset, 0), ids.count - 1)]
        return .handled
    }

    private func open(_ item: Item?, inNewWindow: Bool) {
        guard let item else { return }
        switch item {
        case .go(_, _, let destination):
            model.navigator.macDestination = destination
        case .designSystem:
            model.navigator.openDesignSystem()
        case .record(let record, _, _):
            if inNewWindow {
                openWindow(id: RecordWindowScene.id, value: record)
            } else {
                model.navigator.open(.entity(record.key, id: record.id))
            }
        }
        dismiss()
    }
}

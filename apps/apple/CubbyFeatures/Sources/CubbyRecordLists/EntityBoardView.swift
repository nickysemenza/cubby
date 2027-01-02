import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// One selected group bounds native reads to a summary page and one card page.
struct EntityBoardView: View {
    let descriptor: EntityDescriptor
    let spec: BoardListSpec
    let client: CubbyClient
    let filters: EntityFilterState
    @State private var grouping = ""
    @State private var selectedGroup = ""
    @State private var page = 1
    @State private var groups: [EntityListSection] = []
    @State private var rows: [EntityRow] = []
    @State private var loading = true
    @State private var failure: String?
    @State private var writing = false
    @State private var loadToken = UUID()
    /// What `rows` answer, so rereading it after a move keeps the cards on screen.
    @State private var shownRequest: Request?
    private struct Request: Hashable {
        let filters: EntityFilterState
        let grouping: String
        let selectedGroup: String
        let page: Int
    }
    private var request: Request {
        Request(filters: filters, grouping: groupBy, selectedGroup: selectedGroup, page: page)
    }

    private var groupBy: String { grouping.isEmpty ? spec.groupBy : grouping }
    private var choice: GroupChoice? { descriptor.groupChoice(groupBy) }
    private var scope: EntityFilterState { EntityBoardPlan.scope(filters, spec: spec) }
    private var current: EntityListSection? { groups.first { $0.id == selectedGroup } ?? groups.first }

    var body: some View {
        let displayed = shownRequest
        List {
            Picker(
                "Group by",
                selection: Binding(
                    get: { groupBy },
                    set: {
                        grouping = $0; selectedGroup = ""; page = 1
                    })
            ) {
                ForEach(
                    descriptor.grouping.filter { spec.groupings.contains($0.id) && $0.reason == nil },
                    id: \.id
                ) { group in
                    Label(group.label, icon: group.icon).tag(group.id)
                }
            }
            .labelStyle(.titleAndIcon)
            if let failure {
                InlineLoadFailure(message: failure) { await load() }
            }
            if loading, shownRequest != request { LoadingIndicator(label: "Loading board") }
            if displayed == request, !groups.isEmpty {
                Picker(
                    "Group",
                    selection: Binding(
                        get: { current?.id ?? "" },
                        set: {
                            selectedGroup = $0; page = 1
                        })
                ) {
                    ForEach(groups) { group in
                        Label("\(group.label) (\(group.count))", icon: choice?.icon ?? .stack).tag(group.id)
                    }
                }
                .labelStyle(.titleAndIcon)
            } else if !loading && failure == nil {
                Text("No records to show").foregroundStyle(.secondary)
            }
            if displayed == request, let current {
                let capped = EntityBoardPlan.isCapped(spec, groupBy: groupBy, key: current.id)
                let acceptsPlacement =
                    current.id != EntityListSection.noValueKey || choice?.filter?.noValue == true
                Section {
                    ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                        HStack(spacing: CubbyTokens.Space.xs) {
                            NavigationLink(value: Route.entityDetail(descriptor.key, id: row.id)) {
                                EntityRowView(
                                    key: descriptor.key, row: row, columns: spec.cardFields,
                                    contextFields: [groupBy])
                            }
                            .navigationLinkIndicatorVisibility(.hidden)
                            if spec.reorder != nil {
                                Menu {
                                    ForEach(
                                        groups.filter {
                                            $0.id != current.id
                                                && ($0.id != EntityListSection.noValueKey
                                                    || choice?.filter?.noValue == true)
                                        }
                                    ) { destination in
                                        Button(destination.label, systemImage: CubbyIcon.transfer.systemName)
                                        {
                                            Task {
                                                guard displayed == request, shownRequest == displayed,
                                                    rows.contains(where: { $0.id == row.id }),
                                                    groups.contains(where: { $0.id == destination.id })
                                                else { return }
                                                await move(row, to: destination)
                                            }
                                        }
                                    }
                                    if !capped && acceptsPlacement {
                                        Button("Move earlier", systemImage: CubbyIcon.moveUp.systemName) {
                                            Task { await reorder(row, offset: -1, displayed: displayed) }
                                        }
                                        .disabled(index == 0)
                                        Button("Move later", systemImage: CubbyIcon.moveDown.systemName) {
                                            Task { await reorder(row, offset: 1, displayed: displayed) }
                                        }
                                        .disabled(index == rows.count - 1)
                                    }
                                } label: {
                                    Image(.sort)
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(.secondary)
                                        .frame(
                                            width: CubbyTokens.hitTarget,
                                            height: RecordRowMetrics.minHeight
                                        )
                                        .contentShape(Rectangle())
                                }
                                .accessibilityLabel("Move \(row.title)")
                                .disabled(writing)
                                .buttonStyle(.borderless)
                            }
                        }
                        .recordListRowInsets()
                    }
                    let size = EntityBoardPlan.pageSize(spec, groupBy: groupBy, key: current.id)
                    if capped {
                        Text("\(rows.count) of \(current.count) shown").foregroundStyle(.secondary)
                    } else {
                        HStack {
                            Button {
                                page -= 1
                            } label: {
                                Text("Previous")
                                    .frame(minHeight: CubbyTokens.hitTarget)
                                    .contentShape(Rectangle())
                            }
                            .disabled(page == 1 || loading)
                            Spacer()
                            Text("Page \(page)").monospacedDigit()
                            Button {
                                page += 1
                            } label: {
                                Text("Next")
                                    .frame(minHeight: CubbyTokens.hitTarget)
                                    .contentShape(Rectangle())
                            }
                            .disabled(page * size >= current.count || loading)
                        }
                        .buttonStyle(.borderless)
                    }
                } header: {
                    AttributeLabel("\(current.label) · \(current.count)", icon: choice?.icon ?? .stack)
                }
            }
        }
        .recordListStyle()
        .onChange(of: filters) {
            selectedGroup = ""
            page = 1
        }
        .task(id: request) { await load() }
    }

    private func load() async {
        guard !Task.isCancelled else { return }
        let captured = request
        let token = UUID()
        loadToken = token
        loading = true
        if shownRequest != captured {
            rows = []
            groups = []
            shownRequest = nil
        }
        failure = nil
        do {
            let scoped = EntityBoardPlan.scope(captured.filters, spec: spec)
            let summary = try await client.list(
                descriptor, pageSize: 1, filters: scoped, groupBy: [.init(key: captured.grouping)])
            guard !Task.isCancelled, request == captured, loadToken == token else { return }
            let summaries: [EntityListSection] = (summary.meta.groups ?? []).map {
                .init(
                    id: $0.path.last ?? $0.key, label: $0.label, count: $0.count,
                    subtree: $0.subtree ?? false, path: $0.path, rows: [])
            }
            var fetchedGroups = summaries
            if let options = descriptor.field(captured.grouping)?.controlOptions, !options.isEmpty {
                fetchedGroups =
                    options.map { option in
                        summaries.first { $0.id == option.value }
                            ?? .init(id: option.value, label: option.label, count: 0, rows: [])
                    } + summaries.filter { group in !options.contains { $0.value == group.id } }
            }
            if let choice = descriptor.groupChoice(captured.grouping) {
                fetchedGroups = EntityBoardPlan.includingNoValueGroup(fetchedGroups, choice: choice)
            }
            var fetchedRows: [EntityRow] = []
            let selected =
                fetchedGroups.first(where: { $0.id == captured.selectedGroup })
                ?? fetchedGroups.first
            if let selected {
                let size = EntityBoardPlan.pageSize(spec, groupBy: captured.grouping, key: selected.id)
                let lastPage = selected.count > 0 ? (selected.count - 1) / size + 1 : 1
                if captured.page > lastPage {
                    page = lastPage
                    return
                }
            }
            if let selected, selected.count > 0,
                let cardFilters = descriptor.filtering(
                    scoped, to: selected, dimensions: [.init(key: captured.grouping)])
            {
                let result = try await client.list(
                    descriptor,
                    page: EntityBoardPlan.isCapped(spec, groupBy: captured.grouping, key: selected.id)
                        ? 1 : captured.page,
                    pageSize: EntityBoardPlan.pageSize(spec, groupBy: captured.grouping, key: selected.id),
                    sort: EntityBoardPlan.sortParameter(spec, groupBy: captured.grouping, key: selected.id),
                    filters: cardFilters)
                fetchedRows = result.items
            }
            guard !Task.isCancelled, request == captured, loadToken == token else { return }
            groups = fetchedGroups
            rows = fetchedRows
            shownRequest = captured
            loading = false
        } catch {
            guard !Task.isCancelled, !(error is CancellationError), request == captured, loadToken == token
            else { return }
            Diagnostics.report(error, context: "Load entity board")
            failure = error.userMessage
            loading = false
        }
    }

    private func move(_ row: EntityRow, to destination: EntityListSection) async {
        guard let command = spec.reorder else { return }
        guard
            let destinationFilters = descriptor.filtering(
                scope, to: destination, dimensions: [.init(key: groupBy)])
        else { return }
        let destinationGrouping = groupBy
        await perform {
            let target = try await client.list(
                descriptor,
                pageSize: EntityBoardPlan.pageSize(spec, groupBy: destinationGrouping, key: destination.id),
                sort: EntityBoardPlan.sortParameter(spec, groupBy: destinationGrouping, key: destination.id),
                filters: destinationFilters)
            let body = EntityBoardPlan.drop(
                rows: target.items.map(\.raw), id: row.id,
                before: target.items.first?.id,
                group: [
                    destinationGrouping: destination.id == EntityListSection.noValueKey
                        ? .null : .string(destination.id)
                ], move: true)
            _ = try await client.executeCommand(operation: command.operation, body: body)
        }
    }

    private func reorder(_ row: EntityRow, offset: Int, displayed: Request?) async {
        guard displayed == request, shownRequest == displayed,
            let command = spec.reorder, let current,
            let index = rows.firstIndex(where: { $0.id == row.id }), rows.indices.contains(index + offset)
        else { return }
        let target =
            offset < 0 ? rows[index - 1].id : (rows.indices.contains(index + 2) ? rows[index + 2].id : nil)
        let body = EntityBoardPlan.drop(
            rows: rows.map(\.raw), id: row.id, before: target,
            group: [groupBy: current.id == EntityListSection.noValueKey ? .null : .string(current.id)])
        await perform { _ = try await client.executeCommand(operation: command.operation, body: body) }
    }

    private func perform(_ action: () async throws -> Void) async {
        guard !writing else { return }
        let captured = request
        writing = true
        defer { writing = false }
        do {
            try await action()
            guard !Task.isCancelled, request == captured else { return }
            await load()
        } catch {
            guard !Task.isCancelled, !(error is CancellationError) else { return }
            Diagnostics.report(error, context: "Move entity board record")
            guard request == captured else { return }
            failure = error.userMessage
        }
    }
}

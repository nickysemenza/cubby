import CubbyKit
import SwiftUI

/// The records between a source and a target, as one compact line: intermediate records read by
/// entity kind (paths repeat names), each still opening its record, with the full name in the
/// accessibility label and help. Further paths disclose under "+N paths". A single direct path
/// adds nothing the row does not already say, so it draws nothing.
struct RecordPathView: View {
    let paths: [[ConnectedPathNode]]

    var body: some View {
        if let shortest = paths.first,
            paths.count > 1 || !ConnectedPathPresentation.intermediates(shortest).isEmpty
        {
            VStack(alignment: .leading, spacing: 4) {
                trail(shortest)
                if paths.count > 1 {
                    DisclosureGroup("+\(paths.count - 1) \(paths.count == 2 ? "path" : "paths")") {
                        ForEach(Array(paths.dropFirst().enumerated()), id: \.offset) { indexed in
                            trail(indexed.element)
                        }
                    }
                }
            }
            .font(.caption)
        }
    }

    @ViewBuilder
    private func trail(_ path: [ConnectedPathNode]) -> some View {
        let middle = ConnectedPathPresentation.intermediates(path)
        if middle.isEmpty {
            Text("Direct").foregroundStyle(.secondary)
        } else {
            ScrollView(.horizontal) {
                HStack(spacing: 3) {
                    Text("via").foregroundStyle(.secondary)
                    ForEach(Array(middle.enumerated()), id: \.offset) { indexed in
                        let node = indexed.element
                        let kind = EntityCatalog[node.entityKind].singular
                        if indexed.offset > 0 {
                            Text("→").foregroundStyle(.secondary).accessibilityHidden(true)
                        }
                        NavigationLink(value: Route.entityDetail(node.entityKind, id: node.entityId)) {
                            Text(kind).lineLimit(1)
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("\(kind): \(node.label)")
                        .help("\(kind): \(node.label)")
                    }
                }
            }
            .scrollIndicators(.hidden)
        }
    }
}

/// One connected record: identity link, compact path, and its own hop count as trailing text.
struct ConnectedRecordRow: View {
    let item: ConnectedRecord

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            NavigationLink(value: Route.entityDetail(item.target.entityKind, id: item.target.entityId)) {
                RecordListRow(
                    title: item.target.label,
                    imageURL: item.target.imageURL,
                    symbol: EntityCatalog[item.target.entityKind].sfSymbol
                ) {
                    Text(EntityCatalog[item.target.entityKind].singular)
                } rail: {
                    // A direct record needs no hop count; only an indirect one says how far.
                    if item.shortestHops > 1 { Text(ConnectedPathPresentation.hopLabel(item.shortestHops)) }
                } supplement: {
                    EmptyView()
                }
            }
            RecordPathView(paths: item.paths)
        }
        .padding(.vertical, 2)
    }
}

/// A Relations group's heading: its title and count.
struct RelationGroupHeading: View {
    let title: String
    var count: String? = nil

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: FieldGuideTokens.Space.sm) {
            Text(title).font(.subheadline.weight(.semibold))
            if let count {
                Text(count).font(.subheadline).monospacedDigit().foregroundStyle(.secondary)
            }
        }
        .frame(minHeight: FieldGuideTokens.touchTarget)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// The record's one Relations section: every non-lead declared relation, then the connected
/// records no declared relation already lists, then Similar where the entity has relatedness.
/// Each is a counted group of at most three preview rows, closed by "Open all" when it holds
/// more; groups holding nothing end the section as one "Nothing in" line.
struct DetailRelationsSection: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    /// The non-lead declared relation sections, in declared order.
    let relations: [RelationSectionModel]
    /// Targets a declared relation (the lead included) lists; a connected view to one of them
    /// would repeat its records.
    let declaredTargets: Set<EntityKey>
    let connected: ConnectedRecordsPreviewModel?

    private var source: EntityRef { EntityRef(entity: descriptor.key, id: row.id) }

    var body: some View {
        Section {
            ForEach(relations) { RelationSectionView(model: $0, row: row, grouped: true) }
            if let connected {
                if let error = connected.error, connected.preview == nil {
                    InlineLoadFailure(message: error) { await connected.refresh() }
                } else if let preview = connected.preview {
                    ConnectedRecordGroups(source: source, views: routes(preview))
                } else {
                    LoadingIndicator(label: "Loading connected records")
                }
            }
            if descriptor.hasRelatedness { SimilarRecordsGroup(source: source) }
            if !empty.isEmpty {
                Text("Nothing in: \(empty.joined(separator: " · "))")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("detail.relations.empty")
            }
        } header: {
            Text("Relations").detailContentsHeader()
        }
    }

    private func routes(_ preview: ConnectedRecordsPreviewOutput) -> [ConnectedRecordsPreviewOutputViewsItem]
    {
        preview.views.filter { !declaredTargets.contains($0.targetEntity) }
    }

    /// Every group that loaded with nothing in it, named once.
    private var empty: [String] {
        let names =
            relations.filter(\.isLoadedEmpty).map(\.title)
            + (connected?.preview.map(routes) ?? []).filter { $0.totalCount == 0 }.map(\.title)
        return names.reduce(into: []) { unique, name in
            if !unique.contains(name) { unique.append(name) }
        }
    }
}

/// Plain-data rendering of the connected groups, shared by the live section and `#Preview`.
struct ConnectedRecordGroups: View {
    let source: EntityRef
    let views: [ConnectedRecordsPreviewOutputViewsItem]

    var body: some View {
        ForEach(views.filter { $0.totalCount > 0 }, id: \.viewKey) { view in
            RelationGroupHeading(title: view.title, count: ValueFormat.count(view.totalCount))
            ForEach(view.items.prefix(RelationSectionView.previewRows), id: \.target.entityId) { item in
                ConnectedRecordRow(item: item)
            }
            if view.totalCount > min(view.items.count, RelationSectionView.previewRows) {
                NavigationLink(value: Route.connectedRecords(source, viewKey: view.viewKey)) {
                    Text("Open all · \(ValueFormat.count(view.totalCount))")
                        .frame(minHeight: FieldGuideTokens.touchTarget)
                }
                .accessibilityIdentifier("detail.relations.connected.\(view.viewKey)")
            }
        }
    }
}

/// Similar records for an entity with relatedness: the three nearest, each with the evidence
/// that placed it, and more on request. An index that is ready and empty draws nothing.
struct SimilarRecordsGroup: View {
    let source: EntityRef
    @Environment(AppModel.self) private var appModel
    @State private var group: RecommendationWorkbenchOut?
    @State private var error: String?
    @State private var visibleCount = RelationSectionView.previewRows

    var body: some View {
        if group?.status == .ready, group?.items.isEmpty == true, error == nil {
            EmptyView()
        } else {
            loading(
                Text("Similar").font(.subheadline.weight(.semibold))
                    .frame(minHeight: FieldGuideTokens.touchTarget)
                    .accessibilityAddTraits(.isHeader))
            if let group {
                if group.status != .ready {
                    Text(
                        group.status == .unavailable
                            ? "Similarity is unavailable until embeddings are configured."
                            : "Similarity index has not been computed or is stale."
                    )
                    .font(.caption).foregroundStyle(.secondary)
                }
                ForEach(Array(group.items.prefix(visibleCount).enumerated()), id: \.offset) { indexed in
                    let proposal = indexed.element
                    NavigationLink(value: Route.entityDetail(proposal.entity, id: proposal.shortcode)) {
                        RecordListRow(
                            title: proposal.title, symbol: EntityCatalog[proposal.entity].sfSymbol
                        ) {
                            Text(
                                proposal.evidence.map { evidence in
                                    evidence.detail.map { "\(evidence.signal): \($0)" } ?? evidence.signal
                                }.joined(separator: " · "))
                        } rail: {
                            if proposal.score > 0 {
                                Text("\(Int((proposal.score * 100).rounded()))% similar")
                            }
                        } supplement: {
                            EmptyView()
                        }
                    }
                }
                if group.items.count > visibleCount {
                    Button("Show \(min(12, group.items.count - visibleCount)) more records") {
                        visibleCount += 12
                    }
                    .frame(minHeight: FieldGuideTokens.touchTarget)
                }
            } else if error == nil {
                LoadingIndicator(label: "Loading similar records")
            }
            if let error {
                InlineLoadFailure(message: error) { await load() }
            }
        }
    }

    private func loading<V: View>(_ view: V) -> some View {
        view.task(id: source) {
            visibleCount = RelationSectionView.previewRows
            await load()
        }
    }

    private func load() async {
        error = nil
        do {
            let document = try await appModel.client.relatedness(for: source)
            guard !Task.isCancelled else { return }
            group = document
        } catch {
            guard !Task.isCancelled else { return }
            Diagnostics.report(error, context: "Similar records")
            self.error = error.userMessage
        }
    }
}

/// One connected view's complete list, paged.
struct ConnectedRecordsListView: View {
    let source: EntityRef
    let viewKey: String

    @Environment(AppModel.self) private var appModel
    @State private var model: ConnectedSectionModel?

    private var spec: ConnectedViewSpec? {
        let descriptor = EntityCatalog[source.entity]
        if let declared = descriptor.presentation.connectedViews.first(where: { $0.key == viewKey }) {
            return declared
        }
        if viewKey.hasPrefix("relation:"), let relation = descriptor.relation(String(viewKey.dropFirst(9))) {
            return ConnectedViewSpec(
                key: viewKey, title: relation.label, target: relation.target, evidence: true)
        }
        return nil
    }

    var body: some View {
        List {
            if let model {
                if let error = model.error {
                    InlineLoadFailure(message: error) { await model.refresh() }
                } else if !model.loaded {
                    LoadingIndicator(label: "Loading \(model.spec.title)")
                } else if model.items.isEmpty {
                    Text("No connected records.").foregroundStyle(.secondary)
                }
                ForEach(model.items, id: \.target.entityId) { ConnectedRecordRow(item: $0) }
                if model.hasMore {
                    Button("Load more") { Task { await model.loadNextPage() } }
                        .disabled(model.loading)
                }
            } else if spec == nil {
                ContentUnavailableView("Unknown connected view", systemImage: "link")
            }
        }
        .navigationTitle(spec?.title ?? "Relations")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .task(id: "\(source.stableKey)/\(viewKey)") {
            guard let spec else { return }
            let next = ConnectedSectionModel(spec: spec, source: source, client: appModel.client)
            model = next
            await next.loadInitial()
        }
        .refreshControl { await model?.refresh() }
    }
}

#Preview("Connected groups") {
    NavigationStack {
        List {
            let preview: ConnectedRecordsPreviewOutput = PreviewFixtures.decode(
                #"""
                {"views":[
                  {"viewKey":"recipes","evidence":false,"title":"Recipes","targetEntity":"recipe","totalCount":5,
                   "items":[{"target":{"entityKind":"recipe","entityId":"RCP-2345","label":"Weeknight soup"},
                     "shortestHops":2,
                     "paths":[[{"entityKind":"product","entityId":"PRD-4K7M","label":"Oat milk"},
                               {"entityKind":"ingredient","entityId":"ING-2345","label":"Oat milk"},
                               {"entityKind":"recipe","entityId":"RCP-2345","label":"Weeknight soup"}]]}]},
                  {"viewKey":"projects","evidence":false,"title":"Projects","targetEntity":"project","totalCount":0,"items":[]}
                ]}
                """#)
            Section("Relations") {
                ConnectedRecordGroups(
                    source: EntityRef(entity: .product, id: "PRD-4K7M"), views: preview.views)
                Text("Nothing in: Projects").font(.subheadline).foregroundStyle(.secondary)
            }
        }
    }
}

#Preview("Similar") {
    List { SimilarRecordsGroup(source: .init(entity: .product, id: "PRD-2345")) }
        .environment(PreviewFixtures.signedInModel())
}

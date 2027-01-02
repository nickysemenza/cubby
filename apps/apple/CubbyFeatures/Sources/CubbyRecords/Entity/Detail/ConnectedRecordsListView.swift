import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// One connected view's complete list, paged.
package struct ConnectedRecordsListView: View {
    package let source: EntityRef
    package let viewKey: String

    @Environment(AppModel.self) private var appModel
    @State private var model: ConnectedSectionModel?

    package init(source: EntityRef, viewKey: String) {
        self.source = source
        self.viewKey = viewKey
    }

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

    package var body: some View {
        List {
            if let model {
                if let error = model.error {
                    InlineLoadFailure(message: error) { await model.refresh() }
                } else if !model.loaded {
                    LoadingIndicator(label: "Loading \(model.spec.title)")
                } else if model.items.isEmpty {
                    EmptyState("No connected records.", style: .inline)
                }
                ForEach(model.items, id: \.target.entityId) { ConnectedRecordRow(item: $0) }
                if model.hasMore {
                    Button("Load more") { Task { await model.loadNextPage() } }
                        .disabled(model.loading)
                }
            } else if spec == nil {
                EmptyState("Unknown connected view", icon: .link, style: .page)
            }
        }
        .recordListStyle()
        .navigationTitle(spec?.title ?? "Relations")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .task(id: "\(source.stableKey)/\(viewKey)") {
            guard let spec else { return }
            // Re-appearing (back navigation, tab switch) keeps the loaded pages; only a new
            // source or view builds a fresh model.
            if let model, model.source.stableKey == source.stableKey, model.spec.key == spec.key {
                await model.loadInitial()
                return
            }
            let next = ConnectedSectionModel(spec: spec, source: source, client: appModel.client)
            model = next
            await next.loadInitial()
        }
        .refreshControl { await model?.refresh() }
    }
}

private struct ConnectedRecordRow: View {
    let item: ConnectedRecord

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            NavigationLink(value: Route.entityDetail(item.target.entityKind, id: item.target.entityId)) {
                CompactEntityRow(
                    title: item.target.label,
                    imageURL: item.target.imageURL,
                    symbol: EntityCatalog[item.target.entityKind].icon,
                    entityBadge: item.target.entityKind
                ) {
                    Text(EntityCatalog[item.target.entityKind].singular)
                } rail: {
                    // A direct record needs no hop count; only an indirect one says how far.
                    if item.shortestHops > 1 { Text(ConnectedPathPresentation.hopLabel(item.shortestHops)) }
                }
            }
            .navigationLinkIndicatorVisibility(.hidden)
            RecordPathView(paths: item.paths)
        }
        .recordListRowInsets()
    }
}

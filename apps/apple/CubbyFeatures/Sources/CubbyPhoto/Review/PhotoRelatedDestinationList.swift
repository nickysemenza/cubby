import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordUI
import SwiftUI

/// Resolves an existing destination through the route's manifest-owned relationship path.
/// The server revalidates this relationship inside the commit transaction; this view only
/// presents the bounded graph page so invalid arbitrary destinations are never offered. Pushed
/// inside the Assign sheet's navigation stack, never presented as a sheet of its own.
struct PhotoRelatedDestinationList: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.developerOverlays) private var developerOverlays
    let context: PhotoRelatedContext
    let createOption: PhotoDestinationOption?
    let captureDate: Date?
    let heroItems: [PhotoSelectionItem]
    let importManifest: PhotoImportManifest
    let onSelect: (EntityRow) -> Void
    /// Pushes the create editor for `createOption`.
    let onCreate: (PhotoDestinationOption) -> Void

    @State private var model: GenericEntityListModel?
    @State private var search = ""
    @State private var rankScores: [String: PhotoEvidenceScorer.Score] = [:]

    private nonisolated struct RelatedScope: Hashable, Sendable {
        let contextID: String
        let captureDate: Date?
    }

    private struct RankingInput: Equatable {
        let enabled: Bool
        let scope: RelatedScope
        let rowIDs: [String]
        let revision: Int
        let photoIDs: [String]
        let session: Int
    }

    private var rankingInput: RankingInput {
        RankingInput(
            enabled: developerOverlays, scope: scope, rowIDs: rows.map(\.id),
            revision: importManifest.analysisRevision, photoIDs: importManifest.scopedPendingPhotoIDs,
            session: appModel.sessionGeneration)
    }
    private var lane: String { search.isEmpty ? "date" : "search" }

    private static let pageSize = 25
    private var descriptor: EntityDescriptor { context.option.descriptor }
    private var scope: RelatedScope { RelatedScope(contextID: context.id, captureDate: captureDate) }
    private var rows: [EntityRow] {
        (model?.rows ?? []).sorted {
            $0.title.localizedStandardCompare($1.title) == .orderedAscending
        }
    }

    private var filteredRows: [EntityRow] {
        guard !search.isEmpty else { return rows }
        return rows.filter {
            $0.title.localizedCaseInsensitiveContains(search)
                || $0.id.localizedCaseInsensitiveContains(search)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            if !heroItems.isEmpty {
                PhotoImportHero(items: heroItems)
            }
            if developerOverlays { PhotoAnalysisDisclosure(manifest: importManifest) }
            Group {
                if let model, !rows.isEmpty {
                    destinationList(model)
                } else if case .failed(let message)? = model?.phase {
                    LoadFailureView(title: descriptor.plural, message: message) {
                        await model?.refresh()
                    }
                } else if model?.phase == .loaded {
                    ContentUnavailableView {
                        Label(
                            "No related \(descriptor.plural)",
                            systemImage: entitySymbol(for: context.option.route.target).systemName)
                    } description: {
                        Text("No existing destination matches this photo's capture time or day.")
                    } actions: {
                        if let createOption {
                            Button("Create \(createOption.descriptor.singular)") {
                                onCreate(createOption)
                            }
                            .buttonStyle(.borderedProminent)
                        }
                    }
                } else {
                    LoadingIndicator.screen(label: "Loading related \(descriptor.plural)")
                }
            }
            .frame(maxHeight: .infinity)
        }
        .navigationTitle("Related \(descriptor.plural)")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .searchable(text: $search, prompt: "Search name or shortcode")
        .toolbar {
            if developerOverlays {
                ToolbarItem { CopyDiagnosticsButton { rankingDiagnostics } }
            }
        }
        .task(id: scope) {
            let source = relatedSource()
            if let model {
                await model.setSource(source)
            } else {
                let model = GenericEntityListModel(
                    descriptor: descriptor, client: appModel.client, source: source)
                self.model = model
                await model.loadInitial()
            }
        }
        .task(id: rankingInput) { await rankRows() }
    }

    private func destinationList(_ model: GenericEntityListModel) -> some View {
        List {
            if let createOption {
                Section {
                    Button("Create new \(createOption.descriptor.singular)") {
                        onCreate(createOption)
                    }
                }
            }
            ForEach(Array(filteredRows.enumerated()), id: \.element.id) { index, row in
                Button {
                    onSelect(row)
                } label: {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        EntityRowView(key: context.option.route.target, row: row, photoMode: true)
                        if developerOverlays {
                            DevOverlayText(rankDiagnosticCaption(for: row, rank: index))
                        }
                    }
                }
                .buttonStyle(.plain)
                .recordListRowInsets()
                .accessibilityIdentifier("photos.destination.related.\(row.id)")
            }
            // This sheet has no refresh gesture, so `refreshError` can't arise; a failed next page
            // keeps the loaded rows and shows its raw error with a retry.
            if let error = model.nextPageError, search.isEmpty {
                InlineLoadFailure(message: error, isRetrying: model.activity != .idle) {
                    await model.loadNextPage()
                }
            } else if model.hasMore, search.isEmpty {
                Button {
                    Task { await model.loadNextPage() }
                } label: {
                    if model.activity == .loadingNextPage {
                        LoadingIndicator(label: "Loading more \(descriptor.plural)")
                    } else {
                        Text("Load more")
                    }
                }
                .disabled(model.activity != .idle)
            } else if model.hasMore, !search.isEmpty {
                Text("Searching loaded results. Clear search to load more.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .recordListStyle()
    }

    /// Page 1 is the auto-resolve's preloaded page when there is one. A route with a declared
    /// relation filter pages the date-scoped list; otherwise the relationship cursor answers,
    /// with page N at offset `(N - 1) * pageSize` (the graph clamps `limit` to the same 25).
    private func relatedSource() -> EntityListPageSource {
        let context = context
        let captureDate = captureDate
        let client = appModel.client
        let pageSize = Self.pageSize
        return EntityListPageSource(id: scope) { @MainActor page in
            do {
                if page == 1, let preloaded = context.preloaded { return preloaded }
                if let listed = try await PhotoImportManifest.findRelated(
                    option: context.option, source: context.source, captureDate: captureDate,
                    client: client, page: page, pageSize: pageSize)
                {
                    return listed
                }
                return try await Self.relationshipPage(
                    context: context, client: client, page: page, pageSize: pageSize)
            } catch {
                if !(error is CancellationError) {
                    Diagnostics.report(error, context: "photos.destination.related.\(context.option.id)")
                }
                throw error
            }
        }
    }

    private static func relationshipPage(
        context: PhotoRelatedContext, client: CubbyClient, page: Int, pageSize: Int
    ) async throws -> ListPage<EntityRow> {
        guard let relationshipKey = context.option.route.relationPath.first,
            context.option.route.relationPath.count == 1
        else { throw UnsupportedRelationPath() }
        let root = EntityRef(entity: context.option.route.source, id: context.source.id)
        let offset = (page - 1) * pageSize
        let graph = try await client.relationshipPage(
            root: root, relationshipKey: relationshipKey, offset: offset, limit: pageSize)
        let branch = graph.branches.first {
            $0.root == root && $0.relationshipKey == relationshipKey
        }
        let nodes = Dictionary(
            graph.nodes.map { ($0.reference, $0) }, uniquingKeysWith: { _, newer in newer })
        let loaded = (branch?.items ?? []).compactMap { reference -> EntityRow? in
            guard reference.entity == context.option.route.target,
                let node = nodes[reference]
            else { return nil }
            return EntityRow(
                id: reference.id,
                title: node.label,
                subtitle: nil,
                imageURL: node.imageURL,
                raw: .object(["id": .string(reference.id), "name": .string(node.label)]))
        }
        // Cursor continuation is authoritative; this response has no exact total.
        return ListPage(
            items: loaded,
            meta: ListPageMeta(
                pageIndex: page, pageSize: pageSize, totalCount: nil, hasNextPage: branch?.nextOffset != nil))
    }

    private struct UnsupportedRelationPath: LocalizedError {
        var errorDescription: String? {
            "This relationship path is not supported by this version of Cubby."
        }
    }

    /// Developer overlays: this chooser has one flat list (no separate date/recent lanes),
    /// so ranking only adds the `combined` score; rank position is the list's own display order.
    private func rankRows() async {
        let input = rankingInput
        guard !Task.isCancelled else { return }
        rankScores = [:]
        guard input.enabled, !input.rowIDs.isEmpty else { return }
        do {
            let ranked = try await importManifest.rankRows(
                for: context.option.route.target, rows: rows, client: appModel.client)
            guard !Task.isCancelled, rankingInput == input else { return }
            rankScores = Dictionary(uniqueKeysWithValues: ranked.map { ($0.row.id, $0.score) })
        } catch is CancellationError {
        } catch {
            Diagnostics.report(error, context: "photos.destination.related.ranking.\(context.option.id)")
        }
    }

    /// "#2 · 0.74 · date" — every row here is already date/relation-scoped by `findRelated`, so the
    /// lane is "search" only while the local filter narrows it, else "date".
    private func rankDiagnosticCaption(for row: EntityRow, rank: Int) -> String {
        PhotoChooserRowDiagnostic.caption(rank: rank, combined: rankScores[row.id]?.combined, lane: lane)
    }

    private var rankingDiagnostics: [PhotoChooserRowDiagnostic] {
        PhotoChooserRowDiagnostic.rows(
            filteredRows,
            rank: { index, _ in index },
            combined: { rankScores[$0.id]?.combined },
            lane: { _ in lane })
    }
}

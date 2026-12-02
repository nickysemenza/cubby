import Foundation
import Observation

/// The explored neighbourhood around one record: `entity.explore`'s page plus every
/// `entity.graph` page merged into it since. The wire types are the generated ones; only the
/// merge is ours.
public struct EntityGraph: Sendable, Hashable {
    public let root: EntityRef
    public let nodes: [EntityGraphNode]
    public let edges: [EntityGraphEdge]
    public let branches: [EntityGraphBranch]
    public let paths: [EntityGraphPath]
    public let completion: EntityGraphExploreCompletion
    public let truncated: Bool

    public init(
        root: EntityRef,
        nodes: [EntityGraphNode],
        edges: [EntityGraphEdge],
        branches: [EntityGraphBranch],
        paths: [EntityGraphPath],
        completion: EntityGraphExploreCompletion,
        truncated: Bool
    ) {
        self.root = root
        self.nodes = nodes
        self.edges = edges
        self.branches = branches
        self.paths = paths
        self.completion = completion
        self.truncated = truncated
    }

    public init(root: EntityRef, output: EntityGraphExploreOutput) {
        self.init(
            root: root, nodes: output.nodes, edges: output.edges, branches: output.branches,
            paths: output.paths, completion: output.completion, truncated: output.truncated)
    }

    /// Merges one canonical `entity.graph` page and extends loaded explanatory paths through the
    /// requested branch. The graph retains non-path cycle edges while paths stay simple and bounded.
    public func merging(_ page: EntityGraphOutput, for requestedBranch: EntityGraphBranch) -> EntityGraph {
        let nodesByID = Dictionary(
            (nodes + page.nodes).map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
        let edgesByID = Dictionary(
            (edges + page.edges).map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })

        let returnedBranch = page.branches.first { $0.id == requestedBranch.id }
        let mergedRequestedBranch =
            returnedBranch.map { next in
                EntityGraphBranch(
                    root: requestedBranch.root,
                    relationshipKey: requestedBranch.relationshipKey,
                    label: next.label,
                    target: next.target,
                    totalCount: next.totalCount,
                    nextOffset: next.nextOffset,
                    items: Self.uniqued(requestedBranch.items + next.items),
                    edgeIds: Self.uniqued(requestedBranch.edgeIds + next.edgeIds)
                )
            } ?? requestedBranch

        let branchesByID = Dictionary(
            (branches.filter { $0.id != requestedBranch.id } + [mergedRequestedBranch]
                + page.branches.filter { $0.id != requestedBranch.id })
                .map { ($0.id, $0) },
            uniquingKeysWith: { _, newer in newer }
        )
        let extendedPaths = Self.extendingPaths(
            paths,
            root: root,
            requestedBranch: requestedBranch,
            returnedBranch: returnedBranch,
            pageEdges: page.edges
        )
        return EntityGraph(
            root: root,
            nodes: nodesByID.values.sorted { $0.id < $1.id },
            edges: edgesByID.values.sorted { $0.id < $1.id },
            branches: branchesByID.values.sorted { $0.id < $1.id },
            paths: extendedPaths,
            completion: completion,
            truncated: truncated || page.truncated
        )
    }

    private static func uniqued<T: Hashable>(_ values: [T]) -> [T] {
        var seen: Set<T> = []
        return values.filter { seen.insert($0).inserted }
    }

    private static func extendingPaths(
        _ existing: [EntityGraphPath],
        root: EntityRef,
        requestedBranch: EntityGraphBranch,
        returnedBranch: EntityGraphBranch?,
        pageEdges: [EntityGraphEdge]
    ) -> [EntityGraphPath] {
        guard let returnedBranch else { return existing }
        let bases =
            requestedBranch.root == root
            ? [EntityGraphPath(nodeRefs: [root], edgeIds: [])]
            : existing.filter { $0.destination == requestedBranch.root }
        guard !bases.isEmpty else { return existing }

        let branchEdgeIDs = Set(returnedBranch.edgeIds)
        var candidates: [EntityGraphPath] = []
        for item in returnedBranch.items.sorted(by: { $0.stableKey < $1.stableKey }) {
            let edges = pageEdges.filter { edge in
                branchEdgeIDs.contains(edge.id)
                    && ((edge.source == requestedBranch.root && edge.target == item)
                        || (edge.target == requestedBranch.root && edge.source == item))
            }.sorted { $0.id < $1.id }
            for base in bases.sorted(by: { $0.id < $1.id }) where !base.nodeRefs.contains(item) {
                for edge in edges where base.edgeIds.count < 8 && base.nodeRefs.count < 9 {
                    candidates.append(
                        EntityGraphPath(
                            nodeRefs: base.nodeRefs + [item],
                            edgeIds: base.edgeIds + [edge.id]
                        ))
                }
            }
        }

        var result = existing
        var seen = Set(existing.map(\.id))
        var countByDestination: [EntityRef: Int] = [:]
        for path in existing {
            if let destination = path.destination {
                countByDestination[destination, default: 0] += 1
            }
        }
        for candidate in candidates.sorted(by: { $0.id < $1.id }) {
            guard let destination = candidate.destination,
                countByDestination[destination, default: 0] < 3,
                seen.insert(candidate.id).inserted
            else { continue }
            result.append(candidate)
            countByDestination[destination, default: 0] += 1
        }
        return result
    }
}

/// Boundary used by the shared observable model and by small deterministic test clients.
public protocol EntityRelationshipsClient: Sendable {
    func exploreRelationships(root: EntityRef, depth: Int) async throws -> EntityGraph
    func relationshipPage(
        root: EntityRef,
        relationshipKey: String,
        offset: Int,
        limit: Int
    ) async throws -> EntityGraphOutput
    func relatedness(for source: EntityRef) async throws -> RecommendationWorkbenchOut
}

@MainActor
@Observable
public final class EntityRelationshipsModel {
    public enum Phase: Equatable {
        case idle, loading, loaded, failed(String)
    }

    public enum Activity: Equatable {
        case idle, loadingInitial, refreshing
    }

    public private(set) var source: EntityRef?
    public private(set) var graph: EntityGraph?
    public private(set) var relatednessDocument: RecommendationWorkbenchOut?
    public private(set) var phase: Phase = .idle
    public private(set) var activity: Activity = .idle
    public private(set) var graphError: String?
    public private(set) var relatednessError: String?
    public private(set) var depth = 1

    private let client: any EntityRelationshipsClient
    private var requestGeneration = 0
    private var graphTask: Task<EntityGraph, Error>?
    private var relatednessTask: Task<RecommendationWorkbenchOut, Error>?
    public init(
        client: any EntityRelationshipsClient,
        initialGraph: EntityGraph? = nil,
        initialRelatedness: RecommendationWorkbenchOut? = nil
    ) {
        self.client = client
        graph = initialGraph
        relatednessDocument = initialRelatedness
        source = initialGraph?.root
        if source != nil { phase = .loaded }
    }

    public func loadInitial(source: EntityRef) async {
        guard self.source != source || phase != .loaded else { return }
        await load(
            source: source,
            graphRoot: source,
            retainingContent: self.source == source && graph != nil
        )
    }

    public func refresh() async {
        guard let source else { return }
        await load(source: source, graphRoot: graph?.root ?? source, retainingContent: graph != nil)
    }

    public func setDepth(_ requestedDepth: Int) async {
        let clamped = min(3, max(1, requestedDepth))
        guard clamped != depth else { return }
        depth = clamped
        await refresh()
    }

    /// Starts the depth refresh from a synchronous SwiftUI control action.
    /// Keeping the task here avoids an Xcode 26.6 IR-generation crash in the
    /// large relationship view while retaining `setDepth` for awaited callers.
    public func requestDepth(_ requestedDepth: Int) {
        Task { @MainActor [self] in
            await setDepth(requestedDepth)
        }
    }

    public func requestRefresh() {
        Task { @MainActor [self] in
            await refresh()
        }
    }

    public func cancel() {
        cancelRequests()
        requestGeneration += 1
        activity = .idle
        phase = .idle
    }

    @discardableResult
    private func load(
        source: EntityRef,
        graphRoot: EntityRef,
        retainingContent: Bool
    ) async {
        cancelRequests()
        requestGeneration += 1
        let generation = requestGeneration
        self.source = source
        graphError = nil
        relatednessError = nil
        activity = retainingContent ? .refreshing : .loadingInitial
        if !retainingContent {
            graph = nil
            relatednessDocument = nil
            phase = .loading
        }

        let client = client
        let depth = depth
        let nextGraphTask = Task {
            try Task.checkCancellation()
            return try await client.exploreRelationships(root: graphRoot, depth: depth)
        }
        let nextRelatednessTask = Task {
            try Task.checkCancellation()
            return try await client.relatedness(for: source)
        }
        graphTask = nextGraphTask
        relatednessTask = nextRelatednessTask
        do {
            let result = try await nextGraphTask.value
            if generation == requestGeneration { graph = result }
        } catch is CancellationError {
            // A new source or depth owns the state now.
        } catch {
            if generation == requestGeneration { graphError = error.userMessage }
        }

        do {
            let result = try await nextRelatednessTask.value
            if generation == requestGeneration, self.source == source {
                relatednessDocument = result
            }
        } catch is CancellationError {
            // A new source or depth owns the state now.
        } catch {
            if generation == requestGeneration { relatednessError = error.userMessage }
        }

        guard generation == requestGeneration else { return }
        graphTask = nil
        relatednessTask = nil
        activity = .idle
        if graph == nil, relatednessDocument == nil {
            let message =
                graphError ?? relatednessError ?? "Relationships are unavailable"
            phase = .failed(message)
        } else {
            phase = .loaded
        }
    }

    private func cancelRequests() {
        graphTask?.cancel()
        relatednessTask?.cancel()
        graphTask = nil
        relatednessTask = nil
    }
}

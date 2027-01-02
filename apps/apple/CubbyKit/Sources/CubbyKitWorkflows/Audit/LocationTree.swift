import CubbyAPI
import CubbyKitCore
import Foundation

/// The canonical recursive projection; root-only attachment metadata is outside the topology.
public typealias LocationTreeNode = LocationTreeNodeOut

extension LocationTreeNodeOut {
    public var childNodes: [LocationTreeNodeOut] { children ?? [] }
    public var directItems: Int { directItemCount ?? 0 }
    public var totalItems: Int { totalItemCount ?? 0 }

    /// Canonical cover already resolved on the tree: the bin's own photo, then its
    /// identity product, then a product stocked inside it.
    public var coverImageURL: URL? {
        Self.coverImageURL(from: fields.displayImages)
    }

    /// Effective location type string from the canonical `fields.type` envelope.
    public var locationType: String? {
        FieldEnvelope(fields.type)?.stringValue
    }

    /// Effective images array from the canonical `fields.images` envelope, or nil when unavailable.
    public var locationImages: [JSONValue]? {
        FieldEnvelope(fields.images)?.arrayValue
    }

    static func coverImageURL(from displayImages: JSONValue) -> URL? {
        let row: JSONValue = ["fields": ["displayImages": displayImages]]
        return row.displayCoverURL
    }
}

/// The whole location tree with an index built once: parents, ancestors, breadcrumbs, and the
/// two derived lists the audit needs (bins to walk under a scope; scopes worth offering).
public struct LocationTree: Sendable, Hashable {
    public let roots: [LocationTreeNode]
    private let nodesByID: [LocationCode: LocationTreeNode]
    private let parentByID: [LocationCode: LocationCode]

    public init(roots: [LocationTreeNode]) {
        self.roots = roots
        var nodes: [LocationCode: LocationTreeNode] = [:]
        var parents: [LocationCode: LocationCode] = [:]
        func visit(_ node: LocationTreeNode, parent: LocationCode?) {
            nodes[node.id] = node
            if let parent { parents[node.id] = parent }
            for child in node.childNodes { visit(child, parent: node.id) }
        }
        for root in roots { visit(root, parent: nil) }
        nodesByID = nodes
        parentByID = parents
    }

    public subscript(id: LocationCode) -> LocationTreeNode? { nodesByID[id] }

    public var count: Int { nodesByID.count }

    public func parent(of id: LocationCode) -> LocationTreeNode? {
        parentByID[id].flatMap { nodesByID[$0] }
    }

    /// Nearest first, root last. Empty for a root.
    public func ancestors(of id: LocationCode) -> [LocationTreeNode] {
        var out: [LocationTreeNode] = []
        var current = parentByID[id]
        while let id = current, let node = nodesByID[id] {
            out.append(node)
            current = parentByID[id]
        }
        return out
    }

    /// Root first, the node itself last. Empty when the id is unknown.
    public func breadcrumb(of id: LocationCode) -> [LocationTreeNode] {
        guard let node = nodesByID[id] else { return [] }
        return ancestors(of: id).reversed() + [node]
    }

    /// A parentless location. Home is the one that matters, but the global Unknown bin is a
    /// root too; both are refused as bins for the same reason (nothing above them to sit in).
    public func isRoot(_ id: LocationCode) -> Bool {
        nodesByID[id] != nil && parentByID[id] == nil
    }

    public func isDescendant(_ id: LocationCode, of ancestor: LocationCode) -> Bool {
        ancestors(of: id).contains { $0.id == ancestor }
    }

    /// The stops of a walk: the scope and every descendant that holds stock directly. A location
    /// with no direct items has no snapshot to reconcile, so it is not a stop (its stocked
    /// descendants still are). Ordered stalest first (never recounted, then oldest
    /// `lastBulkInventory`; ties in tree order) because inventory never auto-decrements, so the
    /// stalest count is the most likely wrong.
    public func auditableBins(under scope: LocationCode) -> [LocationTreeNode] {
        guard let root = nodesByID[scope] else { return [] }
        var out: [LocationTreeNode] = []
        func visit(_ node: LocationTreeNode) {
            if node.directItems > 0 { out.append(node) }
            for child in node.childNodes { visit(child) }
        }
        visit(root)
        return out.enumerated().sorted { a, b in
            switch (a.element.lastBulkInventory, b.element.lastBulkInventory) {
            case (nil, nil): return a.offset < b.offset
            case (nil, _): return true
            case (_, nil): return false
            case let (x?, y?): return x != y ? x < y : a.offset < b.offset
            }
        }.map(\.element)
    }

    /// Every location worth offering as a scope, depth-first with its depth: anything holding
    /// stock somewhere beneath it. An empty Unknown is noise, not a walk.
    public func scopeCandidates() -> [(node: LocationTreeNode, depth: Int)] {
        var out: [(LocationTreeNode, Int)] = []
        func visit(_ node: LocationTreeNode, depth: Int) {
            if node.totalItems > 0 || node.directItems > 0 { out.append((node, depth)) }
            for child in node.childNodes { visit(child, depth: depth + 1) }
        }
        for root in roots { visit(root, depth: 0) }
        return out
    }
}

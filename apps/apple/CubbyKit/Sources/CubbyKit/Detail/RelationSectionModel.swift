import Observation

/// One declared relation section on a detail screen: the target entity's list filtered against
/// the shown record through the section's filter descriptor. Wraps a `GenericEntityListModel` so
/// the section pages, filters and refreshes exactly like the target's own list.
@MainActor
@Observable
public final class RelationSectionModel: Identifiable {
    public let id: String
    public let section: DetailSection
    public let spec: RelationSectionSpec
    public let source: EntityDescriptor
    public let recordID: String
    public let target: EntityDescriptor
    /// The compiler-selected create intent's writable roster.
    public var createFields: [String]? { spec.plan.seed?.fields }
    public let list: GenericEntityListModel
    /// Whether this relation currently includes descendant records via `spec.plan.subtree`.
    public private(set) var includesDescendants = false
    public private(set) var connectionEvidence: [String: ConnectedRecord] = [:]
    public private(set) var connectionError: String?
    private let client: CubbyClient

    /// Non-relation sections have no relation list; all relation semantics are compiler-resolved.
    public convenience init?(
        section: DetailSection,
        source: EntityDescriptor,
        recordID: String,
        client: CubbyClient
    ) {
        guard case .relation(let spec) = section.kind else { return nil }
        self.init(
            id: section.id, section: section, spec: spec, source: source, recordID: recordID,
            client: client)
    }

    /// Creates a relation section from a resolved `RecordPageSection`.
    public convenience init?(
        pageSection: RecordPageSection,
        source: EntityDescriptor,
        recordID: String,
        client: CubbyClient
    ) {
        guard case .relation(let spec) = pageSection.body else { return nil }
        let synthesized = DetailSection(
            id: pageSection.id, title: pageSection.title, group: .standalone,
            explanationField: nil, leadsRunConsole: false, kind: .relation(spec))
        self.init(
            id: pageSection.id, section: synthesized, spec: spec, source: source,
            recordID: recordID, client: client)
    }

    private init(
        id: String,
        section: DetailSection,
        spec: RelationSectionSpec,
        source: EntityDescriptor,
        recordID: String,
        client: CubbyClient
    ) {
        let plan = spec.plan
        let target = EntityCatalog[plan.target]
        self.id = id
        self.section = section
        self.spec = spec
        self.source = source
        self.recordID = recordID
        self.client = client
        self.target = target
        let sort = plan.sort.direction == .desc ? "-\(plan.sort.field)" : plan.sort.field
        var scope = EntityFilterState([plan.filterKey: [recordID]])
        if let subtree = plan.subtree { scope.set(["false"], for: subtree) }
        self.list = GenericEntityListModel(
            descriptor: target,
            client: client,
            pageSize: plan.pageSize,
            sort: sort,
            filters: scope,
            view: .table,
            groupBy: plan.groupBy
        )
    }

    /// Toggles `spec.plan.subtree` ("Include descendants") and reloads the relation rows.
    public func setIncludesDescendants(_ include: Bool) async {
        guard let subtree = spec.plan.subtree, include != includesDescendants else { return }
        includesDescendants = include
        var next = list.filters
        next.set([include ? "true" : "false"], for: subtree)
        await list.apply(filters: next)
        await loadConnectionEvidence()
    }

    /// The draft the section's create button opens the editor with.
    public var createPrefill: [String: JSONValue] {
        guard let seed = spec.plan.seed else { return [:] }
        let value: JSONValue =
            spec.plan.seedMultiple
            ? .array([.string(recordID)])
            : .string(recordID)
        return [seed.field: value]
    }

    /// Target fields already supplied by the enclosing parent record, so embedded relation rows
    /// do not repeat the parent record's name on every row.
    public var suppliedContextFields: Set<String> {
        var keys: Set<String> = [spec.plan.filterKey]
        if let seed = spec.plan.seed { keys.insert(seed.field) }
        for filter in target.filters
        where filter.columnId == spec.plan.filterKey || filter.urlKey == spec.plan.filterKey
            || filter.wire.names.contains(spec.plan.filterKey)
        {
            keys.insert(filter.columnId)
            for field in target.fields where field.columnId == filter.columnId {
                keys.insert(field.key)
            }
        }
        return keys
    }

    public func loadConnectionEvidence() async {
        let ids = list.rows.map(\.id)
        guard !ids.isEmpty else { return }
        do {
            var evidence: [String: ConnectedRecord] = [:]
            for start in stride(from: 0, to: ids.count, by: 50) {
                let page = try await client.connectedRecords(
                    source: EntityRef(entity: source.key, id: recordID),
                    viewKey: "relation:\(spec.relation)", limit: 50,
                    targetIDs: Array(ids[start..<min(start + 50, ids.count)])
                )
                for item in page.items { evidence[item.target.entityId] = item }
            }
            connectionEvidence = evidence
            connectionError = nil
        } catch {
            connectionError = error.userMessage
        }
    }

    /// The declared relation sections of `descriptor`, each bound to `recordID`.
    public static func sections(
        of descriptor: EntityDescriptor, recordID: String, client: CubbyClient
    ) -> [RelationSectionModel] {
        descriptor.presentation.detailSections.compactMap {
            RelationSectionModel(
                section: $0, source: descriptor, recordID: recordID, client: client
            )
        }
    }

    /// Relation sections from `descriptor.presentation.page`, for entities on the planner renderer.
    public static func pageSections(
        of descriptor: EntityDescriptor, recordID: String, client: CubbyClient
    ) -> [RelationSectionModel] {
        descriptor.presentation.page.sections.compactMap {
            RelationSectionModel(
                pageSection: $0, source: descriptor, recordID: recordID, client: client
            )
        }
    }
}

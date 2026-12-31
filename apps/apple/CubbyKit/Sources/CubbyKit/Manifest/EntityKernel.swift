import CubbyAPI
import Foundation

/// Date bounds, sort direction, and page cursor for `entity.timeline`.
public struct EntityTimelineQuery: Hashable, Sendable {
    public enum Order: String, CaseIterable, Hashable, Sendable {
        case desc
        case asc

        public var label: String {
            switch self {
            case .desc: "Newest first"
            case .asc: "Oldest first"
            }
        }
    }

    public var from: String?
    public var to: String?
    public var order: Order?
    public var pageIndex: Int
    public var pageSize: Int?

    public init(
        from: String? = nil,
        to: String? = nil,
        order: Order? = nil,
        pageIndex: Int = 0,
        pageSize: Int? = nil
    ) {
        self.from = from
        self.to = to
        self.order = order
        self.pageIndex = pageIndex
        self.pageSize = pageSize
    }

    /// Initial `From` day in the household timezone, clamped to `to` when `to` is earlier than today.
    public func initialFromDate(now: Date = .now) -> String {
        let today = HouseholdDay.string(for: now)
        if let to, !to.isEmpty, today > to { return to }
        return today
    }

    /// Initial `To` day in the household timezone, clamped to `from` when `from` is later than today.
    public func initialToDate(now: Date = .now) -> String {
        let today = HouseholdDay.string(for: now)
        if let from, !from.isEmpty, today < from { return from }
        return today
    }

    /// Returns an updated query with `from` set and `to` clamped so `from <= to`, resetting to page 0.
    public func settingFrom(_ newFrom: String?) -> EntityTimelineQuery {
        var next = self
        next.from = newFrom
        if let newFrom, let existingTo = next.to, !newFrom.isEmpty, !existingTo.isEmpty,
            newFrom > existingTo
        {
            next.to = newFrom
        }
        next.pageIndex = 0
        return next
    }

    /// Returns an updated query with `to` set and `from` clamped so `from <= to`, resetting to page 0.
    public func settingTo(_ newTo: String?) -> EntityTimelineQuery {
        var next = self
        next.to = newTo
        if let newTo, let existingFrom = next.from, !newTo.isEmpty, !existingFrom.isEmpty,
            newTo < existingFrom
        {
            next.from = newTo
        }
        next.pageIndex = 0
        return next
    }
}

/// Thrown when a catalog entity does not support the requested kernel action.
public enum EntityOperationError: Error, Sendable, Hashable {
    case unsupported(EntityKey, EntityAction)
    /// A create response whose item carries no string `id`.
    case missingCreatedID(EntityKey)
}

/// How the native client reads an entity: the entity kernel, the one exceptional USDA adapter,
/// or not at all.
public enum NativeReadKind: String, Sendable, Hashable, Decodable {
    case unavailable, kernel, usdaFood
}

/// One entity's native capabilities: the `kernel` member of its `Generated/entity-manifest.json`
/// entry (written by `apps/web/generator/http-api/entity-kernel.ts` from the entity declarations),
/// which leaves out a member at its default.
struct EntityKernelCapabilities: Decodable, Sendable {
    /// One flat filter name: its place in the list body (`path`, the name itself when absent) and
    /// the JSON kind it travels as.
    struct Parameter: Decodable, Sendable {
        enum Kind: String, Decodable, Sendable { case string, number, integer, boolean, strings }
        let path: [String]?
        let type: Kind
        let values: [String]?
    }

    let actions: Set<EntityAction>
    let nativeActions: Set<EntityAction>
    let read: NativeReadKind
    let imageAttach: Bool
    let imageOrder: Bool
    /// The atomic bulk update's accepted keys, in declaration order.
    let bulkFields: [String]
    let parameters: [String: Parameter]

    private enum CodingKeys: String, CodingKey {
        case actions, nativeActions, read, imageAttach, imageOrder, bulkFields, parameters
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        actions = try container.decode(Set<EntityAction>.self, forKey: .actions)
        nativeActions = try container.decode(Set<EntityAction>.self, forKey: .nativeActions)
        read = try container.decode(NativeReadKind.self, forKey: .read)
        imageAttach = try container.decodeIfPresent(Bool.self, forKey: .imageAttach) ?? false
        imageOrder = try container.decodeIfPresent(Bool.self, forKey: .imageOrder) ?? false
        bulkFields = try container.decodeIfPresent([String].self, forKey: .bulkFields) ?? []
        parameters = try container.decodeIfPresent([String: Parameter].self, forKey: .parameters) ?? [:]
    }
}

extension EntityKey {
    fileprivate var kernel: EntityKernelCapabilities? { EntityCatalog.kernels[self] }

    /// The kernel actions the HTTP API serves for this entity.
    public var httpActions: Set<EntityAction> { kernel?.actions ?? [] }

    /// What the native client can do: `httpActions` plus an entity-domain `list`/`detail` RPC.
    public var nativeActions: Set<EntityAction> { kernel?.nativeActions ?? [] }

    public var nativeReadKind: NativeReadKind { kernel?.read ?? .unavailable }

    /// Whether the entity's update accepts `pendingImageIds`.
    public var acceptsImageAttach: Bool { kernel?.imageAttach ?? false }

    /// The keys one atomic bulk update accepts; empty when the entity has no bulk update.
    public var bulkUpdateFields: [String] { kernel?.bulkFields ?? [] }
}

extension EntityDescriptor {
    /// The kernel list body (`entity.list`): flat
    /// filter names re-nested and typed from the catalog, a 1-based page as the 0-based
    /// `pageIndex`, `sort` (`name,-createdAt`) as `[{orderBy, direction}]`, and the
    /// ordered `groupBy` dimensions, each with its own ancestor level or calendar bucket.
    func listInput(
        page: Int, pageSize: Int, sort: String?, filters: EntityFilterState,
        groupBy: [ListGroupDimension] = [], resultMembership: ListResultMembership = .known,
        nesting: ListNestingRequest? = nil, fields: [String]? = nil,
        foldGroups: Bool = false, foldGroupLeaderId: String? = nil,
        includeTotals: Bool = false
    ) throws -> [String: JSONValue] {
        var input: [String: JSONValue] = [
            "entity": .string(key.rawValue),
            "filters": .object(try filterBody(filters, includeWindow: false)),
            "pagination": .object([
                "pageIndex": .number(Double(max(0, page - 1))), "pageSize": .number(Double(pageSize)),
            ]),
            "includeTotals": .bool(includeTotals),
        ]
        if let sort {
            input["sort"] = .array(
                sort.split(separator: ",").map { field in
                    .object([
                        "orderBy": .string(field.hasPrefix("-") ? String(field.dropFirst()) : String(field)),
                        "direction": .string(field.hasPrefix("-") ? "desc" : "asc"),
                    ])
                })
        }
        if !groupBy.isEmpty { input["groupBy"] = try JSONValue(encoding: groupBy) }
        if let nesting { input["nesting"] = nesting.json }
        if let fields {
            input["fields"] = .array(fields.map(JSONValue.string))
            input["includeCount"] = false
            input["includeActions"] = false
            input["includeSummaries"] = false
        }
        if resultMembership != .known {
            input["resultMembership"] = try JSONValue(encoding: resultMembership)
        }
        if let foldGroupLeaderId {
            input["foldGroupLeaderId"] = .string(foldGroupLeaderId)
        } else if foldGroups {
            input["foldGroups"] = .bool(true)
        }
        return input
    }

    /// The values a filter accepts when its catalog `options` are nil (the server supplies
    /// them); nil when `wireKey` is not an enum filter.
    public func filterValues(for wireKey: String) -> [String]? {
        key.kernel?.parameters[wireKey]?.values
    }

    /// One page of rows as the dynamic projection `EntityRow` reads.
    func listPage(
        client: CubbyClient, page: Int, pageSize: Int, sort: String?, filters: EntityFilterState,
        groupBy: [ListGroupDimension] = [], resultMembership: ListResultMembership = .known,
        nesting: ListNestingRequest? = nil, fields: [String]? = nil,
        foldGroups: Bool = false, foldGroupLeaderId: String? = nil,
        includeTotals: Bool = false
    ) async throws -> ListPage<JSONValue> {
        try require(.list)
        let body = try listInput(
            page: page, pageSize: pageSize, sort: sort, filters: filters, groupBy: groupBy,
            resultMembership: resultMembership, nesting: nesting, fields: fields,
            foldGroups: foldGroups, foldGroupLeaderId: foldGroupLeaderId,
            includeTotals: includeTotals)
        let response = try await client.native_entity_list(body: .object(body))
        guard let meta = response["meta"] else { throw EntityOperationError.unsupported(key, .list) }
        return try ListPage(items: response["items"]?.arrayValue ?? [], wireMeta: meta)
    }

    /// Whether `CubbyClient.rows` can read this type.
    public var readsRowsInBatches: Bool { key.nativeReadKind == .kernel }

    /// The rows for `ids` in one read, each carrying only `fields`. An id the server does not
    /// have is simply absent.
    func rows(client: CubbyClient, ids: [String], fields: [String]?) async throws -> [JSONValue] {
        try require(.list)
        var body = try listInput(
            page: 1, pageSize: ids.count, sort: nil, filters: EntityFilterState(), fields: fields)
        body["filters"] = .object(["ids": .array(ids.map(JSONValue.string))])
        return try await client.native_entity_list(body: .object(body))["items"]?.arrayValue ?? []
    }

    /// `entity.timeline` over the same filter state as `listPage`, plus `ids`, `from`, `to`,
    /// `order`, and pagination (`pageIndex`, `pageSize`).
    func timeline(
        client: CubbyClient,
        filters: EntityFilterState,
        query: EntityTimelineQuery = EntityTimelineQuery()
    ) async throws -> EntityTimelineOut {
        try require(.timeline)
        var body = try filterBody(filters, includeWindow: true)
        var windowObj = body.removeValue(forKey: "window")?.objectValue ?? [:]
        if let from = query.from, !from.isEmpty { windowObj["from"] = .string(from) }
        if let to = query.to, !to.isEmpty { windowObj["to"] = .string(to) }
        if let order = query.order { windowObj["order"] = .string(order.rawValue) }
        var paginationObj: [String: JSONValue] = [:]
        if query.pageIndex > 0 { paginationObj["pageIndex"] = .number(Double(query.pageIndex)) }
        if let pageSize = query.pageSize { paginationObj["pageSize"] = .number(Double(pageSize)) }
        let input: JSONValue = .object([
            "entity": .string(key.rawValue),
            "filters": .object(body),
            "window": .object(windowObj),
            "pagination": .object(paginationObj),
        ])
        return try await client.native_entity_timeline(body: input)
    }

    /// One row by shortcode, as the dynamic projection `EntityRow` reads.
    func getRow(client: CubbyClient, id: String) async throws -> JSONValue? {
        try require(.get)
        let input: JSONValue = ["entity": .string(key.rawValue), "shortcode": .string(id)]
        return try await client.native_entity_detail(body: input)
    }

    /// `entity.mutate` create; returns the new record's id. The server parses `body` with the
    /// entity's create schema, so an unknown key is its 400.
    func create(_ body: JSONValue, client: CubbyClient) async throws -> String {
        try require(.create)
        let result = try await client.native_entity_mutate(
            body: ["action": "create", "entity": .string(key.rawValue), "data": body])
        guard let id = result["item"]?["id"]?.stringValue else {
            throw EntityOperationError.missingCreatedID(key)
        }
        return id
    }

    /// `entity.mutate` update with a partial body; `null` clears a field.
    func update(_ body: JSONValue, id: String, client: CubbyClient) async throws {
        try require(.update)
        _ = try await client.native_entity_mutate(
            body: ["action": "update", "entity": .string(key.rawValue), "id": .string(id), "data": body])
    }

    /// One server transaction for the selection, including normal entity invariants and side effects.
    func bulkUpdate(_ body: JSONValue, ids: [String], client: CubbyClient) async throws -> Int {
        try require(.bulkUpdate)
        var seen = Set<String>()
        let uniqueIDs = ids.filter { seen.insert($0).inserted }
        let result = try await client.native_entity_mutate(
            body: [
                "action": "bulkUpdate", "entity": .string(key.rawValue),
                "ids": .array(uniqueIDs.map { .string($0) }), "data": body,
            ])
        guard result["action"]?.stringValue == "bulkUpdate",
            result["entity"]?.stringValue == key.rawValue,
            let updated = result["updatedReferences"]?.arrayValue
        else { throw URLError(.cannotParseResponse) }
        return updated.count
    }

    /// `entity.mutate` merge: folds `mergeIds` into `keepId` and removes them. `survivorValues` are
    /// the conflicting fields' chosen candidate values; the server applies them in the merge's
    /// transaction, so a refused merge changes nothing. Irreversible: only the merge sheet calls
    /// it, after its explicit confirmation.
    func merge(
        keepID: String, mergeIDs: [String], survivorValues: [String: JSONValue], client: CubbyClient
    ) async throws {
        try require(.merge)
        var command: [String: JSONValue] = [
            "action": "merge", "entity": .string(key.rawValue),
            "data": ["keepId": .string(keepID), "mergeIds": .array(mergeIDs.map { .string($0) })],
        ]
        if !survivorValues.isEmpty { command["survivorValues"] = .object(survivorValues) }
        _ = try await client.native_entity_mutate(body: .object(command))
    }

    /// `entity.mutate` delete. Destructive: only the hero-action runner calls it, behind an
    /// explicit confirmation.
    func delete(id: String, client: CubbyClient) async throws {
        try await delete(ids: [id], client: client)
    }

    /// One kernel delete for a list selection; the server removes all of them or none.
    func delete(ids: [String], client: CubbyClient) async throws {
        try require(.delete)
        _ = try await client.native_entity_mutate(
            body: [
                "action": "delete", "entity": .string(key.rawValue), "ids": .array(ids.map { .string($0) }),
            ])
    }

    /// An update carrying only `pendingImageIds`, for entities whose update declares it.
    func attachImages(_ imageIds: [ImageCode], to id: String, client: CubbyClient) async throws {
        guard key.kernel?.imageAttach == true else { throw EntityOperationError.unsupported(key, .update) }
        try await update(
            ["pendingImageIds": .array(imageIds.map { .string($0.rawValue) })], id: id, client: client)
    }

    /// An update carrying only `imageOrder`.
    func setImageOrder(_ imageIds: [ImageCode], on id: String, client: CubbyClient) async throws {
        guard key.kernel?.imageOrder == true else { throw EntityOperationError.unsupported(key, .update) }
        try await update(
            ["imageOrder": .array(imageIds.map { .string($0.rawValue) })], id: id, client: client)
    }

    private func require(_ action: EntityAction) throws {
        guard key.httpActions.contains(action) else { throw EntityOperationError.unsupported(key, action) }
    }

    /// Flat filter names as the kernel's nested, typed `filters` object. A timeline's window
    /// names land under `window`.
    func filterBody(_ filters: EntityFilterState, includeWindow: Bool) throws -> [String: JSONValue] {
        let parameters = key.kernel?.parameters ?? [:]
        var result: [String: JSONValue] = [:]
        for (name, value) in filters.values.sorted(by: { $0.key < $1.key }) {
            guard let parameter = parameters[name] else {
                throw EntityFilterError.unknownParameter(key, name)
            }
            let path = parameter.path ?? [name]
            guard includeWindow || path.first != "window" else {
                throw EntityFilterError.unknownParameter(key, name)
            }
            let converted = try parameter.json(value, name: name)
            switch path.count {
            case 1: result[path[0]] = converted
            default:
                var nested = result[path[0]]?.objectValue ?? [:]
                nested[path[1]] = converted
                result[path[0]] = .object(nested)
            }
        }
        return result
    }
}

extension EntityKernelCapabilities.Parameter {
    fileprivate func json(_ value: [String], name: String) throws -> JSONValue {
        let check = { (raw: String) throws -> String in
            if let values, !values.contains(raw) {
                throw EntityFilterError.invalidValue(
                    parameter: name, value: raw, expected: "one of \(values.joined(separator: ", "))")
            }
            return raw
        }
        switch type {
        case .string: return .string(try check(try value.string(name)))
        case .strings: return .array(try value.map { .string(try check($0)) })
        case .number: return .number(try value.double(name))
        case .integer: return .number(Double(try value.int(name)))
        case .boolean: return .bool(try value.bool(name))
        }
    }
}

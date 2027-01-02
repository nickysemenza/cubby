import CubbyAPI
import Foundation
import HTTPTypes

/// The single typed path into `/api/operations`. Every operation the app, the widgets, and the CLI use is
/// a named method here; nothing loosely-typed survives (`CubbyDebugClient` exists only for the
/// CLI's `call` escape hatch).
///
/// Generic Browse lists and details go through `EntityDescriptor`'s generated switches, which
/// decode the typed page and then project it into `JSONValue` — the wire is typed even where the
/// screen is not.
public actor CubbyClient {
    public let baseURL: URL
    public let credentials: CredentialProvider
    let nativeTransport: NativeHTTPTransport
    let plotCatalogCache: PlotCatalogCache

    public init(
        baseURL: URL, credentials: CredentialProvider, identity: ClientIdentity = .unknown,
        session: URLSession = .cubbyShared,
        requestObserver: (any RequestObserver)? = nil
    ) {
        self.baseURL = baseURL
        self.credentials = credentials
        self.nativeTransport = NativeHTTPTransport(
            baseURL: baseURL, credentials: credentials, identity: identity, session: session,
            observer: requestObserver)
        self.plotCatalogCache = PlotCatalogCache()
    }

    package func receiveExpense(
        _ input: InventoryReceiveExpenseInput, idempotencyKey: String
    ) async throws {
        let _: InventoryReceiveExpenseOutput = try await nativeTransport.send(
            operationID: "inventory.receiveExpense", body: JSONEncoder.cubby().encode(input),
            idempotencyKey: idempotencyKey, decoding: InventoryReceiveExpenseOutput.self)
    }

    // MARK: - Products

    public func product(_ id: ProductCode) async throws -> ProductDetail {
        guard let row = try await EntityCatalog[.product].getRow(client: self, id: id.rawValue) else {
            throw DecodingError.dataCorrupted(
                .init(codingPath: [], debugDescription: "Product detail returned null"))
        }
        return try row.decoded()
    }

    /// Find-or-create by a raw scanned code, resolved server-side: an ISBN becomes a book, a
    /// barcode a product, a product label the product itself; an unreadable code is the server's
    /// validation error.
    public func findOrCreateProduct(raw: String) async throws -> ProductFindOrCreateByUPCOut {
        return try await native_product_findOrCreateByCode(body: .scan(.init(value: raw)))
    }

    /// Spotlight indexes stocked products and all rows of its other exposed kinds.
    public func spotlightPage(_ descriptor: EntityDescriptor, page: Int, pageSize: Int) async throws
        -> ListPage<EntityRow>
    {
        var filters = EntityFilterState()
        if descriptor.key == .product {
            filters.set(
                [PresenceFilterValue.has.rawValue],
                for: EntityKey.product.filterParameter("relatedInventoryPresenceFilter"))
        }
        return try await list(
            descriptor, page: page, pageSize: pageSize, filters: filters,
            fields: descriptor.spotlightFields)
    }

    /// The ids of products that have at least one image, newest first. List rows carry image ids
    /// but no URLs, so the on-device cover index pages ids here and fetches each detail after.
    public func productIDsWithImages(page: Int = 1, pageSize: Int = 100) async throws -> ListPage<ProductCode>
    {
        let rows = try await list(
            EntityCatalog[.product], page: page, pageSize: pageSize, sort: "-createdAt",
            filters: EntityFilterState([
                EntityKey.product.filterParameter("image"): [PresenceFilterValue.has.rawValue]
            ]))
        return ListPage(items: rows.items.map { ProductCode($0.id) }, meta: rows.meta)
    }

    /// Existing products carrying `gtin` in any spelling (UPC-A, EAN-13, GTIN-14 — the server
    /// widens the term). A lookup, never a create: the Search tab shows what is already here.
    public func products(matchingBarcode gtin: String) async throws -> [EntityRow] {
        try await list(
            EntityCatalog[.product], page: 1, pageSize: 5, sort: "name",
            filters: EntityFilterState([EntityKey.product.filterParameter("primaryGtin"): [gtin]])
        ).items
    }

    // MARK: - Generic entity access

    public func fieldExplanation(
        subject: EntityRef, field: String, surface: String = "detail", scope: EntityRef? = nil
    ) async throws -> FieldExplanationOutput {
        let entityKind = subject.entity
        return try await native_fieldExplanation_explain(
            body: .init(
                entityKind: entityKind, entityId: subject.id, field: field,
                scope: scope.map { EntityRefInput(entityKind: $0.entity, entityId: $0.id) },
                surface: .init(rawValue: surface))
        )
    }

    public func fieldExplanationWithRaw(
        subject: EntityRef, field: String, surface: String = "detail", scope: EntityRef? = nil,
        displayedResult: FieldExplanationInputDisplayedResult? = nil
    ) async throws -> (explanation: FieldExplanationOutput, raw: JSONValue) {
        let raw: JSONValue = try await request(
            "fieldExplanation.explain",
            body: FieldExplanationInput(
                entityKind: subject.entity, entityId: subject.id, field: field,
                displayedResult: displayedResult,
                scope: scope.map { EntityRefInput(entityKind: $0.entity, entityId: $0.id) },
                surface: .init(rawValue: surface)))
        return (try raw.decoded(), raw)
    }

    /// One page of rows through the entity's generated native read kind. `filters` are keyed by
    /// `FilterDescriptor.wire`; an unknown name throws `EntityFilterError` before any request.
    public func list(
        _ descriptor: EntityDescriptor,
        page: Int = 1,
        pageSize: Int = 50,
        sort: String? = nil,
        filters: EntityFilterState = EntityFilterState(),
        groupBy: [ListGroupDimension] = [], resultMembership: ListResultMembership = .known,
        nesting: ListNestingRequest? = nil, fields: [String]? = nil,
        foldGroups: Bool = false, foldGroupLeaderId: String? = nil,
        includeTotals: Bool = false, nativePresentation: Bool = false
    ) async throws -> ListPage<EntityRow> {
        switch descriptor.key.nativeReadKind {
        case .usdaFood:
            return try await usdaFoodPage(
                descriptor, page: page, pageSize: pageSize, sort: sort, filters: filters)
        case .kernel:
            let body = try descriptor.listInput(
                page: page, pageSize: pageSize, sort: sort, filters: filters,
                groupBy: groupBy, resultMembership: resultMembership,
                options: .init(
                    nesting: nesting, fields: fields, foldGroups: foldGroups,
                    foldGroupLeaderId: foldGroupLeaderId, includeTotals: includeTotals,
                    nativePresentation: nativePresentation))
            let response = try await native_entity_list(body: .object(body))
            guard let meta = response["meta"] else {
                throw EntityOperationError.unsupported(descriptor.key, .list)
            }
            if nativePresentation {
                let _: NativeListPresentation? = try NativePresentationRequest.decode(meta["presentation"])
            }
            return try ListPage(
                items: (response["items"]?.arrayValue ?? []).compactMap(descriptor.row(from:)), wireMeta: meta
            )
        case .unavailable:
            throw EntityOperationError.unsupported(descriptor.key, .list)
        }
    }

    /// `entity.timeline` for the same filter state a list takes, plus `ids`, `from`,
    /// `to`, `order`, and pagination (`pageIndex`, `pageSize`).
    public func timeline(
        _ descriptor: EntityDescriptor,
        filters: EntityFilterState = EntityFilterState(),
        query: EntityTimelineQuery = EntityTimelineQuery()
    ) async throws -> EntityTimelineOut {
        return try await descriptor.timeline(client: self, filters: filters, query: query)
    }

    /// `entity.mutate` create from an editor's draft; returns the new record's id. The server
    /// parses the body with the entity's create schema, so an unknown key is its 400.
    public func create(_ descriptor: EntityDescriptor, body: [String: JSONValue]) async throws -> String {
        return try await descriptor.create(.object(body), client: self)
    }

    /// `entity.mutate` update from an editor's patch: changed values and the cleared keys as
    /// `null` (an omitted field means "leave as is"). An empty patch sends nothing.
    public func update(
        _ descriptor: EntityDescriptor, id: String, patch: EntityPatch, expectedRevision: String? = nil
    ) async throws {
        guard !patch.isEmpty else { return }
        var body = patch.values
        for key in patch.cleared { body[key] = .null }
        return try await descriptor.update(
            .object(body), id: id, client: self, expectedRevision: expectedRevision)
    }

    /// Applies one atomic catalog bulk update. Explicit nulls clear fields; omitted fields stay unchanged.
    public func bulkUpdate(
        _ descriptor: EntityDescriptor, ids: [String], data: [String: JSONValue]
    ) async throws -> Int {
        return try await descriptor.bulkUpdate(.object(data), ids: ids, client: self)
    }

    /// The server's merge preview for `ids`: its suggested survivor, the scalar fields the
    /// candidates disagree on (each candidate's value worded by the server), each candidate's
    /// connection dispositions, and what refuses merging into `keepID` (default: the suggestion).
    public func mergePreview(_ key: EntityKey, ids: [String], keepID: String? = nil) async throws
        -> EntityMergePreviewOut
    {
        try await native_entity_mergePreview(body: .init(entity: key, ids: ids, keepId: keepID))
    }

    /// The kernel merge web runs: `mergeIDs` fold into `keepID`, which takes `survivorValues` in
    /// the same transaction. Irreversible; the merge sheet calls it only after the person confirms.
    public func merge(
        _ descriptor: EntityDescriptor, keepID: String, mergeIDs: [String],
        survivorValues: [String: JSONValue] = [:]
    ) async throws {
        try await descriptor.merge(
            keepID: keepID, mergeIDs: mergeIDs, survivorValues: survivorValues, client: self)
    }

    /// `entity.mutate` delete. Destructive: only `HeroActionRunner` calls it, and only after
    /// the person confirmed behind the connection-impact preview.
    public func delete(_ descriptor: EntityDescriptor, id: String) async throws {
        return try await descriptor.delete(id: id, client: self)
    }

    /// One kernel delete for a confirmed list selection.
    public func delete(_ descriptor: EntityDescriptor, ids: [String]) async throws {
        return try await descriptor.delete(ids: ids, client: self)
    }

    /// One image with its owning records through the kernel `get` every entity shares. The
    /// photo views consume the generated detail contract.
    public func imageDetail(id: String) async throws -> ImageDetailOut {
        guard let row = try await EntityCatalog[.image].getRow(client: self, id: id) else {
            throw DecodingError.dataCorrupted(
                .init(codingPath: [], debugDescription: "Image detail returned null"))
        }
        return try row.decoded()
    }

    /// One row by id, or `nil` when the server does not have it.
    public func row(
        _ descriptor: EntityDescriptor, id: String, nativePresentation: Bool = false
    ) async throws -> EntityRow? {
        switch descriptor.key.nativeReadKind {
        case .usdaFood:
            guard let fdcID = Int(id) else {
                throw EntityFilterError.invalidValue(
                    parameter: "id", value: id, expected: "a numeric FDC ID")
            }
            let food = try await native_usdaFood_detail(body: .init(id: fdcID))
            guard food != .null else {
                return nil
            }
            let raw = try usdaFoodJSON(food)
            return descriptor.row(from: raw)
        case .kernel:
            guard
                let raw = try await descriptor.getRow(
                    client: self, id: id, nativePresentation: nativePresentation)
            else { return nil }
            let plan: NativeDetailPresentation? =
                nativePresentation ? try NativePresentationRequest.decode(raw["presentation"]) : nil
            return descriptor.row(from: raw, nativePresentation: plan)
        case .unavailable:
            throw EntityOperationError.unsupported(descriptor.key, .get)
        }
    }

    /// The rows for `ids` in one read, each carrying only `fields` (default: a list row's
    /// fields); empty for an entity without a kernel read.
    public func rows(_ descriptor: EntityDescriptor, ids: [String], fields: [String]? = nil) async throws
        -> [EntityRow]
    {
        guard descriptor.key.nativeReadKind == .kernel, !ids.isEmpty else { return [] }
        return try await descriptor.rows(client: self, ids: ids, fields: fields)
            .compactMap(descriptor.row(from:))
    }

    // MARK: - Entity relationships

    /// Physical graph edges and the advisory disposition for delete or merge.
    public func physicalConnections(id: String, previewDelete: Bool = false) async throws
        -> EntityConnectionsOut
    {
        return try await native_entity_connections(
            body: .init(id: id, operation: previewDelete ? .delete : nil)
        )
    }

    public func connectedRecords(
        source: EntityRef, viewKey: String, offset: Int = 0, limit: Int = 20,
        targetIDs: [String]? = nil
    ) async throws -> ConnectedRecordsOutput {
        return try await native_entity_connectedRecords(
            body:
                .init(
                    source: source.graphRootInput, viewKey: viewKey,
                    targetIds: targetIDs, offset: offset, limit: limit
                )
        )
    }

    /// Every curated connected view of `source` in manifest order: each view's complete count and
    /// its first `limit` rows. When `allowedDirectRelations` is set, the server filters 1-hop
    /// routes to those direct relations before sampling and counting while retaining indirect
    /// multi-hop connections.
    public func connectedRecordsPreview(
        source: EntityRef,
        limit: Int = 3,
        allowedDirectRelations: [String]? = nil
    ) async throws -> ConnectedRecordsPreviewOutput {
        return try await native_entity_connectedRecordsPreview(
            body: .init(
                source: source.graphRootInput,
                limit: limit,
                allowedDirectRelations: allowedDirectRelations.map { $0.sorted() }
            )
        )
    }

    public func relationshipPage(
        root: EntityRef,
        relationshipKey: String,
        offset: Int,
        limit: Int
    ) async throws -> EntityGraphOutput {
        return try await native_entity_graph(
            body:
                .init(
                    roots: [root.graphRootInput],
                    relationshipKeys: [relationshipKey],
                    offset: offset,
                    limit: min(25, max(1, limit))
                )

        )
    }

    public func relatedness(for source: EntityRef) async throws -> RecommendationWorkbenchOut {
        let entity = EmbeddableEntity(rawValue: source.entityKind.rawValue)
        guard EntityCatalog[source.entity].hasRelatedness, EmbeddableEntity.allCases.contains(entity) else {
            return .init(status: .unavailable, items: [])
        }
        return try await native_relatedness_forEntity(body: .init(entity: entity, id: source.entityId))
    }

    // MARK: - Images

    /// One bounded, transactional library sighting page (`image.recordSightings`); the server
    /// upserts by image/owner/asset key, so a resent page changes nothing.
    public func recordImageSightings(_ items: [ImageSightingRecordItem]) async throws {
        guard !items.isEmpty else { return }
        _ = try await native_image_recordSightings(body: .init(items: items))
    }

    /// Attaches already-uploaded images to any entity whose update body takes `pendingImageIds`.
    public func attachImages(_ ids: [ImageCode], to descriptor: EntityDescriptor, id: String) async throws {
        return try await descriptor.attachImages(ids, to: id, client: self)
    }

    public func setImageOrder(_ ids: [ImageCode], on descriptor: EntityDescriptor, id: String) async throws {
        return try await descriptor.setImageOrder(ids, on: id, client: self)
    }

    /// Audit entries, newest first: the household's, or the member's own plus what belongs to
    /// nobody. The opaque cursor is passed back unchanged.
    public func auditHistory(
        cursor: String? = nil, limit: Int = 50, orders: OrderScope = .everyone,
        createdAtFrom: Date? = nil
    ) async throws -> AuditLogListOut {
        let fromString = createdAtFrom.map { LenientISO8601DateTranscoder().encode($0) }
        return try await native_auditLog_list(
            body: .init(
                orders: .init(rawValue: orders.rawValue), createdAtFrom: fromString,
                limit: limit, cursor: cursor))
    }

    /// Advances the signed-in member's household activity watermark to now.
    public func markActivitySeen() async throws -> ActivitySeenOut {
        try await request("observability.markActivitySeen", body: EmptyOperationBody())
    }

    /// The device-run local analysis persisted at import time (`photo-local-analysis`), or `nil`
    /// when none has been recorded yet. Null is a successful operation result.
    public func imageAnalysis(_ id: ImageCode) async throws -> ImageAnalysisOutputValue? {
        return try await native_image_analysis(body: .init(id: id.rawValue))
    }

    /// Backfills a device-run analysis onto an already-uploaded image. The server re-checks
    /// `status`/`sha256` transactionally and refuses with `IMAGE_PRECONDITION_FAILED` when the
    /// analysis does not describe the row's current bytes.
    public func recordImageAnalysis(
        _ id: ImageCode, _ analysis: ImageAnalysisOutputValue
    ) async throws -> Bool {
        try await native_image_recordAnalysis(body: .init(id: id.rawValue, analysis: analysis)).saved
    }

    /// The entity's image ids in display order — the order `setImageOrder` rewrites. The detail
    /// payload's `attachments` carry full bodies (URLs included); only the id is projected out
    /// here because that is all this call is for.
    public func imageIDs(_ descriptor: EntityDescriptor, id: String) async throws -> [ImageCode] {
        guard let raw = try await descriptor.getRow(client: self, id: id) else { return [] }
        return descriptor.row(from: raw)?.imageIDs ?? []
    }

    public func markUploaded(_ id: ImageCode) async throws {
        _ = try await native_image_markUploaded(body: .init(id: id))
    }

    /// Idempotent device-side status for one photo-run image target
    /// (`PhotoImportRunUploader`'s queued/running/paused/failed telemetry as it works through a
    /// run). Repeating the same `(run, image, state)` is a server no-op, so callers may fire this
    /// without tracking whether a previous report for the same state landed.
    public func reportRunDeviceWork(
        run: RunShortcode, image: ImageCode, state: RunTargetDeviceWorkState, error: String? = nil
    ) async throws -> Bool {
        return try await native_run_reportDeviceWork(
            body: .init(run: run, image: image, state: state, error: error)
        ).recorded
    }

    // MARK: - Scanning and inventory

    /// One raw scanner or keyboard value at a location, classified by the server: a barcode,
    /// an ISBN, a product label (legacy `P-` included), or a validation error naming why not.
    public func scan(raw: String, at location: LocationCode) async throws -> ScanAtLocationOut {
        return try await native_inventory_scanAtLocation(
            body:
                .init(locationId: location, code: .value1(.scan(.init(value: raw))))
        )
    }

    package func scanJSON(raw: String, at location: LocationCode) async throws -> JSONValue {
        try await request(
            "inventory.scanAtLocation",
            body: ScanAtLocationInput(locationId: location, code: .value1(.scan(.init(value: raw)))))
    }

    public func resolveStrays(to target: LocationCode, moves: [StrayMove]) async throws
        -> ResolveScanStraysOut
    {
        return try await native_inventory_resolveScanStrays(
            body:
                .init(
                    targetLocationId: target,
                    moves: moves.map {
                        .init(
                            entryId: $0.entryId,
                            quantity: $0.quantity.map { PositivePointAmount(value: $0, unit: "each") })
                    })
        )
    }

    /// Products stocked in more than one location, for the Duplicate badge.
    public func findDuplicates() async throws -> Set<ProductCode> {
        return Set(try await native_inventory_findDuplicates(body: .init()).map(\.id))
    }

    // MARK: - Tasks

    public func todayBriefing() async throws -> EntityReportOut {
        try await entityReport(
            slot: .taskBriefing, scope: .list(.init(entity: .task, filters: [:])))
    }

    /// Every location, by name, for the sweep's bin picker.
    public func locationOptions(page: Int = 1, pageSize: Int = 200) async throws -> ListPage<LocationChoice> {
        let rows = try await list(EntityCatalog[.location], page: page, pageSize: pageSize, sort: "name")
        return ListPage(
            items: rows.items.map {
                LocationChoice(
                    id: LocationCode($0.id), name: $0.raw["name"]?.stringValue ?? $0.title,
                    parentName: $0.raw["parent"]?["name"]?.stringValue, imageURL: $0.imageURL)
            },
            meta: rows.meta)
    }

    /// The global "Unknown" location, created on first use.
    public func ensureGlobalUnknownLocation() async throws -> LocationCode {
        return try await native_location_ensureGlobalUnknown().id
    }

    /// `location.makeTree` decoded straight into the recursive tree projection; each root's
    /// detail-only fields (cover, attachments, breadcrumb) are outside the topology.
    package func locationTreeRoots() async throws -> [LocationTreeNodeOut] {
        try await request("location.makeTree")
    }

    // MARK: - Search, dashboards, and the assistant

    /// `kinds` narrows to those entity types; `nil` searches every intent-exposed entity.
    public func search(_ text: String, kinds: [EntityKey]? = nil, limit: Int = 10, offset: Int = 0)
        async throws -> [SearchHit]
    {
        guard let query = searchFindInput(text, kinds: kinds, limit: limit, offset: offset) else {
            return []
        }
        return try await native_search_find(body: query)
    }

    package func searchJSON(_ text: String, kinds: [EntityKey]? = nil, limit: Int = 10, offset: Int = 0)
        async throws -> JSONValue
    {
        guard let query = searchFindInput(text, kinds: kinds, limit: limit, offset: offset) else {
            return .array([])
        }
        return try await request("search.find", body: query)
    }

    private func normalizedSearchQuery(
        _ text: String, kinds: [EntityKey]?, limit: Int
    ) -> (query: String, limit: Int, entityKinds: [String])? {
        let trimmed = String(
            text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(SearchHit.maxQueryLength))
        guard !trimmed.isEmpty else { return nil }
        return (
            query: trimmed,
            limit: min(max(limit, 1), SearchHit.maxLimit),
            // The search input takes raw catalog keys. For a hit with an undeclared kind,
            // `SearchHit.key` is nil.
            entityKinds: (kinds ?? EntityCatalog.intentExposed.map(\.key)).map(\.rawValue)
        )
    }

    private func searchFindInput(
        _ text: String, kinds: [EntityKey]?, limit: Int, offset: Int
    ) -> SearchFindInput? {
        guard let normalized = normalizedSearchQuery(text, kinds: kinds, limit: limit) else {
            return nil
        }
        var query = SearchFindInput(
            query: normalized.query, limit: normalized.limit, offset: max(0, offset)
        )
        query.entityKinds = normalized.entityKinds
        return query
    }

    private static let emptyGroupedSearchJSON = Data(
        #"{"groups":[],"countsByKind":{},"cappedKinds":[],"diagnostics":{"totalMs":0,"readPolicy":"cached","returnedCount":0,"stages":[]}}"#
            .utf8)

    /// Grouped search (`search.grouped`) that folds Product size/version groups post-retrieval.
    public func searchGrouped(_ text: String, kinds: [EntityKey]? = nil, limit: Int = 30)
        async throws -> GroupedSearchOut
    {
        guard let normalized = normalizedSearchQuery(text, kinds: kinds, limit: limit) else {
            return try JSONDecoder.cubby().decode(
                GroupedSearchOut.self, from: Self.emptyGroupedSearchJSON)
        }
        var query = SearchQueryInput(query: normalized.query, limit: normalized.limit)
        query.entityKinds = normalized.entityKinds
        return try await searchGrouped(query)
    }

    /// The meals planned for one household calendar day.
    public func meals(on date: Date) async throws -> [EntityRow] {
        let day = HouseholdDay.string(for: date)
        return try await list(
            EntityCatalog[.meal], page: 1, pageSize: 20, sort: "date",
            filters: EntityFilterState(["from": [day], "to": [day]])
        ).items
    }

    public func mealNutrition(mealID: String) async throws -> MealNutritionOut {
        let input = MealNutritionInput.value1(.init(mealId: mealID))
        return try await native_meal_getNutrition(body: input)
    }

    public func mealNutrition(on day: String) async throws -> MealNutritionOut {
        let input = MealNutritionInput.value2(.init(date: day))
        return try await native_meal_getNutrition(body: input)
    }

    /// The server-composed blocks (stats, chart, table, schedule, note) behind a detail slot.
    public func entityReport(
        slot: ReportSlot, id: String, cursor: String? = nil, setting: ReportSetting? = nil
    ) async throws -> EntityReportOut {
        try await entityReport(
            slot: slot, scope: .record(.init(id: id)), cursor: cursor, setting: setting)
    }

    /// The scope is validated by the chosen report, including its accepted filters.
    public func entityReport(
        slot: ReportSlot, scope: EntityReportInputScope, cursor: String? = nil,
        setting: ReportSetting? = nil
    ) async throws -> EntityReportOut {
        try await native_entityReport_get(
            body: .init(slot: slot, scope: scope, cursor: cursor, setting: setting))
    }

    /// Several slots of one record in one read; the server loads the record once for all of them.
    public func entityReports(slots: [ReportSlot], id: String, setting: ReportSetting? = nil)
        async throws -> [(ReportSlot, EntityReportOut)]
    {
        try await entityReportsWithFailures(slots: slots, id: id, setting: setting).reports
    }

    /// Several slots of one record in one read, preserving optional per-slot failures returned
    /// alongside succeeded reports (`entityReport.getMany`). Servers that omit `failures` decode
    /// cleanly with an empty failure list.
    public func entityReportsWithFailures(
        slots: [ReportSlot], id: String, setting: ReportSetting? = nil
    ) async throws -> ReportBatchOutput {
        let out = try await native_entityReport_getMany(
            body: .init(slots: slots, id: id, setting: setting))
        return ReportBatchOutput(
            reports: out.reports.map { ($0.slot, $0.report) },
            failures: (out.failures ?? []).map {
                ReportSlotFailure(
                    slot: $0.slot, message: $0.message, sentryEventId: $0.sentryEventId)
            }
        )
    }

    public func lookupUPC(_ upc: String) async throws -> UpcLookupOutputValue? {
        return try await native_upc_lookup(body: .init(upc: upc))
    }

    // MARK: - Internals

    // MARK: - USDA catalog reads

    /// USDA foods are the external catalog, not a kernel entity, so they read through the
    /// typed USDA RPCs; every other entity lists through the entity kernel.
    private func usdaFoodPage(
        _ descriptor: EntityDescriptor,
        page: Int,
        pageSize: Int,
        sort: String?,
        filters: EntityFilterState
    ) async throws -> ListPage<EntityRow> {
        var typedFilters = UsdaListInputFilters(foodsOnly: true)
        for (name, value) in filters.values.sorted(by: { $0.key < $1.key }) {
            switch name {
            case "nameFilter": typedFilters.nameFilter = try value.string(name)
            case "dataTypeFilter": typedFilters.dataTypeFilter = .value2(try value.enumCases(name))
            case "dataTypes": typedFilters.dataTypes = try value.enumCases(name)
            case "foodsOnly": typedFilters.foodsOnly = try value.bool(name)
            case "linkedProductsOnly": typedFilters.linkedProductsOnly = try value.bool(name)
            default: throw EntityFilterError.unknownParameter(.usdaFood, name)
            }
        }

        var input = UsdaListInput(filters: typedFilters)
        input.pagination = .init(pageIndex: max(0, page - 1), pageSize: max(1, pageSize))
        input.sort = usdaFoodSort(sort)
        let result = try await native_usdaFood_list(body: input)
        guard let meta = result["meta"], let items = result["items"]?.arrayValue else {
            throw URLError(.cannotParseResponse)
        }
        return try ListPage(
            items: try items.compactMap {
                descriptor.row(from: try usdaFoodJSON($0))
            },
            wireMeta: meta
        )
    }

    private func usdaFoodSort(_ sort: String?) -> [UsdaListInputSortItem]? {
        guard let sort, !sort.isEmpty else { return nil }
        return sort.split(separator: ",").map { token in
            let descending = token.hasPrefix("-")
            let field = String(descending ? token.dropFirst() : token[...])
            return UsdaListInputSortItem(
                orderBy: UsdaListInputSortItemOrderBy(rawValue: field),
                direction: descending ? .desc : .asc)
        }
    }

    private func usdaFoodJSON(_ value: JSONValue) throws -> JSONValue {
        guard case .object(var object) = value,
            let fdcNumber = object["fdc_id"]?.doubleValue,
            let fdcId = Int(exactly: fdcNumber),
            let description = object["foodInfo"]?["description"]?.stringValue
        else {
            throw URLError(.cannotParseResponse)
        }
        object["id"] = .string(String(fdcId))
        object["description"] = .string(description)
        return .object(object)
    }

}

/// One location as the bin pickers list it.
public struct LocationChoice: Identifiable, Sendable, Hashable {
    public let id: LocationCode
    public let name: String
    public let parentName: String?
    /// Canonical cover from the location list: the bin's own photo, then its
    /// identity product, then a product stocked inside it.
    public let imageURL: URL?

    public init(
        id: LocationCode, name: String, parentName: String?, imageURL: URL? = nil
    ) {
        self.id = id
        self.name = name
        self.parentName = parentName
        self.imageURL = imageURL
    }
}

/// Wire output of `observability.markActivitySeen`.
public struct ActivitySeenOut: Decodable, Hashable, Sendable {
    public let activitySeenAt: Date

    public init(activitySeenAt: Date) {
        self.activitySeenAt = activitySeenAt
    }
}

private struct EmptyOperationBody: Encodable, Sendable {}

extension CubbyClient {
    public func productOwnerPlan(_ input: ProductOwnerPlanInput) async throws -> ProductOwnerPlanOut {
        try await native_inventory_productOwnerPlan(body: input)
    }

    public func setProductOwner(_ input: SetProductOwnerInput) async throws -> SetProductOwnerOut {
        try await native_inventory_setProductOwner(body: input)
    }

    public func undoProductOwner(_ input: ProductOwnerUndo) async throws -> UndoProductOwnerOut {
        try await native_inventory_undoProductOwner(body: input)
    }
}

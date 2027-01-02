import CubbyAPI
import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import Foundation
import Observation
import Synchronization

/// One read's last answer and its latest error. A failed refresh keeps the answer.
struct RecordPageRead<Value> {
    private(set) var value: Value?
    private(set) var error: String?

    /// Nil is a cancelled read, which changes nothing.
    mutating func settle(_ result: Result<Value, any Error>?) {
        switch result {
        case .success(let next):
            value = next
            error = nil
        case .failure(let failure): error = failure.userMessage
        case nil: break
        }
    }

    func load(_ settled: (Value) -> DetailPagePlanner.ReadLoad) -> DetailPagePlanner.ReadLoad {
        .resolved(value.map(settled), failed: error != nil)
    }
}

/// Owns every read a planner-driven record page's sections and figures declare, says how far each
/// has got in the terms `DetailPagePlanner.plan` consumes, and retries the ones that failed.
///
/// Three reads belong to someone else: relation tables (`RelationSectionModel`), the Connected
/// preview, and a Run's polled reports, which its screen shares with its header and commands.
@MainActor
@Observable
final class RecordPageLoadStore {
    typealias ReadLoad = DetailPagePlanner.ReadLoad

    let descriptor: EntityDescriptor
    let recordID: String

    private(set) var charts: [String: RecordPageRead<[PeriodPoint]>] = [:]
    private(set) var recordViews: [String: RecordPageRead<ConnectedRecordsOutput>] = [:]
    /// Counts of relations the page names without drawing their table.
    private(set) var relationCounts: [String: RecordPageRead<Int>] = [:]
    /// A Run's child runs and image jobs, drawn by its own sections and paged like any list.
    private(set) var runRelations: [String: GenericEntityListModel] = [:]
    /// What a section that reads for itself last reported (`relation:products` from the catalog).
    private(set) var customLoads: [String: ReadLoad] = [:]
    private(set) var timeline = RecordPageRead<EntityTimelineOut>()
    private(set) var timelineQuery = EntityTimelineQuery()
    private(set) var isLoadingTimeline = false
    private var timelineGeneration = 0
    private(set) var activity = RecordPageRead<[DetailActivityEvent]>()
    private(set) var activityCursor: String?
    private(set) var olderActivityError: String?
    private(set) var loadingOlderActivity = false
    let runPhotoRecovery = RunPhotoRecovery()
    /// The page's eager report batch (`first`). Nil on a Run, whose screen polls its own.
    private(set) var reportBatch: ReportBatchModel?
    /// The page's closed-evidence report batch (`aside`), loaded once beside the rest without
    /// polling while closed and without blocking figures or content. Nil on a Run.
    private(set) var closedEvidenceBatch: ReportBatchModel?
    /// The store the page's report slots share with its figures. Nil on a Run.
    let reportBatches: ReportBatchStore?
    private let slotPlan: ReportSlotPlan
    /// Tracks one in-flight shared initial secondary load so cancelling one caller never kills the
    /// work while another caller is still awaiting it, and cancelling an older load never races
    /// with or cancels a newer load.
    nonisolated private final class SharedInitialLoad: Sendable {
        let id: UUID
        let key: [String]
        let task: Task<Void, Never>
        private let state = Mutex<(waiters: Set<UUID>, cancelled: Bool)>(([], false))

        init(id: UUID, key: [String], task: Task<Void, Never>) {
            self.id = id
            self.key = key
            self.task = task
        }

        /// Registers one caller and returns its waiter token, or `nil` if already cancelled.
        func join() -> UUID? {
            state.withLock { s in
                guard !s.cancelled else { return nil }
                let token = UUID()
                s.waiters.insert(token)
                return token
            }
        }

        /// Unregisters `token` (idempotent). When cancelled and no waiters remain, cancels `task`
        /// synchronously without hopping to `@MainActor`.
        func leave(_ token: UUID, cancelled: Bool) {
            let shouldCancel = state.withLock { s -> Bool in
                guard s.waiters.remove(token) != nil else { return false }
                if cancelled, s.waiters.isEmpty {
                    s.cancelled = true
                    return true
                }
                return false
            }
            if shouldCancel {
                task.cancel()
            }
        }

        func cancelAll() {
            state.withLock { s in
                s.cancelled = true
                s.waiters.removeAll()
            }
            task.cancel()
        }

        var isCancelled: Bool {
            state.withLock { $0.cancelled }
        }
    }

    @ObservationIgnored private var completedInitialLoadKey: [String]?
    @ObservationIgnored private var inFlightInitialLoad: SharedInitialLoad?
    @ObservationIgnored private var loadEpoch = 0

    private static let bookkeepingFields: Set<String> = ["createdAt", "updatedAt"]
    /// Custom sections that read their first output themselves and report it back.
    private static let selfReporting: Set<String> = [
        "productCategory.catalog",
        "product.product-group",
    ]
    private static let runRelationTargets: [String: (entity: EntityKey, filter: String)] = [
        "children": (.run, "parentRunId"), "image-jobs": (.imageJob, "runId"),
    ]

    /// Updates the member's report setting (such as a recipe's scale or line decisions) and
    /// rereads the page's shared report batch so figures and report sections follow it.
    func setReportSetting(_ setting: ReportSetting?) async {
        guard let reportBatch else { return }
        await reportBatch.setSetting(setting)
    }

    init(descriptor: EntityDescriptor, recordID: String) {
        self.descriptor = descriptor
        self.recordID = recordID
        let plan = RunReportBatch.slotPlan(for: descriptor)
        self.slotPlan = plan
        reportBatches = descriptor.key == .run || plan.isEmpty ? nil : ReportBatchStore(plan: plan)
    }

    static func reportsItself(_ section: RecordPageSection) -> Bool {
        if case .custom(let id, _, _) = section.body { return selfReporting.contains(id) }
        return false
    }

    // MARK: What the page declares

    private var sections: [RecordPageSection] { descriptor.presentation.page.sections }

    /// Everything a section shows or declares in `reads` is loaded, drawn or not.
    private var declared: Set<String> {
        Set(sections.flatMap { DetailPagePlanner.sectionShows($0) + $0.reads })
    }

    /// One preview answers for all of Connected, its direct relations included.
    private var viaPreview: Set<String> {
        Set(
            sections.first { if case .connected = $0.body { true } else { false } }
                .map(DetailPagePlanner.sectionShows) ?? [])
    }

    private func keys(_ prefix: String) -> [String] {
        declared.subtracting(viaPreview).compactMap {
            $0.hasPrefix(prefix) ? String($0.dropFirst(prefix.count)) : nil
        }
    }

    static func selfReportedRelation(for section: RecordPageSection) -> String? {
        guard reportsItself(section),
            let output = section.draws.first,
            output.hasPrefix("relation:")
        else { return nil }
        return String(output.dropFirst("relation:".count))
    }

    /// Relations with neither a table, a Run list nor a section that reports them: the page counts
    /// these itself.
    var countedRelations: [String] {
        var owned = Set<String>()
        for section in sections {
            if case .relation(let spec) = section.body { owned.insert(spec.relation) }
            if let relation = Self.selfReportedRelation(for: section) {
                owned.insert(relation)
            }
        }
        if descriptor.key == .run { owned.formUnion(Self.runRelationTargets.keys) }
        return keys("relation:").filter { !owned.contains($0) }
    }

    private func declaresBody(_ matches: (RecordPageSection.Body) -> Bool) -> Bool {
        sections.contains { matches($0.body) }
    }

    /// Updates a custom section's self-reported load state (e.g. `relation:products` from
    /// `CategoryCatalogView`).
    func setCustomLoad(_ output: String, _ load: ReadLoad) {
        if customLoads[output] != load { customLoads[output] = load }
    }

    // MARK: Reading

    /// Run relations owned exclusively by a `loadOnOpen` section (e.g. `image-jobs` in Telemetry),
    /// which stay unloaded until that section opens.
    private var deferredRunRelations: Set<String> {
        var eager = Set<String>()
        var deferred = Set<String>()
        for section in sections {
            let outputs = DetailPagePlanner.sectionShows(section) + section.draws + section.reads
            for output in outputs where output.hasPrefix("relation:") {
                let relation = String(output.dropFirst("relation:".count))
                guard Self.runRelationTargets[relation] != nil else { continue }
                if section.loadOnOpen != nil {
                    deferred.insert(relation)
                } else {
                    eager.insert(relation)
                }
            }
        }
        return deferred.subtracting(eager)
    }

    /// Creates the models that need a client. Safe to call again.
    func attach(
        client: CubbyClient,
        currentMutationRevision: (@MainActor () -> Int)? = nil
    ) {
        if let reportBatches {
            if let currentMutationRevision {
                reportBatches.currentMutationRevision = currentMutationRevision
            }
            if !slotPlan.eager.isEmpty, reportBatch == nil {
                reportBatch = reportBatches.batch(service: client, id: recordID, shownStatus: nil)
            }
            if !slotPlan.closedEvidence.isEmpty, closedEvidenceBatch == nil {
                closedEvidenceBatch = reportBatches.closedEvidenceBatch(service: client, id: recordID)
            }
        }
        guard descriptor.key == .run, runRelations.isEmpty else { return }
        for relation in keys("relation:") {
            guard let target = Self.runRelationTargets[relation] else { continue }
            let list = EntityCatalog[target.entity]
            let filters = EntityFilterState([target.filter: [recordID]])
            runRelations[relation] = GenericEntityListModel(
                descriptor: list, client: client,
                source: EntityListPageSource(id: "\(recordID):\(relation)") { page in
                    try await client.list(
                        list, page: page, pageSize: 25, filters: filters, includeTotals: page == 1)
                })
        }
    }

    /// Loads a deferred Run relation (such as Telemetry's `image-jobs`) when its `loadOnOpen`
    /// section opens.
    func loadRunRelationIfNeeded(_ relation: String, client: CubbyClient) async {
        attach(client: client)
        guard let list = runRelations[relation], list.phase == .idle else { return }
        await list.loadInitial()
    }

    /// Preloads all row-independent page reads concurrently with `entity.detail`:
    /// secondary sections/counts/charts/timeline/activity, the eager report batch, and the
    /// closed-evidence report batch. Deferred (`loadOnOpen`) sections stay untouched.
    func preload(
        client: CubbyClient,
        relationSections: [RelationSectionModel],
        currentMutationRevision: (@MainActor () -> Int)? = nil
    ) async {
        attach(client: client, currentMutationRevision: currentMutationRevision)
        await withDiscardingTaskGroup { group in
            group.addTask {
                await self.loadSecondary(
                    client: client,
                    relationSections: relationSections,
                    replacing: true)
            }
            if let reportBatch {
                group.addTask {
                    await reportBatch.loadOnce()
                }
            }
            if let closedEvidenceBatch {
                group.addTask {
                    await closedEvidenceBatch.loadOnce()
                }
            }
        }
    }

    private func secondaryLoadKey(relationSections: [RelationSectionModel]) -> [String] {
        [recordID] + relationSections.map { "\($0.recordID):\($0.id)" }
    }

    /// Loads everything the page declares. `replacing` is the first load (or returning to the
    /// screen), when the page's report read is started by whoever holds `reportBatch` and already
    /// loaded activity pages are preserved; a refresh reads everything again.
    func loadSecondary(
        client: CubbyClient,
        relationSections: [RelationSectionModel],
        replacing: Bool,
        reportMutationRevision: Int? = nil
    ) async {
        attach(client: client)
        if replacing {
            guard !Task.isCancelled else { return }
            let key = secondaryLoadKey(relationSections: relationSections)
            if completedInitialLoadKey == key {
                return
            }
            while !Task.isCancelled {
                if completedInitialLoadKey == key {
                    return
                }
                let shared: SharedInitialLoad
                let token: UUID
                let epoch: Int
                if let active = inFlightInitialLoad, active.key == key, let joined = active.join() {
                    shared = active
                    token = joined
                    epoch = loadEpoch
                } else {
                    if let previous = inFlightInitialLoad {
                        previous.cancelAll()
                        inFlightInitialLoad = nil
                        if previous.key != key {
                            loadEpoch += 1
                        }
                    }
                    let currentEpoch = loadEpoch
                    let loadID = UUID()
                    let task = Task { [weak self] in
                        guard let self else { return }
                        await self.runSecondaryLoad(
                            client: client,
                            relationSections: relationSections,
                            replacing: true,
                            reportMutationRevision: reportMutationRevision
                        )
                        guard self.inFlightInitialLoad?.id == loadID else { return }
                        let wasCancelled = self.inFlightInitialLoad?.isCancelled ?? true
                        self.inFlightInitialLoad = nil
                        if !wasCancelled,
                            self.secondaryInitialLoadSucceeded(relationSections: relationSections)
                        {
                            self.completedInitialLoadKey = key
                        }
                    }
                    shared = SharedInitialLoad(id: loadID, key: key, task: task)
                    inFlightInitialLoad = shared
                    guard let joined = shared.join() else { continue }
                    token = joined
                    epoch = currentEpoch
                }

                await withTaskCancellationHandler {
                    await shared.task.waitUnlessCancelled()
                } onCancel: {
                    shared.leave(token, cancelled: true)
                }
                shared.leave(token, cancelled: Task.isCancelled)

                if Task.isCancelled { return }
                if completedInitialLoadKey == key { return }
                // Retry if the shared load was cancelled externally under the same epoch; a
                // non-cancelled network failure returns so callers see the error and a later
                // appearance or retry can re-enter cleanly.
                if shared.isCancelled, epoch == loadEpoch {
                    continue
                }
                return
            }
            return
        }
        inFlightInitialLoad?.cancelAll()
        inFlightInitialLoad = nil
        loadEpoch += 1
        await runSecondaryLoad(
            client: client,
            relationSections: relationSections,
            replacing: false,
            reportMutationRevision: reportMutationRevision
        )
    }

    private func secondaryInitialLoadSucceeded(relationSections: [RelationSectionModel]) -> Bool {
        guard !Task.isCancelled else { return false }
        for section in relationSections {
            guard section.list.phase == .loaded, section.list.refreshError == nil,
                section.connectionError == nil
            else { return false }
        }
        let deferred = deferredRunRelations
        for (relation, list) in runRelations where !deferred.contains(relation) {
            guard list.phase == .loaded, list.refreshError == nil else { return false }
        }
        for relation in countedRelations {
            guard let read = relationCounts[relation], read.value != nil, read.error == nil else {
                return false
            }
        }
        for viewKey in keys("chart:") {
            guard let read = charts[viewKey], read.value != nil, read.error == nil else {
                return false
            }
        }
        for viewKey in keys("records:") {
            guard let read = recordViews[viewKey], read.value != nil, read.error == nil else {
                return false
            }
        }
        if declaresBody({ if case .timeline = $0 { true } else { false } }),
            descriptor.key.nativeActions.contains(.timeline)
        {
            guard timeline.value != nil, timeline.error == nil else { return false }
        }
        if declaresBody({ if case .activity = $0 { true } else { false } }),
            !descriptor.presentation.activityRelations.isEmpty
        {
            guard activity.value != nil, activity.error == nil else { return false }
        }
        return true
    }

    private func runSecondaryLoad(
        client: CubbyClient,
        relationSections: [RelationSectionModel],
        replacing: Bool,
        reportMutationRevision: Int?
    ) async {
        if !replacing {
            // Hidden while empty, such a section has no view to read it again: draw it so it can.
            customLoads = customLoads.filter { $0.value.state == .ready && $0.value.count != 0 }
        }
        await withDiscardingTaskGroup { group in
            for section in relationSections {
                group.addTask {
                    if replacing {
                        await section.loadInitial()
                    } else {
                        await section.refresh()
                    }
                }
            }
            let deferred = deferredRunRelations
            for (relation, list) in runRelations {
                // Deferred Run relations (`loadOnOpen`) only load once opened; on explicit refresh
                // we refresh them only if they were already opened.
                if deferred.contains(relation), replacing || list.phase == .idle { continue }
                group.addTask { await Self.read(list, again: !replacing) }
            }
            for relation in countedRelations {
                if replacing, let existing = relationCounts[relation], existing.value != nil,
                    existing.error == nil
                {
                    continue
                }
                group.addTask { await self.loadRelationCount(relation, client: client) }
            }
            for viewKey in keys("chart:") {
                if replacing, let existing = charts[viewKey], existing.value != nil,
                    existing.error == nil
                {
                    continue
                }
                group.addTask { await self.loadChart(viewKey: viewKey, client: client) }
            }
            for viewKey in keys("records:") {
                if replacing, let existing = recordViews[viewKey], existing.value != nil,
                    existing.error == nil
                {
                    continue
                }
                group.addTask { await self.loadRecordsView(viewKey: viewKey, client: client) }
            }
            if declaresBody({ if case .timeline = $0 { true } else { false } }),
                !replacing || timeline.value == nil || timeline.error != nil
            {
                group.addTask { await self.loadTimeline(client: client) }
            }
            if declaresBody({ if case .activity = $0 { true } else { false } }),
                !replacing || activity.value == nil || activity.error != nil
            {
                group.addTask { await self.loadActivity(client: client) }
            }
            if !replacing, let reportBatch {
                group.addTask {
                    if let reportMutationRevision {
                        await reportBatch.refresh(forMutationRevision: reportMutationRevision)
                    } else {
                        await reportBatch.refresh()
                    }
                }
            }
            if !replacing, let reportBatches {
                group.addTask {
                    await reportBatches.refreshLoadedSecondary(
                        id: self.recordID, mutationRevision: reportMutationRevision)
                }
            }
        }
    }

    /// Distinct target entity keys of this page's relation sections and Run relations, excluding
    /// the host record's own key (which reloads the entire screen via `EntityDetailView`).
    func relationTargetKeys(in relationSections: [RelationSectionModel]) -> Set<EntityKey> {
        var keys = Set(relationSections.map(\.target.key))
        for relation in runRelations.keys {
            if let target = Self.runRelationTargets[relation]?.entity {
                keys.insert(target)
            }
        }
        keys.remove(descriptor.key)
        return keys
    }

    /// Refreshes only the relation sections (and Run relations) whose target entity type changed,
    /// keeping unrelated sections untouched when returning from editing a child record.
    func refreshRelations(
        for changedKeys: Set<EntityKey>,
        in relationSections: [RelationSectionModel]
    ) async {
        guard !changedKeys.isEmpty else { return }
        await withDiscardingTaskGroup { group in
            for section in relationSections where changedKeys.contains(section.target.key) {
                group.addTask {
                    await section.refresh()
                }
            }
            for (relation, list) in runRelations {
                guard let target = Self.runRelationTargets[relation]?.entity,
                    changedKeys.contains(target),
                    !deferredRunRelations.contains(relation) || list.phase != .idle
                else { continue }
                group.addTask { await list.refresh() }
            }
        }
    }

    private static func read(_ list: GenericEntityListModel, again: Bool) async {
        if again { await list.refresh() } else { await list.loadInitial() }
    }

    private func attempt<Value>(
        _ context: String, _ fetch: () async throws -> Value
    ) async -> Result<Value, any Error>? {
        do {
            let value = try await fetch()
            try Task.checkCancellation()
            return .success(value)
        } catch  where Task.isCancelled || error.isCancellation {
            return nil
        } catch {
            Diagnostics.report(error, context: "recordPage.\(context)")
            return .failure(error)
        }
    }

    private var source: EntityRef { EntityRef(entity: descriptor.key, id: recordID) }
    private var graphRoot: EntityGraphRootInput {
        EntityGraphRootInput(entityKind: descriptor.key, entityId: recordID)
    }

    func loadChart(viewKey: String, client: CubbyClient) async {
        let result = await attempt("chart") {
            try await client.monthlyExpenseSpend(.init(source: graphRoot, viewKey: viewKey))
                .map(SpendMonth.point)
        }
        charts[viewKey, default: .init()].settle(result)
    }

    func loadRecordsView(viewKey: String, client: CubbyClient) async {
        let result = await attempt("records") {
            try await client.connectedRecords(source: source, viewKey: viewKey, limit: 3)
        }
        recordViews[viewKey, default: .init()].settle(result)
    }

    /// The server counts the whole relation whatever the page size, so one row is enough.
    func loadRelationCount(_ relation: String, client: CubbyClient) async {
        let result = await attempt("relationCount") {
            try await client.connectedRecords(
                source: source, viewKey: "relation:\(relation)", limit: 1
            ).totalCount
        }
        relationCounts[relation, default: .init()].settle(result)
    }

    func loadTimeline(client: CubbyClient) async {
        guard descriptor.key.nativeActions.contains(.timeline) else { return }
        timelineGeneration += 1
        let generation = timelineGeneration
        isLoadingTimeline = true
        let query = timelineQuery
        let result = await attempt("timeline") {
            try await client.timeline(
                descriptor,
                filters: EntityFilterState(["ids": [recordID]]),
                query: query)
        }
        guard generation == timelineGeneration else { return }
        timeline.settle(result)
        isLoadingTimeline = false
    }

    func updateTimelineQuery(_ next: EntityTimelineQuery, client: CubbyClient) async {
        timelineQuery = next
        await loadTimeline(client: client)
    }

    func loadActivity(client: CubbyClient) async {
        guard !descriptor.presentation.activityRelations.isEmpty else { return }
        let result = await attempt("activity") {
            try await client.detailActivity(.init(source: graphRoot, limit: 30))
        }
        if case .success(let page) = result {
            activityCursor = page.nextCursor
            olderActivityError = nil
        }
        activity.settle(result?.map(\.items))
    }

    func loadOlderActivity(client: CubbyClient) async {
        guard let cursor = activityCursor, !loadingOlderActivity else { return }
        loadingOlderActivity = true
        defer { loadingOlderActivity = false }
        do {
            let output = try await client.detailActivity(
                .init(source: graphRoot, limit: 30, cursor: cursor))
            // A refresh that landed meanwhile replaced the pages this one follows.
            guard cursor == activityCursor else { return }
            activity.settle(.success((activity.value ?? []) + output.items))
            activityCursor = output.nextCursor
            olderActivityError = nil
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            guard cursor == activityCursor else { return }
            olderActivityError = error.userMessage
        }
    }

    /// Resolves the `ReportBatchModel` that owns `slot` across eager (`first`), closed-evidence
    /// (`aside`), and already-opened `loadOnOpen` batches without instantiating unopened ones.
    func resolveReportBatch(
        for slot: ReportSlot,
        reportBatch: ReportBatchModel?,
        reportBatches: ReportBatchStore? = nil
    ) -> ReportBatchModel? {
        if let store = reportBatches ?? self.reportBatches {
            if let existing = store.existingBatch(for: slot, id: recordID) { return existing }
            if store.plan.isOnOpening(slot) { return nil }
            if store.plan.closedEvidence.contains(slot),
                let aside = closedEvidenceBatch, aside.id == recordID, aside.contains(slot)
            {
                return aside
            }
        }
        let supplied = reportBatch.flatMap { batch in
            batch.id == recordID && batch.contains(slot) ? batch : nil
        }
        if slotPlan.isOnOpening(slot) { return supplied }
        if let supplied { return supplied }
        if let own = self.reportBatch, own.id == recordID, own.contains(slot) { return own }
        if let aside = closedEvidenceBatch, aside.id == recordID, aside.contains(slot) { return aside }
        return nil
    }

    // MARK: What the planner hears

    /// Resolves `output` to a `DetailPagePlanner.ReadLoad` matching web's `usePageLoads`.
    func loadOf(
        _ output: String,
        row: EntityRow,
        relationSections: [RelationSectionModel],
        connectedRecords: ConnectedRecordsPreviewModel?,
        quality: DetailQualityModel?,
        reportBatch: ReportBatchModel?,
        reportBatches: ReportBatchStore? = nil,
        opening: DetailPagePlanner.Opening? = nil
    ) -> ReadLoad? {
        let base = rawLoad(
            output,
            row: row,
            relationSections: relationSections,
            connectedRecords: connectedRecords,
            reportBatch: reportBatch,
            reportBatches: reportBatches,
            opening: opening)
        guard let base, hasOpenQualityGap(for: output, quality: quality) else { return base }
        switch base {
        case .empty, .emptyWithFigure:
            return .ready()
        case .ready(let count, _, let hasMore, false):
            return .ready(count: count, kept: true, hasMore: hasMore)
        default:
            return base
        }
    }

    /// The list a page draws for `relation`, whoever owns it.
    private func list(
        for relation: String, in relationSections: [RelationSectionModel]
    ) -> GenericEntityListModel? {
        relationSections.first { $0.spec.relation == relation }?.list ?? runRelations[relation]
    }

    /// Retries every failed read named in `outputs`.
    func retry(
        outputs: [String],
        client: CubbyClient,
        relationSections: [RelationSectionModel],
        connectedRecords: ConnectedRecordsPreviewModel?,
        reportBatch: ReportBatchModel?,
        reportBatches: ReportBatchStore? = nil
    ) async {
        let viaPreview = viaPreview
        if outputs.contains(where: viaPreview.contains) { await connectedRecords?.refresh() }
        let reportSlots = outputs.compactMap { output -> ReportSlot? in
            guard output.hasPrefix("report:") else { return nil }
            let raw = String(output.dropFirst("report:".count))
            return raw.isEmpty ? nil : ReportSlot(rawValue: raw)
        }
        if !reportSlots.isEmpty {
            var byBatch: [(batch: ReportBatchModel, slots: [ReportSlot])] = []
            for slot in reportSlots {
                guard
                    let owning = resolveReportBatch(
                        for: slot, reportBatch: reportBatch, reportBatches: reportBatches)
                else { continue }
                if let index = byBatch.firstIndex(where: { $0.batch === owning }) {
                    byBatch[index].slots.append(slot)
                } else {
                    byBatch.append((owning, [slot]))
                }
            }
            for group in byBatch {
                await group.batch.refresh(slots: group.slots)
            }
        }
        for output in outputs where !viaPreview.contains(output) {
            let key = output.firstIndex(of: ":").map { String(output[output.index(after: $0)...]) } ?? ""
            if output.hasPrefix("relation:") {
                if let section = relationSections.first(where: { $0.spec.relation == key }) {
                    await section.refresh()
                } else if let list = runRelations[key] {
                    await list.refresh()
                } else if relationCounts[key] != nil {
                    await loadRelationCount(key, client: client)
                }
            } else if output.hasPrefix("chart:") {
                await loadChart(viewKey: key, client: client)
            } else if output.hasPrefix("records:") {
                await loadRecordsView(viewKey: key, client: client)
            } else if output == "timeline" {
                await loadTimeline(client: client)
            } else if output == "activity" {
                await loadActivity(client: client)
            }
        }
    }

    /// The first user-facing error message among `outputs`, or nil when none failed. A list's
    /// failed next page is not one: the list draws that beside its Load more.
    func failureMessage(
        for outputs: [String],
        relationSections: [RelationSectionModel],
        connectedRecords: ConnectedRecordsPreviewModel?,
        reportBatch: ReportBatchModel?,
        reportBatches: ReportBatchStore? = nil
    ) -> String? {
        let viaPreview = viaPreview
        for output in outputs {
            let key = output.firstIndex(of: ":").map { String(output[output.index(after: $0)...]) } ?? ""
            let error: String? =
                if viaPreview.contains(output) {
                    connectedRecords?.error
                } else if output.hasPrefix("relation:") {
                    list(for: key, in: relationSections).map(Self.failure) ?? relationCounts[key]?.error
                } else if output.hasPrefix("chart:") {
                    charts[key]?.error
                } else if output.hasPrefix("records:") {
                    recordViews[key]?.error
                } else if output.hasPrefix("report:") {
                    key.isEmpty
                        ? nil
                        : resolveReportBatch(
                            for: ReportSlot(rawValue: key), reportBatch: reportBatch,
                            reportBatches: reportBatches
                        )?.failureMessage(for: ReportSlot(rawValue: key))
                } else if output == "timeline" {
                    timeline.error
                } else if output == "activity" {
                    activity.error
                } else {
                    nil
                }
            if let error { return error }
        }
        return nil
    }

    private static func failure(of list: GenericEntityListModel) -> String? {
        switch list.phase {
        case .failed(let message), .unavailable(let message): message
        default: list.refreshError
        }
    }

    /// Overview row limit declared on a `.report` section owning `output`.
    private func reportLimit(for output: String) -> Int? {
        sections.first {
            if case .report = $0.body { return $0.draws.contains(output) }
            return false
        }?.limit
    }

    private func relationLimit(for relation: String) -> Int? {
        sections.first {
            if case .relation(let spec) = $0.body { return spec.relation == relation }
            return false
        }?.limit
    }

    private func rawLoad(
        _ output: String,
        row: EntityRow,
        relationSections: [RelationSectionModel],
        connectedRecords: ConnectedRecordsPreviewModel?,
        reportBatch: ReportBatchModel?,
        reportBatches: ReportBatchStore?,
        opening: DetailPagePlanner.Opening?
    ) -> ReadLoad? {
        if let custom = customLoads[output] { return custom }
        if viaPreview.contains(output) {
            guard let connectedRecords else { return .empty }
            return .resolved(
                connectedRecords.preview.map { preview in
                    .ready(count: preview.views.reduce(0) { $0 + $1.totalCount })
                },
                failed: connectedRecords.error != nil)
        }
        if output.hasPrefix("field:") {
            let key = String(output.dropFirst("field:".count))
            if Self.bookkeepingFields.contains(key) { return .empty }
            if descriptor.key == .run && key == "chargedCost" {
                return RunFieldPresentation.hasAiCost(in: row.raw) ? .ready() : .empty
            }
            return fieldRecorded(key: key, row: row) ? .ready() : .empty
        }
        if output.hasPrefix("relation:") {
            let relation = String(output.dropFirst("relation:".count))
            if let section = relationSections.first(where: { $0.spec.relation == relation }) {
                return .of(section, overviewLimit: relationLimit(for: relation))
            }
            if let list = runRelations[relation] { return .of(list) }
            // A table whose model has not arrived, or a section that has not reported yet, waits.
            return relationCounts[relation]?.load { .ready(count: $0) } ?? .pending
        }
        if output.hasPrefix("records:") {
            return recordViews[String(output.dropFirst("records:".count))]?
                .load { .ready(count: $0.totalCount) } ?? .pending
        }
        if output.hasPrefix("chart:") {
            // As on web: months that all come to $0 are nothing to draw, unless suggested spend
            // cancelled out, which the chart still says.
            return charts[String(output.dropFirst("chart:".count))]?
                .load { points in
                    points.contains { ($0.value ?? 0) != 0 || $0.suggestedCents != nil }
                        ? .ready() : .empty
                } ?? .pending
        }
        if output.hasPrefix("report:") {
            let rawSlot = String(output.dropFirst("report:".count))
            guard !rawSlot.isEmpty else { return .empty }
            let slot = ReportSlot(rawValue: rawSlot)
            // A cursor-paged report reads and pages on its own `ReportSlotModel`; keep it mounted.
            if RunReportBatch.pagedSlots.contains(slot) { return .ready() }
            let isOnOpening = slotPlan.isOnOpening(slot)
            guard
                let owning = resolveReportBatch(
                    for: slot, reportBatch: reportBatch, reportBatches: reportBatches)
            else {
                return .pending
            }
            let slotFailed = owning.failure(for: slot) != nil
            let limit = reportLimit(for: output)
            let answer: ReadLoad? =
                if let presentation = owning.presentation(for: slot) {
                    if !presentation.isEmpty {
                        .ready(
                            count: presentation.listCount,
                            hasMore: presentation.blocks.contains { $0.isCutTo(limit) })
                    } else if isOnOpening {
                        // Opened on demand: keep the section open so it says it is empty.
                        .ready()
                    } else if presentation.digest != nil || presentation.glance?.figure != nil {
                        .emptyWithFigure
                    } else {
                        .empty
                    }
                } else if owning.isLoaded && !slotFailed {
                    isOnOpening ? .ready() : .empty
                } else {
                    nil
                }
            return .resolved(answer, failed: slotFailed)
        }
        if output == "photos" {
            return .ready(count: DetailHeroMedia.gallery(descriptor: descriptor, row: row).count)
        }
        if output == "documents" {
            return .ready(count: documentAttachments(in: row).count)
        }
        if output == "activity" {
            guard !descriptor.presentation.activityRelations.isEmpty else { return .empty }
            return .resolved(
                activity.value.map { events in
                    // Another page means nobody has counted them all.
                    activityCursor == nil ? .ready(count: events.count) : .ready(hasMore: true)
                },
                failed: activity.error != nil)
        }
        if output == "timeline" {
            guard descriptor.key.nativeActions.contains(.timeline) else { return .empty }
            return timeline.load {
                $0.groups.isEmpty && ($0.rows ?? []).isEmpty ? .empty : .ready()
            }
        }
        if output == "view:repair-evidence" {
            return row.raw["purpose"]?.stringValue == "purchase_repair" ? .ready() : .empty
        }
        if output == "view:agent-transcript" {
            guard opening != .live else { return .empty }
            let status = row.raw["status"]?.stringValue ?? ""
            guard !SharedConstants.activeRunStatuses.contains(status) else { return .empty }
            let purpose = row.raw["purpose"]?.stringValue ?? ""
            let takesTrace =
                SharedConstants.importReportRunPurposes.contains(purpose)
                || purpose == "purchase_repair"
                || purpose == "photo_inventory"
                || purpose == "agent_work"
            return takesTrace ? .ready() : .empty
        }
        if output == "view:run-detail" || output == "view:agent-stream" {
            return .ready()
        }
        if descriptor.key == .product {
            if output == "view:nutrition" {
                return Self.hasProductFoodDetails(row) ? .ready() : .empty
            }
            if output == "view:unit-mappings" {
                let hasMappings = !(row.raw.recordValue("unitMappings")?.arrayValue ?? []).isEmpty
                return (Self.hasProductFoodDetails(row) || hasMappings) ? .ready() : .empty
            }
        }
        // Any other declared `view:` output belongs to its custom section or web handoff; treat it
        // as ready so the section mounts (or draws its handoff) instead of staying pending forever.
        if output.hasPrefix("view:") {
            return .ready()
        }
        return nil
    }

    private static func hasProductFoodDetails(_ row: EntityRow) -> Bool {
        row.raw.recordValue("categoryFeature")?.stringValue == "food"
            || ["ingredient", "food", "labelNutrition"].contains {
                row.raw.recordValue($0)?.objectValue != nil
            }
    }

    private func fieldRecorded(key: String, row: EntityRow) -> Bool {
        guard let field = descriptor.field(key) else { return false }
        if descriptor.key == .product && key == "owners" { return true }
        if descriptor.key == .usdaFood {
            guard let value = row.raw[key], value != .null else { return false }
            return value.arrayValue?.isEmpty != true
        }
        if field.detailRenderer == .runPurchase {
            return RunFieldPresentation.purchaseRef(in: row.raw) != nil
        }
        if field.detailRenderer == .runStartedBy {
            return RunFieldPresentation.startedByPartyRef(in: row.raw) != nil
                || RunFieldPresentation.startedByText(in: row.raw) != nil
        }
        if field.detailRenderer == .runWallTime {
            return RunFieldPresentation.isActive(in: row.raw)
                || EntityFieldValue.text(in: row.raw, field: field, surface: "detail") != nil
        }
        if field.displayApplicabilityRefusal(in: row.raw) != nil { return true }
        if NativePresentationCoverage.detailHandoff(field) != nil { return true }
        if EntityFieldValue.reference(in: row.raw, field: field) != nil { return true }
        if field.itemsPath != nil, !field.detailItems(in: row.raw).isEmpty { return true }
        if let text = EntityFieldValue.text(in: row.raw, field: field, surface: "detail") {
            return text.trimmingCharacters(in: .whitespacesAndNewlines)
                .localizedCaseInsensitiveCompare("Not recorded") != .orderedSame
        }
        if let envelope = FieldEnvelope.of(row.raw, field: field),
            envelope.visibleEmptyLabel(field: field) != nil
        {
            return true
        }
        return false
    }

    private func hasOpenQualityGap(for output: String, quality: DetailQualityModel?) -> Bool {
        guard let failing = quality?.failing, !failing.isEmpty else { return false }
        let qualityMap = descriptor.presentation.page.quality
        for check in failing {
            guard let place = qualityMap[check.id] else { continue }
            if let field = place.field, output == "field:\(field)" { return true }
            if place.section == "photos" && output == "photos" { return true }
            if let section = descriptor.presentation.page.sections.first(where: { $0.id == place.section }),
                section.draws.contains(output)
            {
                return true
            }
        }
        return false
    }

    func documentAttachments(in row: EntityRow) -> [JSONValue] {
        (row.raw["attachments"]?.arrayValue ?? []).filter { item in
            let kind = item["kind"]?.stringValue?.lowercased()
            let mime = item["mimeType"]?.stringValue?.lowercased() ?? ""
            return kind == "document" || mime == "application/pdf"
        }
    }
}

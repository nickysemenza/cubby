import CubbyAPI
import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import Foundation
import Observation

/// Tracks how far every read behind a planner-driven record page has got, in the exact terms
/// `DetailPagePlanner.plan` consumes (`pending`, `error`, `empty`, `ready(count:)`), and holds
/// retry closures for failed reads.
@MainActor
@Observable
final class RecordPageLoadStore {
    let descriptor: EntityDescriptor
    let recordID: String

    private(set) var chartLoads: [String: ChartState] = [:]
    private(set) var recordViewLoads: [String: RecordsViewState] = [:]
    private(set) var runRelationLoads: [String: RunRelationState] = [:]
    private(set) var customLoads: [String: DetailPagePlanner.ReadLoad] = [:]
    private(set) var timeline: EntityTimelineOut?
    private(set) var timelineError: String?
    private(set) var timelineLoaded = false
    private(set) var activityEvents: [DetailActivityEvent] = []
    private(set) var activityCursor: String?
    private(set) var activityError: String?
    private(set) var activityLoaded = false
    private(set) var loadingOlderActivity = false

    struct ChartState {
        var points: [PeriodPoint]?
        var error: String?
        var load: DetailPagePlanner.ReadLoad {
            if let points { return points.isEmpty ? .empty : .ready(count: points.count) }
            if error != nil { return .error }
            return .pending
        }
    }

    struct RecordsViewState {
        var page: ConnectedRecordsOutput?
        var error: String?
        var load: DetailPagePlanner.ReadLoad {
            if let page { return page.totalCount == 0 ? .empty : .ready(count: page.totalCount) }
            if error != nil { return .error }
            return .pending
        }
    }

    struct RunRelationState {
        var rows: [EntityRow] = []
        var totalCount: Int = 0
        var loaded = false
        var error: String?
        var load: DetailPagePlanner.ReadLoad {
            if loaded { return totalCount == 0 ? .empty : .ready(count: totalCount) }
            if error != nil { return .error }
            return .pending
        }
    }

    private static let bookkeepingFields: Set<String> = ["createdAt", "updatedAt"]

    init(descriptor: EntityDescriptor, recordID: String) {
        self.descriptor = descriptor
        self.recordID = recordID
    }

    /// Updates a custom section's self-reported load state (e.g. `relation:products` from
    /// `CategoryCatalogView`).
    func setCustomLoad(_ output: String, _ load: DetailPagePlanner.ReadLoad) {
        if customLoads[output] != load {
            customLoads[output] = load
        }
    }

    /// Loads every chart, standalone connected-records figure, timeline, and activity declared on
    /// `descriptor.presentation.page`.
    func loadSecondary(
        client: CubbyClient,
        relationSections: [RelationSectionModel],
        replacing: Bool
    ) async {
        let page = descriptor.presentation.page
        let outputs = Set(page.sections.flatMap { DetailPagePlanner.sectionShows($0) + $0.reads })
        let chartViews = outputs.compactMap {
            $0.hasPrefix("chart:") ? String($0.dropFirst("chart:".count)) : nil
        }
        let connectedSectionDraws = Set(
            page.sections.first { if case .connected = $0.body { true } else { false } }?.draws ?? [])
        let recordViews = outputs.compactMap { output -> String? in
            guard output.hasPrefix("records:"), !connectedSectionDraws.contains(output) else {
                return nil
            }
            return String(output.dropFirst("records:".count))
        }
        let hasTimeline = page.sections.contains {
            if case .timeline = $0.body { true } else { false }
        }
        let hasActivity = page.sections.contains {
            if case .activity = $0.body { true } else { false }
        }

        await withDiscardingTaskGroup { group in
            for section in relationSections {
                group.addTask {
                    if replacing {
                        await section.list.loadInitial()
                    } else {
                        await section.list.refresh()
                    }
                    await section.loadConnectionEvidence()
                }
            }
            for viewKey in chartViews {
                group.addTask { await self.loadChart(viewKey: viewKey, client: client) }
            }
            for viewKey in recordViews {
                group.addTask { await self.loadRecordsView(viewKey: viewKey, client: client) }
            }
            if hasTimeline {
                group.addTask { await self.loadTimeline(client: client) }
            }
            if hasActivity {
                group.addTask { await self.loadActivity(client: client, replacing: replacing) }
            }
            if self.descriptor.key == .run {
                for rel in ["children", "image-jobs"]
                where outputs.contains("relation:\(rel)") {
                    group.addTask { await self.loadRunRelation(rel, client: client) }
                }
            }
        }
    }

    func loadRunRelation(_ relationKey: String, client: CubbyClient) async {
        let target: (EntityDescriptor, String)? =
            switch relationKey {
            case "children": (EntityCatalog[.run], "parentRunId")
            case "image-jobs": (EntityCatalog[.imageJob], "runId")
            default: nil
            }
        guard let (targetDescriptor, filterKey) = target else { return }
        do {
            let page = try await client.list(
                targetDescriptor,
                page: 1,
                pageSize: 25,
                filters: EntityFilterState([filterKey: [recordID]])
            )
            try Task.checkCancellation()
            runRelationLoads[relationKey] = RunRelationState(
                rows: page.items,
                totalCount: page.meta.totalCount ?? page.items.count,
                loaded: true,
                error: nil
            )
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            Diagnostics.report(error, context: "recordPage.runRelation.\(relationKey)")
            var existing = runRelationLoads[relationKey] ?? RunRelationState()
            existing.error = error.userMessage
            runRelationLoads[relationKey] = existing
        }
    }

    func loadChart(viewKey: String, client: CubbyClient) async {
        do {
            let items = try await client.monthlyExpenseSpend(
                .init(
                    source: EntityGraphRootInput(entityKind: descriptor.key, entityId: recordID),
                    viewKey: viewKey))
            try Task.checkCancellation()
            chartLoads[viewKey] = ChartState(points: items.map(SpendMonth.point), error: nil)
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            Diagnostics.report(error, context: "recordPage.chart")
            var existing = chartLoads[viewKey] ?? ChartState()
            existing.error = error.userMessage
            chartLoads[viewKey] = existing
        }
    }

    func loadRecordsView(viewKey: String, client: CubbyClient) async {
        do {
            let page = try await client.connectedRecords(
                source: EntityRef(entity: descriptor.key, id: recordID),
                viewKey: viewKey,
                limit: 3)
            try Task.checkCancellation()
            recordViewLoads[viewKey] = RecordsViewState(page: page, error: nil)
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            Diagnostics.report(error, context: "recordPage.records")
            var existing = recordViewLoads[viewKey] ?? RecordsViewState()
            existing.error = error.userMessage
            recordViewLoads[viewKey] = existing
        }
    }

    func loadTimeline(client: CubbyClient) async {
        guard descriptor.key.nativeActions.contains(.timeline) else {
            timelineLoaded = true
            return
        }
        timelineError = nil
        do {
            timeline = try await client.timeline(
                descriptor, filters: EntityFilterState(["ids": [recordID]]))
            timelineLoaded = true
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            timelineError = error.userMessage
            timelineLoaded = true
            Diagnostics.report(error, context: "recordPage.timeline")
        }
    }

    func loadActivity(client: CubbyClient, replacing: Bool) async {
        guard !descriptor.presentation.activityRelations.isEmpty else {
            activityLoaded = true
            return
        }
        if replacing {
            activityError = nil
            activityLoaded = false
        }
        do {
            let output = try await client.detailActivity(
                .init(
                    source: EntityGraphRootInput(entityKind: descriptor.key, entityId: recordID),
                    limit: 30))
            activityEvents = output.items
            activityCursor = output.nextCursor
            activityLoaded = true
            activityError = nil
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            activityError = error.userMessage
            activityLoaded = true
        }
    }

    func loadOlderActivity(client: CubbyClient) async {
        guard let cursor = activityCursor, !loadingOlderActivity else { return }
        loadingOlderActivity = true
        defer { loadingOlderActivity = false }
        do {
            let output = try await client.detailActivity(
                .init(
                    source: EntityGraphRootInput(entityKind: descriptor.key, entityId: recordID),
                    limit: 30, cursor: cursor))
            activityEvents.append(contentsOf: output.items)
            activityCursor = output.nextCursor
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            activityError = error.userMessage
        }
    }

    /// Resolves `output` to a `DetailPagePlanner.ReadLoad` matching web's `usePageLoads`.
    func loadOf(
        _ output: String,
        row: EntityRow,
        relationSections: [RelationSectionModel],
        connectedRecords: ConnectedRecordsPreviewModel?,
        quality: DetailQualityModel?,
        reportBatch: ReportBatchModel?,
        opening: DetailPagePlanner.Opening? = nil
    ) -> DetailPagePlanner.ReadLoad? {
        let base = rawLoad(
            output,
            row: row,
            relationSections: relationSections,
            connectedRecords: connectedRecords,
            reportBatch: reportBatch,
            opening: opening)
        let isEmpty: Bool =
            switch base {
            case .empty: true
            case .ready(let count) where count == 0: true
            default: false
            }
        if isEmpty, hasOpenQualityGap(for: output, quality: quality) {
            return .ready()
        }
        return base
    }

    /// Retries every failed read named in `outputs`.
    func retry(
        outputs: [String],
        client: CubbyClient,
        relationSections: [RelationSectionModel],
        connectedRecords: ConnectedRecordsPreviewModel?,
        reportBatch: ReportBatchModel?
    ) async {
        let connectedDraws = Set(
            descriptor.presentation.page.sections
                .first { if case .connected = $0.body { true } else { false } }?.draws ?? [])
        var retriedConnected = false
        var retriedBatch = false
        for output in outputs {
            if connectedDraws.contains(output) {
                if !retriedConnected {
                    retriedConnected = true
                    await connectedRecords?.refresh()
                }
            } else if output.hasPrefix("relation:") {
                let rel = String(output.dropFirst("relation:".count))
                if let model = relationSections.first(where: { $0.spec.relation == rel }) {
                    await model.list.loadInitial()
                    await model.loadConnectionEvidence()
                } else if descriptor.key == .run {
                    await loadRunRelation(rel, client: client)
                }
            } else if output.hasPrefix("chart:") {
                await loadChart(viewKey: String(output.dropFirst("chart:".count)), client: client)
            } else if output.hasPrefix("records:") {
                await loadRecordsView(
                    viewKey: String(output.dropFirst("records:".count)), client: client)
            } else if output.hasPrefix("report:") {
                if !retriedBatch {
                    retriedBatch = true
                    await reportBatch?.refresh()
                }
            } else if output == "timeline" {
                await loadTimeline(client: client)
            } else if output == "activity" {
                await loadActivity(client: client, replacing: false)
            }
        }
    }

    /// The first user-facing error message among `outputs`, or nil when none failed.
    func failureMessage(
        for outputs: [String],
        relationSections: [RelationSectionModel],
        connectedRecords: ConnectedRecordsPreviewModel?,
        reportBatch: ReportBatchModel?
    ) -> String? {
        let connectedDraws = Set(
            descriptor.presentation.page.sections
                .first { if case .connected = $0.body { true } else { false } }?.draws ?? [])
        for output in outputs {
            if connectedDraws.contains(output), let error = connectedRecords?.error {
                return error
            }
            if output.hasPrefix("relation:") {
                let rel = String(output.dropFirst("relation:".count))
                if let model = relationSections.first(where: { $0.spec.relation == rel }) {
                    switch model.list.phase {
                    case .failed(let message), .unavailable(let message): return message
                    default: break
                    }
                } else if let error = runRelationLoads[rel]?.error {
                    return error
                }
            } else if output.hasPrefix("chart:") {
                if let error = chartLoads[String(output.dropFirst("chart:".count))]?.error {
                    return error
                }
            } else if output.hasPrefix("records:") {
                if let error = recordViewLoads[String(output.dropFirst("records:".count))]?.error {
                    return error
                }
            } else if output.hasPrefix("report:"), let error = reportBatch?.loadError {
                return error
            } else if output == "timeline", let error = timelineError {
                return error
            } else if output == "activity", let error = activityError {
                return error
            }
        }
        return nil
    }

    struct FilteredConnectedView {
        let view: ConnectedRecordsPreviewOutputViewsItem
        let items: [ConnectedRecord]
        let totalCount: Int
    }

    /// Filters `preview.views` matching web's `filterConnectedPreviewViews`: keeps only
    /// connections not already owned by another section on the resolved page. Any 1-hop path
    /// through a relationship outside the page's `connected` remainder is excluded.
    static func filterConnectedPreviewViews(
        descriptor: EntityDescriptor,
        preview: ConnectedRecordsPreviewOutput
    ) -> [FilteredConnectedView] {
        let allowedRelations: [String]? =
            descriptor.presentation.page.sections.compactMap { section -> [String]? in
                if case .connected(let relations) = section.body { return relations }
                return nil
            }.first
        return filterConnectedPreviewViews(
            views: preview.views,
            allowedRelations: allowedRelations
        )
    }

    static func filterConnectedPreviewViews(
        views: [ConnectedRecordsPreviewOutputViewsItem],
        allowedRelations: [String]?
    ) -> [FilteredConnectedView] {
        let nonEmpty = views.filter { $0.totalCount > 0 }
        guard let allowedRelations else {
            return nonEmpty.map {
                FilteredConnectedView(view: $0, items: $0.items, totalCount: $0.totalCount)
            }
        }
        let allowed = Set(allowedRelations)
        func keepItem(_ item: ConnectedRecord) -> Bool {
            if item.paths.isEmpty { return true }
            let directKeys: [String] = item.paths.compactMap { path in
                let steps = path.dropFirst().filter { $0.via != nil }
                guard steps.count == 1 else { return nil }
                return steps[0].via?.relationshipKey
            }
            if directKeys.isEmpty { return true }
            return directKeys.contains { allowed.contains($0) }
        }
        return nonEmpty.compactMap { view in
            if view.items.isEmpty {
                return FilteredConnectedView(view: view, items: [], totalCount: view.totalCount)
            }
            let items = view.items.filter(keepItem)
            guard !items.isEmpty else { return nil }
            let excluded = view.items.count - items.count
            return FilteredConnectedView(
                view: view,
                items: items,
                totalCount: max(items.count, view.totalCount - excluded)
            )
        }
    }

    /// Direct purchases linked to a Run through `relation:purchases`, derived from the
    /// already-loaded connected records preview (no extra list request).
    static func directRunPurchases(
        from preview: ConnectedRecordsPreviewOutput?
    ) -> [RecordReference] {
        guard let preview else { return [] }
        var seen = Set<String>()
        var out: [RecordReference] = []
        for view in preview.views where view.targetEntity == .purchase {
            for item in view.items {
                let isDirectPurchase = item.paths.contains { path in
                    let steps = path.dropFirst().filter { $0.via != nil }
                    return steps.count == 1 && steps[0].via?.relationshipKey == "purchases"
                }
                guard isDirectPurchase, seen.insert(item.target.entityId).inserted else { continue }
                out.append(
                    RecordReference(
                        entity: .purchase,
                        id: item.target.entityId,
                        title: item.target.label,
                        imageURL: item.target.imageURL
                    ))
            }
        }
        return out
    }

    private func rawLoad(
        _ output: String,
        row: EntityRow,
        relationSections: [RelationSectionModel],
        connectedRecords: ConnectedRecordsPreviewModel?,
        reportBatch: ReportBatchModel?,
        opening: DetailPagePlanner.Opening?
    ) -> DetailPagePlanner.ReadLoad? {
        if let custom = customLoads[output] { return custom }
        let connectedDraws = Set(
            descriptor.presentation.page.sections
                .first { if case .connected = $0.body { true } else { false } }?.draws ?? [])
        if connectedDraws.contains(output) {
            if let preview = connectedRecords?.preview {
                let filtered = Self.filterConnectedPreviewViews(
                    descriptor: descriptor, preview: preview)
                let total = filtered.reduce(0) { $0 + $1.totalCount }
                return total == 0 ? .empty : .ready(count: total)
            }
            if connectedRecords?.error != nil { return .error }
            return connectedRecords == nil ? .empty : .pending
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
            let rel = String(output.dropFirst("relation:".count))
            if let model = relationSections.first(where: { $0.spec.relation == rel }) {
                switch model.list.phase {
                case .idle, .loading: return .pending
                case .failed, .unavailable: return .error
                case .loaded:
                    let count = model.list.meta?.totalCount ?? model.list.rows.count
                    return count == 0 ? .empty : .ready(count: count)
                }
            }
            if descriptor.key == .run, ["children", "image-jobs"].contains(rel) {
                return runRelationLoads[rel]?.load ?? .pending
            }
            if descriptor.key == .run && rel == "purchases" {
                let purchases = Self.directRunPurchases(from: connectedRecords?.preview)
                return purchases.isEmpty ? .empty : .ready(count: purchases.count)
            }
            // Custom sections that draw a relation without a RelationSectionModel (e.g.
            // productCategory.catalog drawing `relation:products`) report via `customLoads`.
            return .ready()
        }
        if output.hasPrefix("records:") {
            let key = String(output.dropFirst("records:".count))
            return recordViewLoads[key]?.load ?? .pending
        }
        if output.hasPrefix("chart:") {
            let key = String(output.dropFirst("chart:".count))
            return chartLoads[key]?.load ?? .pending
        }
        if output.hasPrefix("report:") {
            let rawSlot = String(output.dropFirst("report:".count))
            guard !rawSlot.isEmpty else { return .empty }
            let slot = ReportSlot(rawValue: rawSlot)
            if slot == .runImportTimeline, opening == .live {
                // Folded Agent trace hides on live runs so the trace is never mounted twice.
                return .empty
            }
            if RunReportBatch.pagedSlots.contains(slot) {
                // Cursor-paged slots load on their own `ReportSlotModel`; keep them mounted.
                return .ready()
            }
            if let reportBatch {
                if let presentation = reportBatch.presentation(for: slot) {
                    return presentation.blocks.isEmpty ? .empty : .ready()
                }
                if reportBatch.loadError != nil { return .error }
                return reportBatch.isLoaded ? .empty : .pending
            }
            return .ready()
        }
        if output == "photos" {
            let count = DetailHeroMedia.gallery(descriptor: descriptor, row: row).count
            return count == 0 ? .empty : .ready(count: count)
        }
        if output == "documents" {
            let count = documentAttachments(in: row).count
            return count == 0 ? .empty : .ready(count: count)
        }
        if output == "activity" {
            guard !descriptor.presentation.activityRelations.isEmpty else { return .empty }
            if activityError != nil { return .error }
            if !activityLoaded { return .pending }
            return activityEvents.isEmpty && activityCursor == nil
                ? .empty : .ready(count: activityEvents.count)
        }
        if output == "timeline" {
            if timelineError != nil { return .error }
            if !timelineLoaded { return .pending }
            let empty = (timeline?.groups.isEmpty ?? true) && (timeline?.rows?.isEmpty ?? true)
            return empty ? .empty : .ready()
        }
        if output == "view:repair-evidence" {
            return row.raw["purpose"]?.stringValue == "purchase_repair" ? .ready() : .empty
        }
        if output == "view:agent-transcript" {
            guard opening != .live else { return .empty }
            let purpose = row.raw["purpose"]?.stringValue ?? ""
            let takesTrace =
                SharedConstants.importReportRunPurposes.contains(purpose)
                || purpose == "agent_work"
            return takesTrace ? .ready() : .empty
        }
        if output == "view:run-detail" || output == "view:agent-stream" {
            return .ready()
        }
        // Other `view:` outputs load inside their own custom component.
        return nil
    }

    private func fieldRecorded(key: String, row: EntityRow) -> Bool {
        guard let field = descriptor.field(key) else { return false }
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

import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

private struct ReportBatchStoreKey: EnvironmentKey {
    static let defaultValue: ReportBatchStore? = nil
}

extension EnvironmentValues {
    /// The detail screen's batched run reads; one request serves every run slot on the screen.
    package var reportBatchStore: ReportBatchStore? {
        get { self[ReportBatchStoreKey.self] }
        set { self[ReportBatchStoreKey.self] = newValue }
    }
}

/// A detail slot drawn from the server's `entityReport.get` blocks: the one generic path for the
/// project, location, meal, product, image, purchase and finance slots and a run's progress,
/// approvals, findings, transcript, log, usage and changes. The server owns every figure,
/// sentence and command; this loads, polls while the server says the record is live (a run's
/// slots share one batched read), and draws.
package struct ReportDetailSlot: View {
    static func shouldRecordMutation(forActionNotice notice: String?) -> Bool {
        notice != nil
    }

    package let slot: ReportSlot
    package let id: String
    /// The record the slot belongs to; a `records` block's verbs act on it.
    package var host: ReportHost?
    /// The record's status as the screen shows it; a report that read another reloads the record.
    package var shownStatus: String?
    /// Optional pure presentation transform (e.g. Run Work filtering or Telemetry wording).
    package var transform: ((ReportPresentation) -> ReportPresentation)?
    /// When true, renders nothing instead of an "Empty / No items" placeholder when no blocks remain.
    package var hidesWhenEmpty: Bool
    /// False where the page around the slot draws the shared batch's failure once, with its Retry.
    package var showsFailure: Bool
    /// Overview row cap for plain `records` blocks (`nil` draws every row).
    package var rowLimit: Int?
    /// Opens the full view of a capped block.
    package var onShowAll: (() -> Void)?

    @Environment(AppModel.self) private var appModel
    @Environment(\.reportBatchStore) private var batchStore
    @State private var model: ReportSlotModel?
    @State private var seenRevision: Int?

    package init(
        slot: ReportSlot,
        id: String,
        host: ReportHost? = nil,
        shownStatus: String? = nil,
        hidesWhenEmpty: Bool = false,
        showsFailure: Bool = true,
        rowLimit: Int? = nil,
        onShowAll: (() -> Void)? = nil,
        transform: ((ReportPresentation) -> ReportPresentation)? = nil
    ) {
        self.slot = slot
        self.id = id
        self.host = host
        self.shownStatus = shownStatus
        self.hidesWhenEmpty = hidesWhenEmpty
        self.showsFailure = showsFailure
        self.rowLimit = rowLimit
        self.onShowAll = onShowAll
        self.transform = transform
    }

    package var body: some View {
        Group {
            if let model {
                ReportSlotContent(
                    model: model, host: host,
                    hidesWhenEmpty: hidesWhenEmpty, showsFailure: showsFailure,
                    rowLimit: rowLimit, onShowAll: onShowAll, transform: transform
                )
                .id("\(slot.rawValue)|\(id)")
            } else {
                LoadingIndicator(label: "Loading")
            }
        }
        .task(id: "\(slot.rawValue)|\(id)") {
            // A lazy container restarts this task when the row scrolls back in. Replacing the
            // model then would orphan it: `ReportSlotContent` keeps its identity, never fires
            // `onAppear` for the new model, and the slot stays on "Loading" forever.
            if let model, model.slot == slot, model.id == id { return }
            // Each report tier (`eager`, `closedEvidence`, or `loadOnOpen`) shares its own batch
            // through the page's store.
            let batch = batchStore?.batch(
                for: slot, service: appModel.client, id: id, shownStatus: shownStatus)
            let next = ReportSlotModel(
                slot: slot, id: id, shownStatus: shownStatus, batch: batch, service: appModel.client)
            next.onRecordStale = { [appModel] in appModel.recordEntityMutation(keys: [.run]) }
            model = next
        }
        // The record reloaded with a new status: the model compares against it from now on, and a
        // stopped run that resumed is polled again.
        .onChange(of: shownStatus) {
            model?.shownStatus = shownStatus
            model?.restartPolling()
        }
        // A write elsewhere on this screen (a verb, an edit) re-reads what the slot shows.
        // Only a revision newer than the one the model last saw: a lazy row scrolling back in or a
        // pop back to the screen re-runs this task with the same revision. A slot reads across
        // entities (a project's tasks, a run's changes), so the keys don't narrow it further.
        .task(id: appModel.entityMutationRevision) {
            let revision = appModel.entityMutationRevision
            defer { seenRevision = revision }
            guard let seen = seenRevision, revision > seen else { return }
            await model?.refresh(forMutationRevision: revision)
        }
    }
}

private struct ReportSlotContent: View {
    let model: ReportSlotModel
    let host: ReportHost?
    var hidesWhenEmpty = false
    var showsFailure = true
    var rowLimit: Int? = nil
    var onShowAll: (() -> Void)? = nil
    var transform: ((ReportPresentation) -> ReportPresentation)?
    @Environment(AppModel.self) private var appModel

    var body: some View {
        Group {
            if let presentation = model.presentation {
                let displayReport = transform?(presentation) ?? presentation
                if !hidesWhenEmpty || !displayReport.blocks.isEmpty {
                    ReportBlocksView(
                        report: displayReport, host: host, model: model, rowLimit: rowLimit,
                        onShowAll: onShowAll)
                }
                if showsFailure, let failure = model.failure {
                    InlineLoadFailure(message: failure) { await model.refresh() }
                }
                if model.canLoadMore {
                    Button {
                        Task { await model.loadMore() }
                    } label: {
                        Text("Load more")
                            .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .disabled(model.isLoading)
                }
                if let error = model.actionError {
                    ActionFailureNotice(message: error)
                }
                if let progress = model.actionProgress {
                    Text(progress).font(.caption).foregroundStyle(.secondary)
                }
                if let notice = model.actionNotice {
                    Text(notice).font(.caption).foregroundStyle(CubbyTokens.positive)
                }
                if let runID = model.openedRunID {
                    NavigationLink(value: Route.entityDetail(.run, id: runID)) {
                        Label("Open the new run", icon: .externalLink)
                    }
                }
            } else if let message = model.failure {
                if showsFailure {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                        InlineLoadFailure(message: message) { await model.refresh() }
                    }
                }
            } else {
                LoadingIndicator(label: "Loading")
            }
        }
        .onChange(of: model.failure) { _, failure in
            // The read's own error, so the report groups and titles by its cause (CUBBY-APPLE-7A).
            if failure != nil, let error = model.failureError {
                Diagnostics.report(error, context: "detail.report")
            }
        }
        .onAppear { model.retain() }
        .onDisappear { model.release() }
        .onChange(of: model.actionNotice) { _, notice in
            guard ReportDetailSlot.shouldRecordMutation(forActionNotice: notice) else { return }
            appModel.recordEntityMutation(keys: Self.written)
        }
    }

    /// A command can change the run and the records its fix writes (a re-parse writes a recipe
    /// line and may create an ingredient; a composition change writes a meal).
    private static let written: Set<EntityKey> = [
        .run, .purchase, .expense, .financialTransaction, .recipe, .ingredient, .meal,
    ]
}

private enum ReportBlockKey {
    static func stableKey(_ block: ReportPresentation.Block) -> String {
        switch block {
        case .progress(let progress): "progress:\(progress.label)"
        case .stats(let title, let figures):
            "stats:\(title ?? ""):\(figures.map(\.label).joined(separator: ","))"
        case .chart(let chart): "chart:\(chart.title ?? "")"
        case .table(let table): "table:\(table.title ?? ""):\(table.columns.joined(separator: ","))"
        case .records(let records):
            "records:\(records.title ?? ""):\(records.rows.first?.key ?? "")"
        case .checklist(let checklist):
            "checklist:\(checklist.title ?? ""):\(checklist.items.map(\.id).joined(separator: ","))"
        case .note(let text, _, _): "note:\(text)"
        case .unsupported(let raw): "unsupported:\(raw)"
        }
    }
}

package struct ReportBlocksView: View {
    package let report: ReportPresentation
    package var host: ReportHost?
    /// Runs the commands of a records block; nil where the slot has none.
    package var model: ReportSlotModel?
    /// Overview row cap for plain `records` blocks (`nil` draws every row).
    package var rowLimit: Int?
    /// Opens the full view of a capped block.
    package var onShowAll: (() -> Void)?
    /// Stages a draft patch from a checklist item (owned by Save; never an immediate write).
    package var onStagePatch: ((StagePatchAction) -> Void)?

    package init(
        report: ReportPresentation, host: ReportHost? = nil, model: ReportSlotModel? = nil,
        rowLimit: Int? = nil, onShowAll: (() -> Void)? = nil,
        onStagePatch: ((StagePatchAction) -> Void)? = nil
    ) {
        self.report = report
        self.host = host
        self.model = model
        self.rowLimit = rowLimit
        self.onShowAll = onShowAll
        self.onStagePatch = onStagePatch
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            if report.blocks.isEmpty {
                EmptyState("No items", style: .inline)
                    .preference(key: DetailSectionEmpty.self, value: true)
            }
            ForEach(report.blocks.stableKeyed(by: ReportBlockKey.stableKey)) { entry in
                let block = entry.value
                switch block {
                case .progress(let progress):
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(progress.label).font(.subheadline.weight(.medium))
                        Text(progress.summary).font(.caption).monospacedDigit()
                        if let total = progress.total {
                            ProgressMeter(fraction: progress.processed / max(1, total))
                                .accessibilityLabel(progress.label)
                                .accessibilityValue(progress.summary)
                        } else {
                            LoadingIndicator.linear(label: progress.label, value: progress.summary)
                        }
                        Text(progress.detail).font(.footnote).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                case .stats(let title, let figures): ReportStatsView(title: title, figures: figures)
                case .chart(let chart): ReportChartView(chart: chart)
                case .table(let table) where table.holdsRows && !table.rows.isEmpty:
                    ReportListTableView(table: table, rowLimit: rowLimit, onShowAll: onShowAll)
                case .table(let table): ReportTableView(table: table)
                case .records(let records):
                    RecordsBlockView(
                        records: records, host: host, model: model, rowLimit: rowLimit,
                        onShowAll: onShowAll)
                case .checklist(let checklist):
                    ReportChecklistView(
                        checklist: checklist, model: model, onStagePatch: onStagePatch)
                case .unsupported(let raw):
                    Text(UnsupportedNativeResponse(context: "report block", raw: raw).localizedDescription)
                        .font(.footnote).textSelection(.enabled)
                case .note(let text, let tone, let strong):
                    Text(text)
                        .font(strong ? .subheadline.weight(.medium) : .footnote)
                        .foregroundStyle(tone?.color ?? (strong ? Color.primary : Color.secondary))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

package extension ReportPresentation.Tone {
    var color: Color {
        switch self {
        case .positive: CubbyTokens.positive
        case .warning: CubbyTokens.warningInk
        case .destructive: CubbyTokens.destructive
        case .muted: CubbyTokens.graphiteSecondary
        }
    }
}

private func routeTarget(_ ref: ReportPresentation.Ref?) -> Route? {
    guard let ref, let key = EntityKey(rawValue: ref.entity) else { return nil }
    return .entityDetail(key, id: ref.id)
}

// MARK: - Stats

private struct ReportStatsView: View {
    let title: String?
    let figures: [ReportPresentation.Figure]

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let title { Text(title).cubbyEyebrow() }
            ForEach(figures) { figure in
                LabeledContent {
                    Text(figure.text)
                        .font(.cubbyData)
                        .foregroundStyle(figure.tone?.color ?? CubbyTokens.foreground)
                } label: {
                    AttributeLabel(figure.label, icon: figure.icon)
                }
            }
        }
    }
}

// MARK: - Chart

/// A server series, read mark by mark. Labels can repeat, so a mark is named by its place and
/// label together; a value that names a record is the link to it.
private struct ReportChartView: View {
    let chart: ReportPresentation.Chart
    @State private var selection = MarkSelection()
    @State private var expanded = false
    private static let foldedRows = 8

    private struct Item: Identifiable {
        let id: String
        let bar: ReportPresentation.Bar
        let tone: SummaryTone
    }

    /// An untoned part of a whole takes a category hue so its row and segment can be matched.
    private var items: [Item] {
        chart.bars.enumerated().map { index, bar in
            let tone: SummaryTone =
                switch bar.tone {
                case .positive: .positive
                case .warning: .warning
                case .destructive: .destructive
                case .muted: .neutral
                case nil: chart.mark == .stack ? .category(index) : .interaction
                }
            return Item(id: "\(index):\(bar.label)", bar: bar, tone: tone)
        }
    }

    private var label: String { chart.title ?? "Chart" }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let title = chart.title { Text(title).cubbyEyebrow() }
            if chart.bars.isEmpty {
                Text(SharedCopy.ReportChart.noData).font(.footnote).foregroundStyle(.secondary)
            } else {
                switch chart.mark {
                case .stack: stack
                case .line: line
                case .bar: rows(items)
                }
            }
            if let caption = chart.caption {
                Text(caption).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    /// One segmented bar against the estimate marker, then each part in words.
    @ViewBuilder private var stack: some View {
        AllocationBar(
            segments: items.map {
                SummarySplitSegment(
                    $0.bar.label, value: $0.bar.value, valueText: $0.bar.text, tone: $0.tone, id: $0.id)
            },
            label: label, marker: chart.marker, selection: $selection)
        if chart.marker != nil {
            Text(SharedCopy.ReportChart.markerNote).font(.caption2).foregroundStyle(.secondary)
        }
        VStack(spacing: 0) {
            ForEach(items) { item in
                linked(item) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        ChartSwatch(color: item.tone.color)
                        Text(item.bar.label)
                            .foregroundStyle(
                                item.bar.ref == nil ? CubbyTokens.foreground : CubbyTokens.interaction)
                        Spacer(minLength: CubbyTokens.Space.sm)
                        Text(item.bar.text).font(.cubbyData)
                    }
                    .font(.subheadline)
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .background(selection.active == item.id ? CubbyTokens.well : .clear)
                    .contentShape(Rectangle())
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    /// The server's order along the axis, its extremes in words, and every point on request.
    @ViewBuilder private var line: some View {
        let points = items.map {
            PeriodPoint(id: $0.id, label: $0.bar.label, value: $0.bar.value, valueText: $0.bar.text)
        }
        SparkStrip(
            points: points, mark: .line, label: label, resting: extent, selection: $selection, height: 120)
        DisclosureGroup(SharedCopy.ReportChart.values, isExpanded: $expanded) {
            ForEach(items) { item in
                linked(item) {
                    LabeledContent(item.bar.label) { Text(item.bar.text).font(.cubbyData) }
                }
            }
        }
        .font(.caption)
    }

    private var extent: String {
        let sorted = chart.bars.sorted { $0.value < $1.value }
        guard let low = sorted.first, let high = sorted.last, low.value < high.value else {
            return chart.bars.last?.text ?? ""
        }
        return SharedCopy.ReportChart.extent(low: low.text, high: high.text)
    }

    /// Ranked rows from one shared zero; the row itself opens the record it names.
    @ViewBuilder private func rows(_ items: [Item]) -> some View {
        let domain = RankedBarRow.domain(items.map(\.bar.value))
        ForEach(expanded ? items : Array(items.prefix(Self.foldedRows))) { item in
            linked(item) {
                RankedBarRow(
                    bar: RankedBar(
                        id: item.id, label: item.bar.label, value: item.bar.value,
                        valueText: item.bar.text, color: item.tone.color),
                    domain: domain, linked: item.bar.ref != nil)
            }
        }
        if items.count > Self.foldedRows {
            Button(expanded ? "Show fewer" : "Show all \(items.count)") { expanded.toggle() }
                .buttonStyle(.borderless)
                .font(.caption)
                .frame(minHeight: CubbyTokens.hitTarget)
        }
    }

    @ViewBuilder private func linked(_ item: Item, @ViewBuilder content: () -> some View) -> some View {
        if let route = routeTarget(item.bar.ref) {
            NavigationLink(value: route, label: content).buttonStyle(.plain)
        } else {
            content()
        }
    }
}

// MARK: - Table

private struct ReportTableView: View {
    let table: ReportPresentation.Table

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let title = table.title {
                HStack {
                    Text(title).cubbyEyebrow()
                    if table.rows.isEmpty { Text("Empty").font(.caption).foregroundStyle(.secondary) }
                }
            }
            if table.rows.isEmpty {
                Text(table.empty ?? "No items").font(.footnote).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                // The server's column headings, in the same label/value layout as the rows.
                if let first = table.columns.first {
                    LabeledContent {
                        Text(table.columns.dropFirst().joined(separator: " · "))
                    } label: {
                        Text(first)
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityAddTraits(.isHeader)
                }
                ForEach(table.rows) { row in
                    if let route = routeTarget(row.ref) {
                        NavigationLink(value: route) { cells(row) }
                            .buttonStyle(.plain)
                            .navigationLinkIndicatorVisibility(.hidden)
                    } else {
                        cells(row)
                    }
                }
            }
            if table.truncated {
                Text("Showing the first rows only.").font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func cells(_ row: ReportPresentation.Table.Row) -> some View {
        LabeledContent {
            Text(row.cells.dropFirst().joined(separator: " · "))
                .font(.cubbyData)
                .multilineTextAlignment(.trailing)
        } label: {
            Text(row.cells.first ?? "")
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(rowAccessibilityLabel(row))
    }

    private func rowAccessibilityLabel(_ row: ReportPresentation.Table.Row) -> String {
        row.cells.enumerated().map { index, value in
            if table.columns.indices.contains(index), !table.columns[index].isEmpty {
                return "\(table.columns[index]): \(value)"
            }
            return value
        }
        .joined(separator: ", ")
    }
}

// MARK: - Saved-price row actions

/// Runs the row-menu actions on saved Prices inside a report list table (Edit, Mark as estimate /
/// Mark as a real price, Copy Code, Delete). Reuses `EntityEditorSheet` and `RecordActionPresenter`
/// and writes the explicit opposite Boolean for `estimated` so stored `false` values flip cleanly.
@MainActor
@Observable
package final class ReportSavedPriceActions {
    package struct EditingPrice: Identifiable, Equatable {
        package let id: String
    }

    package var editing: EditingPrice?
    package let presenter = RecordActionPresenter(entity: .price, showsNotice: false)
    package private(set) var isToggling = false
    package private(set) var copiedNotice: String?
    @ObservationIgnored private var copiedClearTask: Task<Void, Never>?

    package var isBusy: Bool { isToggling || presenter.isBusy }

    package init() {}

    package static func toggleLabel(for price: ReportPresentation.Table.SavedPrice) -> String {
        price.estimated ? "Mark as a real price" : "Mark as estimate"
    }

    package static func toggleIcon(for price: ReportPresentation.Table.SavedPrice) -> CubbyIcon {
        price.estimated ? .verified : .adjust
    }

    package static func actionPrefix(
        for price: ReportPresentation.Table.SavedPrice, in row: ReportPresentation.Table.Row
    ) -> String {
        row.savedPrices.count > 1 ? "\(price.label): " : ""
    }

    package enum AccessibilityActionKind: Equatable, Sendable {
        case edit(ReportPresentation.Table.SavedPrice)
        case toggleEstimate(ReportPresentation.Table.SavedPrice)
        case copyCode(ReportPresentation.Table.SavedPrice)
        case delete(ReportPresentation.Table.SavedPrice)
    }

    package struct AccessibilityActionItem: Identifiable, Equatable, Sendable {
        package let id: String
        package let title: String
        package let kind: AccessibilityActionKind
    }

    package static func accessibilityActions(
        for row: ReportPresentation.Table.Row, isBusy: Bool
    ) -> [AccessibilityActionItem] {
        row.savedPrices.flatMap { price -> [AccessibilityActionItem] in
            let prefix = actionPrefix(for: price, in: row)
            var items: [AccessibilityActionItem] = []
            if !isBusy {
                items.append(
                    AccessibilityActionItem(
                        id: "\(price.id):edit", title: "\(prefix)Edit", kind: .edit(price)))
                items.append(
                    AccessibilityActionItem(
                        id: "\(price.id):toggle",
                        title: "\(prefix)\(toggleLabel(for: price))",
                        kind: .toggleEstimate(price)))
            }
            items.append(
                AccessibilityActionItem(
                    id: "\(price.id):copy", title: "\(prefix)Copy Code", kind: .copyCode(price)))
            if !isBusy {
                items.append(
                    AccessibilityActionItem(
                        id: "\(price.id):delete", title: "\(prefix)Delete", kind: .delete(price)))
            }
            return items
        }
    }

    package func edit(_ price: ReportPresentation.Table.SavedPrice) {
        guard !isBusy else { return }
        editing = EditingPrice(id: price.id)
    }

    package func copyCode(_ price: ReportPresentation.Table.SavedPrice) {
        Clipboard.copy(price.id)
        copiedNotice = "Copied \(price.id)"
        AccessibilityNotification.Announcement("Copied \(price.id)").post()
        copiedClearTask?.cancel()
        copiedClearTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            self?.copiedNotice = nil
        }
    }

    package func toggleEstimate(_ price: ReportPresentation.Table.SavedPrice, appModel: AppModel) {
        guard !isBusy else { return }
        isToggling = true
        Task {
            _ = await runToggleEstimate(price, appModel: appModel)
        }
    }

    /// Writes the explicit opposite `estimated` Boolean and notifies all price-dependent entities
    /// so open Product, recipe, meal, inventory, and wishlist screens refresh.
    @discardableResult
    package func performToggleEstimate(
        _ price: ReportPresentation.Table.SavedPrice, appModel: AppModel
    ) async -> Bool {
        guard !isBusy else { return false }
        isToggling = true
        return await runToggleEstimate(price, appModel: appModel)
    }

    private func runToggleEstimate(
        _ price: ReportPresentation.Table.SavedPrice, appModel: AppModel
    ) async -> Bool {
        defer { isToggling = false }
        let descriptor = EntityCatalog[.price]
        do {
            try await appModel.client.update(
                descriptor,
                id: price.id,
                patch: EntityPatch(values: ["estimated": .bool(!price.estimated)]))
            appModel.recordEntityMutation(keys: HeroActionRunner.affectedKeys(for: descriptor))
            return true
        } catch {
            appModel.handle(error, context: "report.priceAction")
            return false
        }
    }

    package func delete(_ price: ReportPresentation.Table.SavedPrice, appModel: AppModel) {
        guard !isBusy else { return }
        guard let plan = HeroActionRunner.plan(for: .delete, on: .price) else { return }
        let row = EntityRow(id: price.id, title: price.label, subtitle: nil, imageURL: nil, raw: [:])
        presenter.start(plan, row: row, appModel: appModel) { _, _ in }
    }
}

private struct OptionalRowContextMenu<MenuContent: View>: ViewModifier {
    let enabled: Bool
    @ViewBuilder let menuContent: () -> MenuContent

    func body(content: Content) -> some View {
        if enabled {
            content.contextMenu { menuContent() }
        } else {
            content
        }
    }
}

private struct OptionalAccessibilityLabel: ViewModifier {
    let label: String?

    func body(content: Content) -> some View {
        if let label {
            content.accessibilityLabel(label)
        } else {
            content
        }
    }
}

// MARK: - List table

/// A table that is its section's list. Its columns line up under headings where one line of each
/// fits; anywhere narrower, or at larger text, every row is two lines that keep every value.
private struct ReportListTableView: View {
    let table: ReportPresentation.Table
    var rowLimit: Int?
    var onShowAll: (() -> Void)?
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(AppModel.self) private var appModel
    @State private var priceActions = ReportSavedPriceActions()

    private struct IndexedDetailSegment: Identifiable {
        let id: String
        let segment: ReportPresentation.Table.CompactDetailSegment
        let hasTrailingSeparator: Bool
    }

    /// Counts the rows an overview holds back; nil when every row is drawn.
    private var held: HeldRows? {
        ReportPresentation.Block.table(table).isCutTo(rowLimit)
            ? HeldRows(limit: rowLimit, total: table.rows.count) : nil
    }

    private var rows: ArraySlice<ReportPresentation.Table.Row> {
        table.rows.prefix(held?.shown ?? table.rows.count)
    }

    private var hasSavedPrices: Bool {
        table.rows.contains { !$0.savedPrices.isEmpty }
    }

    private var gridColumnCount: Int {
        table.columns.count + (hasSavedPrices ? 1 : 0)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let title = table.title {
                HStack(spacing: CubbyTokens.Space.sm) {
                    Text(title).cubbyEyebrow()
                    Spacer(minLength: 0)
                    if let copiedNotice = priceActions.copiedNotice {
                        Label(copiedNotice, icon: .check)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.positive)
                    }
                }
            } else if let copiedNotice = priceActions.copiedNotice {
                Label(copiedNotice, icon: .check)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.positive)
            }
            if horizontalSizeClass == .compact {
                compactRows
            } else {
                ViewThatFits(in: .horizontal) {
                    grid
                    compactRows
                }
            }
            if table.truncated {
                Text("Showing the first rows only.").font(.caption).foregroundStyle(.secondary)
            }
        }
        .recordActionPresentation(priceActions.presenter, onFinished: { _, _ in })
        .sheet(item: $priceActions.editing) { target in
            EntityEditorSheet(key: .price, mode: .update(id: target.id)) { _ in }
                .environment(appModel)
        }
    }

    // MARK: Two-line rows

    private var compactRows: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(rows) { row in
                if row.id != rows.first?.id { Divider() }
                HStack(alignment: .center, spacing: CubbyTokens.Space.xs) {
                    Group {
                        if let route = routeTarget(row.ref) {
                            NavigationLink(value: route) { compactRow(row) }
                                // Several rows share one list cell: each link takes only its own tap.
                                .buttonStyle(.plain)
                                .navigationLinkIndicatorVisibility(.hidden)
                        } else {
                            compactRow(row)
                        }
                    }
                    .accessibilityActions {
                        rowAccessibilityActions(row, includeOtherRecords: true)
                    }
                    .modifier(
                        OptionalRowContextMenu(
                            enabled: !row.savedPrices.isEmpty || !row.otherRecords.isEmpty
                        ) {
                            compactContextMenu(row)
                        })
                    if hasSavedPrices {
                        if !row.savedPrices.isEmpty {
                            savedPriceMenuButton(row)
                        } else {
                            reservedMenuSpace
                        }
                    }
                }
            }
            heldRows
            if let footer = table.footer {
                Divider()
                HStack(alignment: .center, spacing: CubbyTokens.Space.xs) {
                    twoLines(title: footer.label, value: footer.value, detail: nil)
                    if hasSavedPrices {
                        reservedMenuSpace
                    }
                }
            }
        }
    }

    /// Reserves the same trailing width as the row menu on menu-less rows and the footer so
    /// every price aligns on one right edge whenever any row in the table carries saved prices.
    private var reservedMenuSpace: some View {
        Color.clear
            .frame(width: CubbyTokens.hitTarget, height: 1)
            .accessibilityHidden(true)
    }

    @ViewBuilder private func compactRow(_ row: ReportPresentation.Table.Row) -> some View {
        let value = row.compact?.value ?? row.cells.last
        if row.hasRelativeCompactDate {
            twoLines(
                title: row.cells.first ?? "",
                value: value,
                muted: row.muted,
                detailSegments: row.compactDetailSegments)
        } else {
            twoLines(
                title: row.cells.first ?? "",
                value: value,
                detail: row.compact?.detail.joined(separator: " · ") ?? middleCells(row),
                muted: row.muted)
        }
    }

    /// The value moves under the title before either is cut off.
    private func twoLines(
        title: String, value: String?, detail: String?, muted: Bool = false
    ) -> some View {
        twoLines(title: title, value: value, muted: muted) {
            // Beneath both, so the line has the row's whole width.
            if let detail {
                Text(detail)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func twoLines(
        title: String, value: String?, muted: Bool,
        detailSegments: [ReportPresentation.Table.CompactDetailSegment]
    ) -> some View {
        twoLines(title: title, value: value, muted: muted) {
            if !detailSegments.isEmpty {
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                    ForEach(indexedDetailSegments(detailSegments)) { item in
                        HStack(spacing: CubbyTokens.Space.xs) {
                            switch item.segment {
                            case .relativeDate(let day):
                                DateDisplay(day, relativeOnly: true)
                            case .text(let text):
                                Text(text)
                            }
                            if item.hasTrailingSeparator {
                                Text("·").accessibilityHidden(true)
                            }
                        }
                        .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    private func twoLines(
        title: String, value: String?, muted: Bool,
        @ViewBuilder supplement: () -> some View
    ) -> some View {
        CompactEntityRow(title: title, titleLineLimit: nil, showsFallbackImage: false, muted: muted) {
            EmptyView()
        } rail: {
            RecordRailColumns(cells: [
                RecordRailCell(
                    id: "value", label: table.columns.last ?? "", value: value, sub: nil,
                    tone: muted ? .muted : .plain)
            ])
        } supplement: {
            supplement()
        }
        .accessibilityElement(children: .combine)
    }

    private func indexedDetailSegments(
        _ segments: [ReportPresentation.Table.CompactDetailSegment]
    ) -> [IndexedDetailSegment] {
        segments.enumerated().map { index, segment in
            let key: String =
                switch segment {
                case .text(let value): "t:\(index):\(value)"
                case .relativeDate(let day): "d:\(index):\(day)"
                }
            return IndexedDetailSegment(
                id: key, segment: segment, hasTrailingSeparator: index < segments.count - 1)
        }
    }

    private func middleCells(_ row: ReportPresentation.Table.Row) -> String {
        row.cells.dropFirst().dropLast().joined(separator: " · ")
    }

    // MARK: Row menus & VoiceOver actions

    @ViewBuilder private func compactContextMenu(_ row: ReportPresentation.Table.Row) -> some View {
        if !row.savedPrices.isEmpty {
            savedPriceMenuItems(row)
        }
        if !row.otherRecords.isEmpty {
            if !row.savedPrices.isEmpty {
                Section { otherRecordsMenuItems(row) }
            } else {
                otherRecordsMenuItems(row)
            }
        }
    }

    /// Every record the row names besides the one it opens: its seller, and a price folded into it.
    @ViewBuilder private func otherRecordsMenuItems(_ row: ReportPresentation.Table.Row) -> some View {
        ForEach(row.otherRecords, id: \.self) { record in
            if let entity = EntityKey(rawValue: record.ref.entity) {
                Button(
                    "\(EntityCatalog[entity].singular): \(record.label)",
                    systemImage: EntityCatalog[entity].icon.systemName
                ) {
                    appModel.navigator.openRecord(RecordSelection(key: entity, id: record.ref.id))
                }
            }
        }
    }

    @ViewBuilder private func savedPriceMenuItems(_ row: ReportPresentation.Table.Row) -> some View {
        if row.savedPrices.count == 1, let price = row.savedPrices.first {
            savedPriceButtons(for: price, separateDelete: true)
        } else {
            ForEach(row.savedPrices) { price in
                Section(price.label) {
                    savedPriceButtons(for: price, separateDelete: false)
                }
            }
        }
    }

    @ViewBuilder private func savedPriceButtons(
        for price: ReportPresentation.Table.SavedPrice, separateDelete: Bool
    ) -> some View {
        Button("Edit", systemImage: CubbyIcon.edit.systemName) {
            priceActions.edit(price)
        }
        .disabled(priceActions.isBusy)
        Button(
            ReportSavedPriceActions.toggleLabel(for: price),
            systemImage: ReportSavedPriceActions.toggleIcon(for: price).systemName
        ) {
            priceActions.toggleEstimate(price, appModel: appModel)
        }
        .disabled(priceActions.isBusy)
        Button("Copy Code", systemImage: CubbyIcon.copy.systemName) {
            priceActions.copyCode(price)
        }
        if separateDelete { Divider() }
        DestructiveButton("Delete", icon: .delete) {
            priceActions.delete(price, appModel: appModel)
        }
        .disabled(priceActions.isBusy)
    }

    private func savedPriceMenuButton(_ row: ReportPresentation.Table.Row) -> some View {
        Menu {
            savedPriceMenuItems(row)
        } label: {
            Image(.more)
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .frame(width: CubbyTokens.hitTarget, height: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .menuIndicator(.hidden)
        #if os(macOS)
            .menuStyle(.borderlessButton)
            .fixedSize()
        #endif
        .disabled(priceActions.isBusy)
        .accessibilityLabel("Price actions for \(row.cells.first ?? "row")")
        .accessibilityIdentifier("report.table.menu.\(row.id)")
    }

    @ViewBuilder private func rowAccessibilityActions(
        _ row: ReportPresentation.Table.Row, includeOtherRecords: Bool
    ) -> some View {
        ForEach(ReportSavedPriceActions.accessibilityActions(for: row, isBusy: priceActions.isBusy)) { item in
            Button(item.title) {
                switch item.kind {
                case .edit(let price): priceActions.edit(price)
                case .toggleEstimate(let price): priceActions.toggleEstimate(price, appModel: appModel)
                case .copyCode(let price): priceActions.copyCode(price)
                case .delete(let price): priceActions.delete(price, appModel: appModel)
                }
            }
        }
        if includeOtherRecords {
            ForEach(row.otherRecords, id: \.self) { record in
                if let entity = EntityKey(rawValue: record.ref.entity) {
                    Button("\(EntityCatalog[entity].singular): \(record.label)") {
                        appModel.navigator.openRecord(RecordSelection(key: entity, id: record.ref.id))
                    }
                }
            }
        }
    }

    @ViewBuilder private var heldRows: some View {
        if let held {
            HeldRowsFooter(
                held: held, noun: table.title?.lowercased() ?? "rows",
                identifier: "report.showAll", onShowAll: onShowAll)
        }
    }

    // MARK: Columns

    private var grid: some View {
        Grid(
            alignment: .leadingFirstTextBaseline, horizontalSpacing: CubbyTokens.Space.md,
            verticalSpacing: 0
        ) {
            GridRow {
                ForEach(table.columns.indices, id: \.self) { index in
                    Text(table.columns[index])
                        .font(.caption.weight(.medium))
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .accessibilityAddTraits(.isHeader)
                        // The first column takes the spare width, keeping figures at the edge.
                        .frame(maxWidth: index == 0 ? .infinity : nil, alignment: .leading)
                        .padding(.bottom, CubbyTokens.Space.sm)
                        .gridColumnAlignment(isFigure(index) ? .trailing : .leading)
                }
                if hasSavedPrices {
                    Color.clear
                        .gridCellUnsizedAxes([.horizontal, .vertical])
                        .accessibilityHidden(true)
                }
            }
            ForEach(rows) { row in
                Divider()
                GridRow {
                    ForEach(table.columns.indices, id: \.self) { index in
                        // Whole, or the grid does not fit and the rows are drawn instead.
                        gridCell(row, index)
                    }
                    if hasSavedPrices {
                        if !row.savedPrices.isEmpty {
                            savedPriceMenuButton(row)
                        } else {
                            Color.clear
                                .gridCellUnsizedAxes([.horizontal, .vertical])
                                .accessibilityHidden(true)
                        }
                    }
                }
                .frame(minHeight: CubbyTokens.hitTarget)
            }
            if held != nil {
                heldRows.gridCellColumns(gridColumnCount)
            }
            if let footer = table.footer {
                Divider()
                GridRow {
                    Text(footer.label)
                        .padding(.vertical, CubbyTokens.Space.sm)
                        .gridCellColumns(max(1, table.columns.count - 1))
                    Text(footer.value)
                        .monospacedDigit()
                        .fixedSize()
                        .padding(.vertical, CubbyTokens.Space.sm)
                    if hasSavedPrices {
                        Color.clear
                            .gridCellUnsizedAxes([.horizontal, .vertical])
                            .accessibilityHidden(true)
                    }
                }
                .fontWeight(.medium)
                .frame(minHeight: CubbyTokens.hitTarget)
            }
        }
        .font(.subheadline)
        .lineLimit(1)
    }

    private func isFigure(_ index: Int) -> Bool {
        table.rows.contains { $0.cellKinds[index] == .figure }
    }

    @ViewBuilder private func gridCell(_ row: ReportPresentation.Table.Row, _ index: Int) -> some View {
        let isSummaryCell = index == 0
        cell(row, index, accessibilityLabelOverride: isSummaryCell ? row.accessibilitySummary : nil)
            .fixedSize()
            .padding(.vertical, CubbyTokens.Space.sm)
            .contentShape(Rectangle())
            .accessibilityHidden(!isSummaryCell && !row.hasRecordLinks(at: index))
            .accessibilityActions {
                if isSummaryCell, !row.savedPrices.isEmpty {
                    rowAccessibilityActions(row, includeOtherRecords: false)
                }
            }
            .modifier(
                OptionalRowContextMenu(enabled: !row.savedPrices.isEmpty) {
                    savedPriceMenuItems(row)
                })
    }

    @ViewBuilder private func cell(
        _ row: ReportPresentation.Table.Row, _ index: Int, accessibilityLabelOverride: String? = nil
    ) -> some View {
        let text = row.cells.indices.contains(index) ? row.cells[index] : ""
        let primaryInk = row.muted ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground
        switch row.cellKinds[index] {
        case .records(let records) where records.isEmpty:
            Text(text)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .modifier(OptionalAccessibilityLabel(label: accessibilityLabelOverride))
        case .records(let records):
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                ForEach(Array(records.enumerated()), id: \.element) { offset, record in
                    let labelOverride = offset == 0 ? accessibilityLabelOverride : nil
                    if let entity = EntityKey(rawValue: record.ref.entity) {
                        RecordReferenceLink(
                            ref: RecordReference(entity: entity, id: record.ref.id, title: record.label),
                            style: .field
                        )
                        .modifier(OptionalAccessibilityLabel(label: labelOverride))
                    } else {
                        Text(record.label)
                            .foregroundStyle(primaryInk)
                            .modifier(OptionalAccessibilityLabel(label: labelOverride))
                    }
                }
            }
        case .figure:
            figureCell(text, muted: row.muted, primaryInk: primaryInk)
                .modifier(OptionalAccessibilityLabel(label: accessibilityLabelOverride))
        case nil:
            if let rowDate = row.date, rowDate.column == index {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs / 2) {
                    Text(text)
                        .foregroundStyle(primaryInk)
                        .accessibilityHidden(DatePresentation.value(rowDate.day) != nil)
                    DateDisplay(rowDate.day, relativeOnly: true)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                .accessibilityElement(children: .combine)
                .modifier(OptionalAccessibilityLabel(label: accessibilityLabelOverride))
            } else {
                Text(text)
                    .foregroundStyle(primaryInk)
                    .modifier(OptionalAccessibilityLabel(label: accessibilityLabelOverride))
            }
        }
    }

    @ViewBuilder private func figureCell(_ text: String, muted: Bool, primaryInk: Color) -> some View {
        let lines = Self.figureLines(text, muted: muted)
        if lines.count > 1 {
            VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs / 2) {
                Text(lines[0])
                    .monospacedDigit()
                    .foregroundStyle(primaryInk)
                Text(lines.dropFirst().joined(separator: "\n"))
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            .accessibilityElement(children: .combine)
        } else {
            Text(text)
                .monospacedDigit()
                .foregroundStyle(primaryInk)
        }
    }

    private static func figureLines(_ text: String, muted: Bool) -> [String] {
        let explicit = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        if explicit.count > 1 { return explicit }
        let suffix = " · not averaged"
        if muted, text.hasSuffix(suffix) {
            return [String(text.dropLast(suffix.count)), "not averaged"]
        }
        return [text]
    }
}

// MARK: - Checklist

private struct ReportChecklistView: View {
    let checklist: ReportPresentation.Checklist
    var model: ReportSlotModel?
    var onStagePatch: ((StagePatchAction) -> Void)?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        if let disclosureLabel = checklist.disclosureLabel {
            DisclosureGroup(disclosureLabel) {
                checklistBody
                    .padding(.top, CubbyTokens.Space.xs)
            }
            .font(.subheadline)
        } else {
            checklistBody
        }
    }

    private var checklistBody: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let title = checklist.title {
                Text(title).cubbyEyebrow()
            }
            if let summary = checklist.summary, !summary.isEmpty {
                Text(summary)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if checklist.items.isEmpty {
                Text(checklist.empty ?? "No items")
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(checklist.items.enumerated()), id: \.element.id) { index, item in
                        if index > 0 { Divider() }
                        checklistRow(item)
                    }
                }
            }
        }
    }

    private func checklistRow(_ item: ReportPresentation.Checklist.Item) -> some View {
        let icon = stateIcon(for: item.state)
        let color = item.tone?.color ?? defaultColor(for: item.state)
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                        Image(icon)
                            .foregroundStyle(color)
                            .cubbyIconSlot(relativeTo: .callout)
                            .accessibilityHidden(true)
                        itemLabel(item)
                    }
                    WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                        if let badge = item.badge {
                            Text(badge.label)
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(badge.tone?.color ?? CubbyTokens.graphiteSecondary)
                                .padding(.horizontal, CubbyTokens.Space.xs)
                                .padding(.vertical, CubbyTokens.Space.xs)
                                .background(Capsule().fill(CubbyTokens.well))
                        }
                        if let stateLabel = item.stateLabel, !stateLabel.isEmpty {
                            Text(stateLabel)
                                .font(.caption)
                                .foregroundStyle(color)
                        }
                        if let value = item.value, !value.isEmpty {
                            Text(value)
                                .font(.cubbyData)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                    .padding(.leading, CubbyTokens.Space.xl)
                }
            } else {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    Image(icon)
                        .foregroundStyle(color)
                        .cubbyIconSlot(relativeTo: .callout)
                        .accessibilityHidden(true)
                    itemLabel(item)
                    if let badge = item.badge {
                        Text(badge.label)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(badge.tone?.color ?? CubbyTokens.graphiteSecondary)
                            .padding(.horizontal, CubbyTokens.Space.xs)
                            .padding(.vertical, CubbyTokens.Space.xs)
                            .background(Capsule().fill(CubbyTokens.well))
                    }
                    Spacer(minLength: CubbyTokens.Space.xs)
                    if let stateLabel = item.stateLabel, !stateLabel.isEmpty {
                        Text(stateLabel)
                            .font(.caption)
                            .foregroundStyle(color)
                    }
                    if let value = item.value, !value.isEmpty {
                        Text(value)
                            .font(.cubbyData)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
            if let detail = item.detail, !detail.isEmpty {
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, CubbyTokens.Space.xl)
            }
            if let command = item.command, let model {
                ReportCommandBar(commands: [command], model: model)
                    .padding(.leading, CubbyTokens.Space.xl)
            }
            if let stagePatch = item.stagePatch, let onStagePatch {
                Button(role: stagePatch.destructive == true ? .destructive : nil) {
                    onStagePatch(stagePatch)
                } label: {
                    Text(stagePatch.label)
                        .font(.caption.weight(.medium))
                        .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .padding(.leading, CubbyTokens.Space.xl)
                .accessibilityIdentifier("report.checklist.stagePatch.\(item.id)")
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private func itemLabel(_ item: ReportPresentation.Checklist.Item) -> some View {
        if let route = routeTarget(item.ref)
            ?? item.listLink.map({ Route.entityList($0.entity, filters: $0.filterState) })
        {
            NavigationLink(value: route) {
                Text(item.label)
                    .font(.callout)
                    .foregroundStyle(CubbyTokens.interaction)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        } else {
            Text(item.label)
                .font(.callout)
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func stateIcon(for state: ReportChecklistItemState) -> CubbyIcon {
        switch state {
        case .pass: .verified
        case .fail, .warning: .warning
        case .pending: .notStarted
        case .exempt: .decrement
        case .unrecognized: .info
        }
    }

    private func defaultColor(for state: ReportChecklistItemState) -> Color {
        switch state {
        case .pass: CubbyTokens.positive
        case .fail: CubbyTokens.destructive
        case .warning: CubbyTokens.warningInk
        case .pending, .exempt, .unrecognized: CubbyTokens.graphiteSecondary
        }
    }
}

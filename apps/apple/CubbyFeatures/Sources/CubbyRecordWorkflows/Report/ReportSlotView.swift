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
    package let slot: ReportSlot
    package let id: String
    /// The record the slot belongs to; a `records` block's verbs act on it.
    package var host: ReportHost?
    /// The record's status as the screen shows it; a report that read another reloads the record.
    package var shownStatus: String?
    /// Set when the slot draws as one cell of the record's glance grid.
    package var glance: Glance?
    /// Optional pure presentation transform (e.g. Run Work filtering or Telemetry wording).
    package var transform: ((ReportPresentation) -> ReportPresentation)?
    /// When true, renders nothing instead of an "Empty / No items" placeholder when no blocks remain.
    package var hidesWhenEmpty: Bool
    /// False where the page around the slot draws the shared batch's failure once, with its Retry.
    package var showsFailure: Bool

    package struct Glance {
        package let cellID: String
        package let label: String

        package init(cellID: String, label: String) {
            self.cellID = cellID
            self.label = label
        }
    }

    @Environment(AppModel.self) private var appModel
    @Environment(\.reportBatchStore) private var batchStore
    @State private var model: ReportSlotModel?
    @State private var seenRevision: Int?

    package init(
        slot: ReportSlot,
        id: String,
        host: ReportHost? = nil,
        shownStatus: String? = nil,
        glance: Glance? = nil,
        hidesWhenEmpty: Bool = false,
        showsFailure: Bool = true,
        transform: ((ReportPresentation) -> ReportPresentation)? = nil
    ) {
        self.slot = slot
        self.id = id
        self.host = host
        self.shownStatus = shownStatus
        self.glance = glance
        self.hidesWhenEmpty = hidesWhenEmpty
        self.showsFailure = showsFailure
        self.transform = transform
    }

    package var body: some View {
        Group {
            if let model {
                ReportSlotContent(
                    model: model, host: host, glance: glance,
                    hidesWhenEmpty: hidesWhenEmpty, showsFailure: showsFailure, transform: transform
                )
                .id("\(slot.rawValue)|\(id)")
            } else if let glance {
                GlanceCell(label: glance.label, icon: .breakdown) {
                    LoadingIndicator(label: "Loading \(glance.label)")
                }
            } else {
                LoadingIndicator(label: "Loading")
            }
        }
        .task(id: "\(slot.rawValue)|\(id)") {
            // A lazy container restarts this task when the row scrolls back in. Replacing the
            // model then would orphan it: `ReportSlotContent` keeps its identity, never fires
            // `onAppear` for the new model, and the slot stays on "Loading" forever.
            if let model, model.slot == slot, model.id == id { return }
            // The slots a page declares share one read through its store.
            let batch =
                batchStore.flatMap { store in
                    store.contains(slot)
                        ? store.batch(service: appModel.client, id: id, shownStatus: shownStatus) : nil
                }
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
    var glance: ReportDetailSlot.Glance?
    var hidesWhenEmpty = false
    var showsFailure = true
    var transform: ((ReportPresentation) -> ReportPresentation)?
    @Environment(AppModel.self) private var appModel

    /// A report the server gave no figure for keeps its informational blocks and a full row.
    private var glanceNeedsWidth: Bool {
        guard glance != nil, let presentation = model.presentation else { return false }
        return presentation.glance == nil && !presentation.summaryIsEmpty
    }

    var body: some View {
        if let glance {
            GlanceCell(label: glance.label, icon: model.presentation?.glance?.icon ?? .breakdown) { content }
                .preference(key: GlanceCellWide.self, value: glanceNeedsWidth ? [glance.cellID] : [])
        } else {
            content
        }
    }

    private var content: some View {
        Group {
            if let presentation = model.presentation {
                if glance != nil {
                    if let figure = presentation.glance {
                        let linked =
                            host?.entity == .product
                            && (glance?.cellID == "stock" || glance?.cellID == "bought-from")
                        GlanceFigure(figure: figure.figure, context: linked ? nil : figure.context)
                        if linked {
                            ForEach(presentation.blocks.stableKeyed(by: ReportBlockKey.stableKey)) { entry in
                                if case .records(let records) = entry.value {
                                    ForEach(records.rows) { row in
                                        if let entity = row.entity, let id = row.recordID {
                                            RecordReferenceLink(
                                                ref: RecordReference(
                                                    entity: entity, id: id, title: row.title,
                                                    imageURL: row.imageURL),
                                                style: .chip)
                                            if entity == .location, let path = row.lines.first?.text {
                                                Text("in \(path)").font(.caption).foregroundStyle(.secondary)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    } else if presentation.summaryIsEmpty {
                        GlanceFigure(figure: "None", muted: true)
                    } else {
                        CompactReportBlocksView(report: presentation)
                    }
                } else {
                    let displayReport = transform?(presentation) ?? presentation
                    if !hidesWhenEmpty || !displayReport.blocks.isEmpty {
                        ReportBlocksView(report: displayReport, host: host, model: model)
                    }
                }
                if showsFailure, let failure = model.failure {
                    InlineLoadFailure(message: failure) { await model.refresh() }
                }
                if model.canLoadMore {
                    Button("Load more") { Task { await model.loadMore() } }
                        .disabled(model.isLoading)
                }
                if let error = model.actionError {
                    Text(error).font(.caption).foregroundStyle(CubbyTokens.destructive)
                        .textSelection(.enabled)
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
        .onChange(of: model.actionNotice) { appModel.recordEntityMutation(keys: Self.written) }

    }

    /// A command can change the run and the records its fix writes (a re-parse writes a recipe
    /// line and may create an ingredient; a composition change writes a meal).
    private static let written: Set<EntityKey> = [
        .run, .purchase, .expense, .financialTransaction, .recipe, .ingredient, .meal,
    ]
}

/// Only informational projections belong in a summary. Commands and forms stay in full sections.
private struct CompactReportBlocksView: View {
    let report: ReportPresentation
    @State private var expanded = false

    // A summary leads with one useful block; caveats remain beside its figures.
    // The disclosure retains the complete informational report without its workflow controls.
    private var collapsedIndices: [Int] {
        var primary: Int?
        var notes: [Int] = []
        for (index, block) in report.blocks.enumerated() {
            switch block {
            case .note, .unsupported:
                notes.append(index)
            case .stats(_, let figures):
                if primary == nil, !figures.isEmpty { primary = index }
            case .records(let records):
                if primary == nil, !records.rows.isEmpty || (records.totalCount ?? 0) > 0 { primary = index }
            case .table(let table):
                if primary == nil, !table.rows.isEmpty { primary = index }
            case .chart(let chart):
                if primary == nil, !chart.bars.isEmpty { primary = index }
            case .progress:
                if primary == nil { primary = index }
            }
        }
        return ((primary.map { [$0] } ?? []) + notes).sorted()
    }

    private var hasMore: Bool {
        collapsedIndices.count < report.blocks.count
            || report.blocks.contains { block in
                switch block {
                case .stats(_, let figures): figures.count > 4
                case .records(let records): records.rows.count > 3
                case .table(let table): table.rows.count > 3
                default: false
                }
            }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            ForEach(expanded ? Array(report.blocks.indices) : collapsedIndices, id: \.self) { index in
                let block = report.blocks[index]
                switch block {
                case .stats(let title, let figures):
                    ReportStatsView(title: title, figures: expanded ? figures : Array(figures.prefix(4)))
                case .records(let records):
                    if let title = records.title { Text(title).font(.caption.weight(.medium)) }
                    if let count = records.totalCount {
                        let shown = expanded ? records.rows.count : min(3, records.rows.count)
                        Text(shown < count ? "\(shown) of \(count) records" : "\(count) total")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    ForEach(
                        records.rows.prefix(expanded ? records.rows.count : 3)
                    ) { row in
                        RecordRowView(row: row, informational: true)
                    }
                    if let source = records.connectionSource, let key = records.connectionViewKey {
                        NavigationLink("Open all", value: Route.connectedRecords(source, viewKey: key))
                            .frame(minHeight: CubbyTokens.touchTarget)
                    }
                    if let link = records.listLink {
                        NavigationLink(
                            "View records", value: Route.entityList(link.entity, filters: link.filterState)
                        )
                        .frame(minHeight: CubbyTokens.touchTarget)
                    }
                    if let footer = records.footer { Text(footer).font(.caption).foregroundStyle(.secondary) }
                case .chart(let chart):
                    ReportChartView(chart: chart)
                case .table(let table):
                    if let title = table.title { Text(title).font(.caption).foregroundStyle(.secondary) }
                    ForEach(
                        table.rows.prefix(expanded ? table.rows.count : 3).stableKeyed {
                            $0.cells.joined(separator: "\u{1F}")
                        }
                    ) { entry in
                        let row = entry.value
                        if let route = routeTarget(row.ref) {
                            NavigationLink(value: route) { tableRow(row, columns: table.columns) }
                        } else {
                            tableRow(row, columns: table.columns)
                        }
                    }
                    if table.truncated {
                        Text("Server returned a truncated table").font(.caption).foregroundStyle(.secondary)
                    }
                case .progress(let progress):
                    Text(progress.label).font(.subheadline)
                    Text(progress.summary).font(.caption).monospacedDigit()
                    Text(progress.detail).font(.caption).foregroundStyle(.secondary)
                case .note(let text, let tone, let strong):
                    Text(text).font(strong ? .subheadline : .caption)
                        .foregroundStyle(tone?.color ?? .secondary)
                case .unsupported(let raw):
                    Text(
                        UnsupportedNativeResponse(context: "summary report block", raw: raw)
                            .localizedDescription
                    )
                    .font(.caption).textSelection(.enabled)
                }
            }
            if hasMore {
                Button(expanded ? "Show less" : "Show more") { expanded.toggle() }
                    .frame(minHeight: CubbyTokens.touchTarget)
            }
        }
    }

    private func tableRow(_ row: ReportPresentation.Table.Row, columns: [String]) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            ForEach(row.cells.stableKeyed { $0 }) { entry in
                LabeledContent(
                    entry.position < columns.count ? columns[entry.position] : "Value",
                    value: entry.value
                )
            }
        }
        .font(.caption)
    }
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

    package init(report: ReportPresentation, host: ReportHost? = nil, model: ReportSlotModel? = nil) {
        self.report = report
        self.host = host
        self.model = model
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            if report.blocks.isEmpty {
                CubbyEmptyState("No items", style: .inline)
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
                case .table(let table): ReportTableView(table: table)
                case .records(let records): RecordsBlockView(records: records, host: host, model: model)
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
        case .warning: CubbyTokens.warning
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
                Text("No data").font(.footnote).foregroundStyle(.secondary)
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
            Text("The dark rule marks the estimate.").font(.caption2).foregroundStyle(.secondary)
        }
        VStack(spacing: 0) {
            ForEach(items) { item in
                linked(item) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        SummarySwatch(color: item.tone.color)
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
        PeriodSeriesChart(points: points, mark: .line, label: label, selection: $selection, height: 120)
        HStack {
            Text(points.first?.label ?? "")
            Spacer(minLength: CubbyTokens.Space.sm)
            Text(points.count > 1 ? points.last?.label ?? "" : "")
        }
        .font(.caption2).foregroundStyle(.secondary)
        .accessibilityHidden(true)
        PeriodReadout(points: points, selection: selection, resting: extent)
        DisclosureGroup("Values", isExpanded: $expanded) {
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
        return "Low \(low.text) · High \(high.text)"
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
    }
}

import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// The Project Summary: Report | Financials over the server's own project reports
/// (`project.budget`, `project.contribution`, `project.analytics`) and the record's photos, notes
/// and dates. Report is the story (photos, money strip, narrative with decisions, the schedule
/// arc, where the money went); Financials shows the budget, the net breakdown by project or cost
/// type, and the sub-project rollup.
package struct ProjectSummaryView: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let photos: [SummaryPhoto]
    let notes: String?
    let arc: (start: Date, end: Date, milestones: [SummaryMilestone])?
    let openRelations: () -> Void
    let onPhoto: (SummaryPhoto, Bool) -> Void

    @Environment(AppModel.self) private var appModel
    @State private var mode: Mode = .report
    @State private var reports = ProjectSummaryReports()

    enum Mode: Hashable { case report, financials }

    package init(
        descriptor: EntityDescriptor, row: EntityRow, photos: [SummaryPhoto], notes: String?,
        arc: (start: Date, end: Date, milestones: [SummaryMilestone])?, openRelations: @escaping () -> Void,
        onPhoto: @escaping (SummaryPhoto, Bool) -> Void
    ) {
        self.descriptor = descriptor
        self.row = row
        self.photos = photos
        self.notes = notes
        self.arc = arc
        self.openRelations = openRelations
        self.onPhoto = onPhoto
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
            ChoiceStrip(
                "Project view", selection: $mode, options: [(.report, "Report"), (.financials, "Financials")]
            )
            .accessibilityIdentifier("project.summary.mode")
            switch mode {
            case .report:
                ProjectReportLens(
                    descriptor: descriptor, photos: photos, notes: notes, arc: arc, reports: reports,
                    onPhoto: onPhoto, open: open)
            case .financials:
                ProjectFinancialsLens(reports: reports, open: open)
            }
            if let failure = reports.failure {
                InlineLoadFailure(message: failure) { await reports.refresh() }
            }
        }
        .task(id: row.id) {
            reports.attach(id: row.id, client: appModel.client)
            await reports.refresh()
        }
        .task(id: appModel.entityMutationRevision) {
            guard reports.loaded, appModel.entityMutationRevision > 0 else { return }
            await reports.refresh()
        }
    }

    private func open(_ ref: ReportPresentation.Ref?) {
        guard let ref, let key = EntityKey(rawValue: ref.entity) else {
            openRelations()
            return
        }
        appModel.navigator.push(.entityDetail(key, id: ref.id))
    }
}

/// The three project reports one Summary reads, kept together so both lenses share one load.
@MainActor @Observable
final class ProjectSummaryReports {
    private(set) var budget: ReportSlotModel?
    private(set) var contribution: ReportSlotModel?
    private(set) var analytics: ReportSlotModel?
    private(set) var loaded = false

    func attach(id: String, client: CubbyClient) {
        guard budget?.id != id else { return }
        budget = ReportSlotModel(slot: .projectBudget, id: id, service: client)
        contribution = ReportSlotModel(slot: .projectContribution, id: id, service: client)
        analytics = ReportSlotModel(slot: .projectAnalytics, id: id, service: client)
        loaded = false
    }

    func refresh() async {
        let models = [budget, contribution, analytics].compactMap { $0 }
        await withTaskGroup(of: Void.self) { group in
            for model in models {
                group.addTask { await model.refresh() }
            }
        }
        loaded = true
    }

    var failure: String? { budget?.failure ?? analytics?.failure }

    func figure(_ label: String) -> ReportPresentation.Figure? { budget?.presentation?.figure(label) }
    func chart(_ title: String) -> ReportPresentation.Chart? { analytics?.presentation?.chart(title) }
    var remainingFigure: SummaryFigure? {
        figure("Remaining").map {
            SummaryFigure(
                $0.label, value: $0.text, context: "After net spend", tone: $0.tone?.summaryTone,
                icon: .wallet)
        }
    }
    var subProjects: ReportPresentation.Table? { budget?.presentation?.table("Sub-projects") }
    var budgetNotes: [String] { budget?.presentation?.notes ?? [] }
    var isLoadingBudget: Bool {
        !loaded && budget?.presentation == nil && budget?.failure == nil
    }
    var funding: [SummarySplitSegment] {
        guard let report = contribution?.presentation else { return [] }
        let labels = ["Household initial exposure", "Unattributed funding"]
        return labels.enumerated().compactMap { index, label in
            guard let figure = report.figure(label), let value = figure.value, value > 0 else { return nil }
            let short = label.replacingOccurrences(of: " initial exposure", with: "")
                .replacingOccurrences(of: " initial funding", with: "")
                .replacingOccurrences(of: " funding", with: "")
            return SummarySplitSegment(
                short, value: value, valueText: figure.text,
                tone: label.hasPrefix("Unattributed") ? .neutral : .category(index))
        }
    }
}

// MARK: - Report

private struct ProjectReportLens: View {
    let descriptor: EntityDescriptor
    let photos: [SummaryPhoto]
    let notes: String?
    let arc: (start: Date, end: Date, milestones: [SummaryMilestone])?
    let reports: ProjectSummaryReports
    let onPhoto: (SummaryPhoto, Bool) -> Void
    let open: (ReportPresentation.Ref?) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
            CompactPhotoGridView(photos: photos, onSelect: onPhoto)
            moneyStrip
            if let notes { NarrativeBlockView(markdown: notes, title: "Story") }
            if let arc {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    CubbySectionHeader("Schedule", style: .editorial)
                    MilestoneArcView(
                        start: arc.start, end: arc.end, milestones: arc.milestones,
                        tint: descriptor.key.domain.color)
                }
            }
            if let vendors = reports.chart("By vendor") {
                StackedBreakdownView(title: "Net spend by vendor", rows: vendors.breakdownRows)
            }
            if let projects = reports.chart("By project"), projects.bars.count > 1 {
                StackedBreakdownView(
                    title: "Net spend by project", rows: projects.breakdownRows,
                    canOpen: { projects.record(for: $0) != nil }
                ) { row in
                    if let ref = projects.record(for: row) { open(ref) }
                }
            }
        }
    }

    @ViewBuilder private var moneyStrip: some View {
        if let actual = reports.figure("Actual") {
            let estimate = reports.figure("Estimate")
            HeroFigureStripView(
                hero: SummaryFigure(
                    "Spent", value: actual.text,
                    context: estimate.map { "of \($0.text) estimate" }, icon: actual.icon),
                secondary: [
                    estimate?.summaryFigure(icon: .target), reports.remainingFigure,
                    reports.figure("Committed")?.summaryFigure(icon: .receipt),
                ]
                .compactMap { $0 },
                split: reports.funding,
                splitCaption: reports.funding.isEmpty ? nil : "Funded")
        } else if reports.isLoadingBudget {
            LoadingIndicator(label: "Loading budget")
        } else {
            ForEach(reports.budgetNotes, id: \.self) { note in
                Text(note).font(.subheadline).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }
}

// MARK: - Financials

private struct ProjectFinancialsLens: View {
    let reports: ProjectSummaryReports
    let open: (ReportPresentation.Ref?) -> Void
    @State private var grouping: Grouping = .project
    @State private var basis: Basis = .actual

    enum Grouping: Hashable { case project, costType }
    enum Basis: Hashable { case actual, committed }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
            budgetStrip
            subProjects
            breakdown
            ForEach(reports.budgetNotes, id: \.self) { note in
                Text(note).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    @ViewBuilder private var budgetStrip: some View {
        if let actual = reports.figure("Actual") {
            let committed = reports.figure("Committed")
            let spent = (actual.value ?? 0) + (basis == .committed ? committed?.value ?? 0 : 0)
            ChoiceStrip(
                "Budget spend", selection: $basis,
                options: [(.actual, "Actual"), (.committed, "+ Committed")]
            )
            .fixedSize()
            HeroFigureStripView(
                hero: SummaryFigure(
                    basis == .committed ? "Actual + committed" : "Actual",
                    value: basis == .committed ? ValueFormat.currency(spent) : actual.text,
                    icon: basis == .committed ? .money : actual.icon),
                secondary: [
                    reports.figure("Estimate")?.summaryFigure(icon: .target), reports.remainingFigure,
                    reports.figure("Credits")?.summaryFigure(icon: .refund),
                ]
                .compactMap { $0 },
                split: basis == .committed
                    ? [
                        SummarySplitSegment(
                            "Actual", value: actual.value ?? 0, valueText: actual.text, tone: .positive),
                        committed.map {
                            SummarySplitSegment(
                                "Committed", value: $0.value ?? 0, valueText: $0.text, tone: .warning)
                        },
                    ].compactMap { $0 } : [])
        } else if reports.isLoadingBudget {
            LoadingIndicator(label: "Loading budget")
        }
    }

    @ViewBuilder private var breakdown: some View {
        if let chart = reports.chart(grouping == .project ? "By project" : "By cost type") {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader("Net spend breakdown", style: .editorial)
                Text("Actual and committed spend less credits, in either budget view.")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                ChoiceStrip(
                    "Group net spend", selection: $grouping,
                    options: [(.project, "By project"), (.costType, "By cost type")]
                )
                StackedBreakdownView(
                    rows: chart.breakdownRows, totalLabel: "Net spend",
                    totalText: reports.analytics?.presentation?.figure("Net")?.text,
                    canOpen: { chart.record(for: $0) != nil }
                ) { row in
                    if let ref = chart.record(for: row) { open(ref) }
                }
            }
        }
    }

    @ViewBuilder private var subProjects: some View {
        if let table = reports.subProjects, !table.rows.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader("Sub-projects", style: .editorial) {
                    Text("\(table.rows.count)").font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                ForEach(table.rows) { row in
                    Button {
                        open(row.ref)
                    } label: {
                        SubProjectRow(columns: table.columns, cells: row.cells, basis: basis)
                    }
                    .buttonStyle(.plain)
                    SheetCardDivider(inset: 0)
                }
            }
        }
    }
}

/// One sub-project's rollup: its name, then estimate, actual (+ committed) and remaining in mono.
private struct SubProjectRow: View {
    let columns: [String]
    let cells: [String]
    let basis: ProjectFinancialsLens.Basis

    private func cell(_ name: String) -> String? {
        columns.firstIndex(of: name).flatMap { $0 < cells.count ? cells[$0] : nil }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack {
                Text(cells.first ?? "").font(.subheadline).foregroundStyle(CubbyTokens.interaction)
                Spacer(minLength: CubbyTokens.Space.sm)
                Text(cell("Remaining") ?? "").font(.cubbyData)
            }
            HStack(spacing: CubbyTokens.Space.md) {
                metric("Estimate")
                metric("Actual")
                if basis == .committed { metric("Committed") }
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .frame(minHeight: CubbyTokens.hitTarget)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private func metric(_ name: String) -> some View {
        if let value = cell(name) {
            Text("\(name) \(value)")
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }
}

// MARK: - Report reading

extension ReportPresentation {
    /// The stats figure the server labelled `label`.
    func figure(_ label: String) -> Figure? {
        for case .stats(_, let figures) in blocks {
            if let figure = figures.first(where: { $0.label == label }) { return figure }
        }
        return nil
    }

    /// The chart the server titled `title`.
    func chart(_ title: String) -> Chart? {
        for case .chart(let chart) in blocks where chart.title == title { return chart }
        return nil
    }

    /// The table the server titled `title`.
    func table(_ title: String) -> Table? {
        for case .table(let table) in blocks where table.title == title { return table }
        return nil
    }

    /// The server's note sentences, in order.
    var notes: [String] {
        blocks.compactMap { block in
            if case .note(let text, _, _) = block { return text }
            return nil
        }
    }
}

private extension ReportPresentation.Figure {
    func summaryFigure(icon: CubbyIcon) -> SummaryFigure {
        SummaryFigure(label, value: text, tone: tone?.summaryTone, icon: icon)
    }
}

extension ReportPresentation.Tone {
    var summaryTone: SummaryTone {
        switch self {
        case .positive: .positive
        case .warning: .warning
        case .destructive: .destructive
        case .muted: .neutral
        }
    }
}

private extension ReportPresentation.Chart {
    /// Bars as breakdown rows, in the server's order, each on its own category hue.
    var breakdownRows: [SummaryBreakdownRow] {
        bars.enumerated().map { index, bar in
            SummaryBreakdownRow(
                id: breakdownID(for: bar, at: index), label: bar.label, value: bar.value, valueText: bar.text,
                tone: bar.tone?.summaryTone ?? .category(index))
        }
    }

    func record(for row: SummaryBreakdownRow) -> ReportPresentation.Ref? {
        bars.enumerated().first { index, bar in breakdownID(for: bar, at: index) == row.id }?.element.ref
    }

    private func breakdownID(for bar: ReportPresentation.Bar, at index: Int) -> String {
        guard let ref = bar.ref else { return "series:\(index)" }
        return "\(ref.entity):\(ref.id)"
    }
}

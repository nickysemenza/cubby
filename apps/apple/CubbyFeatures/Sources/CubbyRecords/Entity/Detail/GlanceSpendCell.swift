import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// The calendar month behind one spend bucket (`2026-11`).
enum SpendMonth {
    /// The month's first and last civil days, nil for a key that is not a month.
    nonisolated static func days(_ month: String) -> (first: String, last: String)? {
        let bytes = Array(month.utf8)
        guard bytes.count == 7, bytes[4] == UInt8(ascii: "-") else { return nil }
        let isDigit: (UInt8) -> Bool = { $0 >= UInt8(ascii: "0") && $0 <= UInt8(ascii: "9") }
        guard bytes.indices.allSatisfy({ $0 == 4 || isDigit(bytes[$0]) }),
            let year = Int(month.prefix(4)),
            let monthNumber = Int(month.suffix(2)),
            (1...12).contains(monthNumber)
        else { return nil }
        let leap =
            year.isMultiple(of: 4) && (!year.isMultiple(of: 100) || year.isMultiple(of: 400))
        let length =
            switch monthNumber {
            case 2: leap ? 29 : 28
            case 4, 6, 9, 11: 30
            default: 31
            }
        return ("\(month)-01", "\(month)-\(length)")
    }

    static func point(_ item: MonthlyExpenseSpendOutputItem) -> PeriodPoint {
        let amount = Double(item.cents) / 100
        return PeriodPoint(
            id: item.month,
            label: days(item.month).flatMap { DatePresentation.format(day: $0.first, as: .monthShortYear) }
                ?? item.month,
            value: amount, valueText: ValueFormat.currency(amount),
            suggestedCents: item.suggestedCents)
    }
}

/// Where a spend chart's bars lead: the record's Expenses dated in one month, or every Expense the
/// chart's view connects. Both are ordinary lists under the record's own declared filters.
private struct SpendSource {
    let source: EntityRef
    let viewKey: String

    var all: Route { .connectedRecords(source, viewKey: viewKey) }

    /// Nil unless the chart's view is a declared Expense relation whose list takes dates.
    func expenses(in month: String) -> Route? {
        guard let days = SpendMonth.days(month),
            case .range(let from, let to, _)? = EntityCatalog[.expense].filter("date")?.wire
        else { return nil }
        for section in EntityCatalog[source.entity].presentation.page.sections {
            guard case .relation(let spec) = section.body, spec.plan.target == .expense,
                "relation:\(spec.relation)" == viewKey
            else { continue }
            var filters = EntityFilterState([spec.plan.filterKey: [source.id]])
            if let subtree = spec.plan.subtree { filters.set(["false"], for: subtree) }
            filters.set([days.first], for: from)
            filters.set([days.last], for: to)
            return .entityList(.expense, filters: filters)
        }
        return nil
    }
}

/// A chart cell: twelve months of Expense spend as its total over a readable bar per month. A
/// pointer or drag reads a month; locking one offers that month's Expenses; the trailing button
/// opens the same series with its range, average and every month in words.
struct GlanceSpendCell: View {
    let label: String
    let source: EntityRef
    let viewKey: String
    /// The record page's own read of this chart, which its figures draw too.
    let shared: Shared
    @State private var selection = MarkSelection()
    @State private var showingTrend = false

    struct Shared {
        let points: [PeriodPoint]?
        /// Its failure is drawn by the section around the cell.
        let failed: Bool
        let reload: @MainActor () async -> Void
    }

    var body: some View {
        GlanceCell(label: label, icon: .money) {
            if let points = shared.points {
                GlanceFigure(figure: ValueFormat.currency(PeriodSeries.total(points)))
                if let note = PlotAdapter.suggestedNote(points) {
                    Text(note).font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                PeriodSeriesChart(points: points, mark: .bar, label: label, selection: $selection)
                    .frame(maxWidth: 240, alignment: .leading)
                footer(points)
            } else if !shared.failed {
                LoadingIndicator(label: "Loading \(label)")
            }
        }
        .accessibilityElement(children: .contain)
        // A1: monthly Expense spend changes only when an Expense or the record itself does.
        .reloadsForEntityChanges(of: [source.entity, .expense]) {
            if shared.points != nil || shared.failed { await shared.reload() }
        }
    }

    /// The reading and one action in a fixed place: the locked month's Expenses, or the full trend.
    private func footer(_ points: [PeriodPoint]) -> some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            PeriodReadout(points: points, selection: $selection, resting: SpendTrendView.average(points))
            if let month = points.first(where: { $0.id == selection.locked }),
                let route = SpendSource(source: source, viewKey: viewKey).expenses(in: month.id)
            {
                NavigationLink(value: route) { icon(.open) }
                    .help("Open Expenses dated \(month.label)")
                    .accessibilityLabel("Open Expenses dated \(month.label)")
            } else {
                Button {
                    showingTrend = true
                } label: {
                    icon(.trend)
                }
                .help("Show every month")
                .accessibilityLabel("Show every month of \(label)")
                .popover(isPresented: $showingTrend) {
                    SpendTrendPanel(
                        title: label, points: points,
                        source: SpendSource(source: source, viewKey: viewKey), selection: $selection
                    ) { showingTrend = false }
                }
            }
        }
        .buttonStyle(.plain)
        .frame(maxWidth: 240, alignment: .leading)
    }

    private func icon(_ symbol: CubbyIcon) -> some View {
        Image(symbol)
            .font(.caption)
            .foregroundStyle(CubbyTokens.interaction)
            .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
    }
}

/// The spend trend in its own popover (a sheet on iPhone), with its own Back.
private struct SpendTrendPanel: View {
    let title: String
    let points: [PeriodPoint]
    let source: SpendSource
    @Binding var selection: MarkSelection
    let onClose: () -> Void

    var body: some View {
        NavigationStack {
            SpendTrendView(
                title: title, points: points, source: source, selection: $selection, onClose: onClose
            )
            .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
        }
        #if os(macOS)
            .frame(minWidth: 340, idealWidth: 400, maxWidth: 520, minHeight: 320, idealHeight: 520)
        #else
            .frame(idealWidth: 400, idealHeight: 560)
            .presentationDetents([.medium, .large])
        #endif
        .presentationCompactAdaptation(.sheet)
        .restorePresentationColorScheme()
    }
}

/// Monthly spend over a chosen range: the range's total and average, its bars against that
/// average, then each month as a row that opens its Expenses.
private struct SpendTrendView: View {
    let title: String
    let points: [PeriodPoint]
    let source: SpendSource
    @Binding var selection: MarkSelection
    let onClose: () -> Void
    @State private var months = 12

    /// `$40.00 a month`. The last bucket is the month in progress, so it says so where shown full.
    static func average(_ points: [PeriodPoint]) -> String {
        PeriodSeries.average(points).map { "\(ValueFormat.currency($0)) a month" } ?? "No earlier month"
    }

    private var shown: [PeriodPoint] { Array(points.suffix(months)) }

    var body: some View {
        let shown = shown
        let average = PeriodSeries.average(shown)
        let domain = RankedBarRow.domain(shown.compactMap(\.value))
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                HStack {
                    Text(title).font(.headline)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Button(action: onClose) {
                        Image(.close)
                            .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    // Escape releases a locked month before it closes the trend.
                    .keyboardShortcut(selection.isLocked ? nil : .cancelAction)
                    .accessibilityLabel("Close")
                }
                ChoiceStrip(
                    "Range", selection: $months,
                    options: [3, 6, 12].filter { $0 <= points.count }.map { ($0, "\($0) months") })
                HStack(alignment: .firstTextBaseline) {
                    Text(ValueFormat.currency(PeriodSeries.total(shown)))
                        .font(.cubbyFigure)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Text(Self.average(shown)).font(.callout.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                if let note = PlotAdapter.suggestedNote(shown) {
                    Text(note).font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                SparkStrip(
                    points: shown,
                    mark: .bar,
                    label: title,
                    resting: "Dashed line is the average, this month so far included",
                    meta: PeriodSeries.peak(shown).map { "peak \($0.valueText)" },
                    selection: $selection,
                    reference: average.map {
                        PeriodReference(label: "Average", value: $0)
                    },
                    height: 120,
                    isPartialLastBucket: true
                )
                VStack(spacing: 0) {
                    ForEach(shown.reversed()) { point in
                        row(point, domain: domain)
                        Rectangle().fill(CubbyTokens.hairline).frame(height: CubbyTokens.hairlineWidth)
                    }
                }
                NavigationLink(value: source.all) {
                    Label("Open all connected Expenses", icon: .expense)
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
            }
            .padding(CubbyTokens.Space.md)
        }
    }

    @ViewBuilder private func row(_ point: PeriodPoint, domain: ClosedRange<Double>) -> some View {
        let bar = RankedBar(
            id: point.id, label: point.label, value: point.value ?? 0, valueText: point.valueText,
            color: (point.value ?? 0) < 0 ? CubbyTokens.graphiteSecondary : CubbyTokens.interaction)
        let route = source.expenses(in: point.id)
        Group {
            if let route {
                NavigationLink(value: route) { RankedBarRow(bar: bar, domain: domain, linked: true) }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens Expenses dated in this month")
            } else {
                RankedBarRow(bar: bar, domain: domain)
            }
        }
        .background(selection.active == point.id ? CubbyTokens.well : .clear)
        .onHover { selection.preview($0 ? point.id : nil) }
    }
}

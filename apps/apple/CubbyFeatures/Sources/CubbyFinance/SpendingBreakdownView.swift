import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Net spend by spending category, month by month: one `plot.query` of `expense.spending_net`
/// grouped by `spendingCategory` (the top six, the rest folded into Other). Stacked bars read a
/// month across every category; the donut reads the range's share of each. Each legend row opens
/// that category's Expenses for the locked month, or for the whole range.
package struct SpendingBreakdownView: View {
    package enum Display: Hashable { case bars, donut }

    @Environment(AppModel.self) private var appModel
    @State private var months = 6
    @State private var display = Display.bars
    @State private var frame: PlotFrame?
    @State private var unmatchedNote: String?
    @State private var failure: String?
    @State private var loading = false
    @State private var selection = MarkSelection()
    /// Each load's turn: a range change or refresh overtakes a slower earlier answer.
    @State private var generation = 0

    package init() {}

    /// A donut needs parts of one whole; a non-additive answer falls back to its own chart.
    private var mode: PlotChartMode {
        PlotChartMode.resolve(
            layout: display == .donut ? .donut : .breakdown, defaultChart: nil,
            additive: frame?.parts.allSatisfy(\.additive) ?? true)
    }

    package var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                ChoiceStrip(
                    "Range", selection: $months, options: [3, 6, 12].map { ($0, "\($0) months") })
                ChoiceStrip("Chart", selection: $display, options: [(.bars, "By month"), (.donut, "Share")])
                content
            }
            .padding(CubbyTokens.Space.lg)
            .frame(maxWidth: 760, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(CubbyTokens.canvas)
        .refreshControl { await load() }
        .navigationTitle("Spending")
        .cubbyScreen()
        .task(id: months) { await load() }
        .onChange(of: display) { selection.release() }
        // Linking a bank transaction can change the excluded total without editing an Expense.
        .task(id: appModel.entityMutationRevision) {
            guard frame != nil, appModel.entityMutationRevision > 0,
                !appModel.entityMutationKeys.isDisjoint(with: [.expense, .purchase, .financialTransaction])
            else { return }
            await load()
        }
    }

    @ViewBuilder private var content: some View {
        if let frame {
            SheetCard {
                PlotChart(
                    frame: frame, mode: mode, title: "Net spending by category", selection: $selection,
                    height: 180)
                if let unmatchedNote {
                    Text(unmatchedNote).font(.footnote).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if frame.lanes.isEmpty {
                    Text("No recorded expenses in this range.").font(.callout).foregroundStyle(.secondary)
                } else {
                    PlotLegend(frame: frame, mode: mode, selection: $selection) { lane, bucket in
                        PlotDrillLink(lane: lane, frame: frame, bucket: bucket)
                    }
                }
            }
            if let failure {
                InlineLoadFailure(message: failure, isRetrying: loading) { await load() }
            }
            if frame.lanes.contains(where: { $0.drill?.supportsPivot == true }) {
                OpenOnWebButton(
                    target: .route(path: "/finance/spending"), label: "Open spending pivot on web"
                )
                .font(.callout)
            }
        } else if let failure {
            InlineLoadFailure(message: failure, isRetrying: loading) { await load() }
        } else {
            LoadingIndicator(label: "Loading spending")
        }
    }

    private func load() async {
        guard let window = PlotAdapter.monthWindow(endingOn: HouseholdDay.string(for: .now), months: months)
        else { return }
        generation += 1
        let current = generation
        loading = true
        defer {
            if current == generation { loading = false }
        }
        do {
            let output = try await appModel.client.plotQuery(
                PlotQueryInput(
                    dateFrom: window.from, dateTo: window.to, granularity: .month,
                    includeUnmatchedSpending: true,
                    series: [
                        PlotSeriesRequest(
                            metric: .expenseSpendingNet, groupBy: .value(.spendingCategory), topN: 6)
                    ]))
            try Task.checkCancellation()
            guard current == generation else { return }
            frame = PlotAdapter.frame(output)
            unmatchedNote = PlotAdapter.unmatchedSpendingNote(output)
            selection.prune(to: mode.readsBuckets ? frame?.bucketIDs ?? [] : frame?.lanes.map(\.id) ?? [])
            failure = nil
        } catch {
            guard !error.isCancellation, current == generation else { return }
            Diagnostics.report(error, context: "finance.spending.breakdown")
            failure = error.userMessage
        }
    }
}

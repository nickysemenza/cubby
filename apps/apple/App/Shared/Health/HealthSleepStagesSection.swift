import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import Observation
import SwiftUI

/// Shared generation-guarded `plot.catalog` + `plot.query` loader for Health archive charts.
@MainActor
final class HealthPlotLoader {
    private var generation = 0

    enum Outcome {
        case stale
        case unavailable(healthAuthorized: Bool)
        case loaded(PlotQueryOutput)
        case failed(message: String?)
    }

    func invalidate() {
        generation += 1
    }

    func load(
        member: LedgerPartyShortcode?,
        client: CubbyClient,
        forceRefreshCatalog: Bool,
        diagnosticContext: String,
        request: (PlotCatalogOutput) -> PlotQueryInput?
    ) async -> Outcome {
        generation += 1
        let current = generation
        do {
            let catalog = try await client.cachedPlotCatalog(
                PlotCatalogInput(member: member), forceRefresh: forceRefreshCatalog)
            try Task.checkCancellation()
            guard current == generation else { return .stale }
            guard let query = request(catalog) else {
                return .unavailable(healthAuthorized: catalog.healthAuthorized)
            }
            let output = try await client.plotQuery(query)
            try Task.checkCancellation()
            guard current == generation else { return .stale }
            return .loaded(output)
        } catch {
            guard !error.isCancellation, current == generation else { return .stale }
            let message = HealthPresentation.chartFailureMessage(for: error)
            if message != nil {
                Diagnostics.report(error, context: diagnosticContext)
            }
            return .failed(message: message)
        }
    }
}

/// The archive's sleep-stage nights. It asks `plot.catalog` first and keeps no frame unless that
/// member's Health is readable, so a refused or unconnected member never sees a broken chart.
/// A failed load drops the last nights too: they may be another range's, or no longer readable.
@MainActor
@Observable
final class HealthSleepStagesModel {
    var nights = 14
    var selection = MarkSelection()
    private(set) var frame: PlotFrame?
    private(set) var failure: String?
    private(set) var hasObservedNights = false
    private let loader = HealthPlotLoader()

    /// Time awake draws under the zero line, as on web, and never joins the night's total.
    static let belowZeroStages: Set<String> = ["awake"]

    /// The stages query for `member` over `nights` ending `today`.
    static func request(member: LedgerPartyShortcode?, nights: Int, today: String) -> PlotQueryInput? {
        guard let window = PlotAdapter.window(endingOn: today, days: nights) else { return nil }
        return PlotQueryInput(
            dateFrom: window.from, dateTo: window.to, granularity: .day,
            series: [
                PlotSeriesRequest(
                    metric: .healthSleepStages, groupBy: .value(.sleepStage), filters: .init(member: member))
            ])
    }

    /// A frame that recorded at least one night.
    static func hasNights(_ frame: PlotFrame) -> Bool {
        frame.parts.contains { lane in lane.points.contains { ($0.value ?? 0) > 0 } }
    }

    /// `member` nil reads the signed-in member, as `health.status` does.
    func load(
        member: LedgerPartyShortcode?, client: CubbyClient, forceRefreshCatalog: Bool = false,
        now: Date = .now
    ) async {
        let outcome = await loader.load(
            member: member,
            client: client,
            forceRefreshCatalog: forceRefreshCatalog,
            diagnosticContext: "health.sleep-stages"
        ) { catalog in
            guard catalog.healthAuthorized, catalog.metrics.contains(where: { $0.id == .healthSleepStages })
            else {
                return nil
            }
            return Self.request(member: member, nights: nights, today: HouseholdDay.string(for: now))
        }
        switch outcome {
        case .stale:
            return
        case .unavailable:
            frame = nil
            failure = nil
            hasObservedNights = false
            selection.release()
        case .loaded(let output):
            let loaded = PlotAdapter.frame(output, negativeKeys: Self.belowZeroStages)
            frame = loaded
            if Self.hasNights(loaded) { hasObservedNights = true }
            failure = nil
        case .failed(let message):
            frame = nil
            selection.release()
            failure = message
            if message == nil {
                hasObservedNights = false
            }
        }
    }

    /// A new member starts clean.
    func reset() {
        loader.invalidate()
        frame = nil
        failure = nil
        hasObservedNights = false
        selection.release()
    }
}

/// Measured sleep stages per night as one stacked chart: Deep, REM, Core and Awake in their
/// semantic tones (`PlotSeriesStyle`), read night by night with `markReading`. Nothing draws until
/// a readable member has a recorded night.
struct HealthSleepStagesSection: View {
    let member: LedgerPartyShortcode?
    @Bindable var model: HealthSleepStagesModel
    @Environment(AppModel.self) private var appModel

    var body: some View {
        let frame = model.frame.flatMap { HealthSleepStagesModel.hasNights($0) ? $0 : nil }
        // A failed load keeps the range and a retry on screen, never the last nights.
        if frame != nil || model.hasObservedNights || model.failure != nil {
            HealthChartSection(
                title: "Sleep stages",
                footer: """
                    Hours per night from Apple Health, with time awake below the line. \
                    Drag across the chart to read a night; tap to keep it.
                    """,
                failure: model.failure,
                retry: { await model.load(member: member, client: appModel.client) }
            ) {
                ChoiceStrip(
                    "Range", selection: $model.nights, options: [(14, "14 nights"), (30, "30 nights")])
                if let frame {
                    PlotChart(
                        frame: frame, mode: .stackedBar, title: "Sleep stages",
                        selection: $model.selection,
                        height: 140)
                    PlotLegend(frame: frame, mode: .stackedBar, selection: $model.selection) { _, _ in
                        EmptyView()
                    }
                } else if model.frame != nil {
                    Text("No sleep stage readings in this window.")
                        .font(.callout)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            .onChange(of: model.nights) {
                Task { await model.load(member: member, client: appModel.client) }
            }
        }
    }
}

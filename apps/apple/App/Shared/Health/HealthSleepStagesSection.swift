import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import Observation
import SwiftUI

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
    private var generation = 0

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

    /// What a failed load says: nothing for a refusal (the member's Health is no longer readable,
    /// so the section hides as a revoked catalog does), else a retryable message.
    static func failureMessage(for error: any Error) -> String? {
        (error as? CubbyAPIError)?.status == 403 ? nil : error.userMessage
    }

    /// `member` nil reads the signed-in member, as `health.status` does.
    func load(
        member: LedgerPartyShortcode?, client: CubbyClient, forceRefreshCatalog: Bool = false,
        now: Date = .now
    ) async {
        generation += 1
        let current = generation
        do {
            let catalog = try await client.cachedPlotCatalog(
                PlotCatalogInput(member: member), forceRefresh: forceRefreshCatalog)
            try Task.checkCancellation()
            guard current == generation else { return }
            guard catalog.healthAuthorized, catalog.metrics.contains(where: { $0.id == .healthSleepStages }),
                let request = Self.request(
                    member: member, nights: nights, today: HouseholdDay.string(for: now))
            else {
                frame = nil
                failure = nil
                hasObservedNights = false
                selection.release()
                return
            }
            let output = try await client.plotQuery(request)
            try Task.checkCancellation()
            guard current == generation else { return }
            let loaded = PlotAdapter.frame(output, negativeKeys: Self.belowZeroStages)
            frame = loaded
            if Self.hasNights(loaded) { hasObservedNights = true }
            failure = nil
        } catch {
            guard !error.isCancellation, current == generation else { return }
            frame = nil
            selection.release()
            failure = Self.failureMessage(for: error)
            if failure != nil {
                Diagnostics.report(error, context: "health.sleep-stages")
            } else {
                hasObservedNights = false
            }
        }
    }

    /// A new member starts clean.
    func reset() {
        generation += 1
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
            Section {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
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
                .sunroomRowOnPhone()
                if let failure = model.failure {
                    InlineLoadFailure(message: failure) {
                        await model.load(member: member, client: appModel.client)
                    }
                    .sunroomRowOnPhone()
                }
            } header: {
                Text("Sleep stages")
            } footer: {
                Text(
                    "Hours per night from Apple Health, with time awake below the line. Drag across the chart to read a night; tap to keep it."
                )
            }
            .onChange(of: model.nights) {
                Task { await model.load(member: member, client: appModel.client) }
            }
        }
    }
}

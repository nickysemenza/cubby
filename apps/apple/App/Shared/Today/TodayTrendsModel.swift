import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import Foundation
import Observation

/// Today's trend strip: the last 30 days of a few household series on one shared daily spine,
/// read in one `plot.query`. Health joins only after `plot.catalog` says the member may read it,
/// so a household without Health access never sees an empty or refused sleep row.
@MainActor
@Observable
final class TodayTrendsModel {
    static let days = 30

    /// In strip order. A metric the catalog does not offer this member is left out.
    static let metrics: [PlotMetricId] = [
        .expenseSpendingNet, .healthSleepDuration, .shipmentCount, .aiChargedCost,
    ]

    private(set) var state: TodaySectionState<PlotFrame> = .loading
    private(set) var isLoading = false
    private(set) var refreshError: String?
    /// The catalog's short names (`Net spend`), keyed by metric.
    private(set) var shortLabels: [PlotMetricId: String] = [:]

    private let client: CubbyClient
    private var catalog: PlotCatalogOutput?
    private var generation = 0

    init(client: CubbyClient) {
        self.client = client
    }

    /// The query for `today`, from what the catalog allows; nil when it allows none of the strip.
    static func request(catalog: PlotCatalogOutput, today: String) -> PlotQueryInput? {
        let offered = Set(catalog.metrics.map(\.id))
        let metrics = metrics.filter { metric in
            guard offered.contains(metric) else { return false }
            let requiresHealth = catalog.metrics.first { $0.id == metric }?.requiresHealthAccess ?? false
            return !requiresHealth || catalog.healthAuthorized
        }
        guard !metrics.isEmpty, let window = PlotAdapter.window(endingOn: today, days: days) else {
            return nil
        }
        return PlotQueryInput(
            dateFrom: window.from, dateTo: window.to, granularity: .day, compare: .previousPeriod,
            series: metrics.map { PlotSeriesRequest(seriesKey: $0.rawValue, metric: $0) })
    }

    /// Lanes worth a row: a series that observed nothing in the window (a gap policy with no
    /// readings) says nothing a sentence would not.
    static func rows(_ frame: PlotFrame) -> [PlotLane] {
        frame.lanes.filter { lane in lane.points.contains { $0.value != nil } }
    }

    /// `reloadCatalog` re-reads Health access (scene activation, pull to refresh); a minute pulse
    /// reuses the last answer.
    func refresh(reloadCatalog: Bool = false, now: Date = .now) async {
        generation += 1
        let current = generation
        isLoading = true
        refreshError = nil
        defer {
            if current == generation { isLoading = false }
        }
        do {
            let catalog: PlotCatalogOutput
            if let cached = self.catalog, !reloadCatalog {
                catalog = cached
            } else {
                catalog = try await client.plotCatalog(HealthScope())
            }
            try Task.checkCancellation()
            guard current == generation else { return }
            self.catalog = catalog
            shortLabels = Dictionary(
                catalog.metrics.map { ($0.id, $0.shortLabel) }, uniquingKeysWith: { first, _ in first })
            guard let request = Self.request(catalog: catalog, today: HouseholdDay.string(for: now)) else {
                state = .loaded(PlotFrame(dateFrom: "", dateTo: "", buckets: [], lanes: []))
                return
            }
            let output = try await client.plotQuery(request)
            try Task.checkCancellation()
            guard current == generation else { return }
            state = .loaded(PlotAdapter.frame(output))
        } catch  where error.isCancellation {
            return
        } catch {
            guard current == generation else { return }
            let message = error.userMessage
            if case .loaded = state {
                refreshError = message
            } else {
                state = .failed(message)
            }
            Diagnostics.report(error, context: "today.trends")
        }
    }
}

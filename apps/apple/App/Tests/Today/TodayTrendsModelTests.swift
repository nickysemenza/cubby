import CubbyDesignSystem
import CubbyKit
import Foundation
import Testing

@testable import Cubby

/// Synthetic catalogs only: the strip's Health gate and its one query.
@Suite("Today trends")
struct TodayTrendsModelTests {
    private static func metric(_ id: String, health: Bool) -> String {
        """
        {
          "id": "\(id)", "source": "\(health ? "health" : "expense")", "label": "L", "shortLabel": "S",
          "domain": "\(health ? "health" : "finance")", "description": "", "unit": "count",
          "missingPolicy": "zero", "defaultAggregation": "sum", "defaultChart": "bar", "additive": true,
          "countNoun": ["item", "items"],
          "supportedGranularities": ["day"], "supportedGroupBys": [], "supportedFilters": [],
          "requiresHealthAccess": \(health), "supportsCompare": true
        }
        """
    }

    private static func catalog(healthAuthorized: Bool, metrics: [(String, Bool)]) throws -> PlotCatalogOutput
    {
        let items = metrics.map { metric($0.0, health: $0.1) }.joined(separator: ",")
        let json = #"{"metrics": [\#(items)], "presets": [], "healthAuthorized": \#(healthAuthorized)}"#
        return try JSONDecoder().decode(PlotCatalogOutput.self, from: Data(json.utf8))
    }

    private static let all: [(String, Bool)] = [
        ("expense.spending_net", false), ("health.sleep_duration", true), ("shipment.count", false),
        ("ai.charged_cost", false),
    ]

    @Test func oneDailyQueryOverThirtyDaysWithThePriorPeriod() throws {
        let request = try #require(
            TodayTrendsModel.request(
                catalog: try Self.catalog(healthAuthorized: true, metrics: Self.all), today: "2026-12-17"))
        #expect(request.dateFrom == "2026-11-18")
        #expect(request.dateTo == "2026-12-17")
        #expect(request.granularity == .day)
        #expect(request.compare == .previousPeriod)
        #expect(
            request.series.map(\.metric) == [
                .expenseSpendingNet, .healthSleepDuration, .shipmentCount, .aiChargedCost,
            ])
    }

    @Test func healthStaysOutUntilTheCatalogAuthorizesIt() throws {
        // A catalog may still list a Health metric; authorization is what gates it.
        let denied = try #require(
            TodayTrendsModel.request(
                catalog: try Self.catalog(healthAuthorized: false, metrics: Self.all), today: "2026-12-17"))
        #expect(!denied.series.contains { $0.metric == .healthSleepDuration })
        #expect(denied.series.count == 3)
    }

    @Test func metricsTheCatalogDoesNotOfferAreLeftOut() throws {
        let catalog = try Self.catalog(healthAuthorized: true, metrics: [("shipment.count", false)])
        let request = try #require(TodayTrendsModel.request(catalog: catalog, today: "2026-12-17"))
        #expect(request.series.map(\.metric) == [.shipmentCount])
        #expect(
            TodayTrendsModel.request(
                catalog: try Self.catalog(healthAuthorized: true, metrics: []), today: "2026-12-17") == nil)
    }

    @Test func sleepStagesQueryTheReadMembersNightsByStage() throws {
        let request = try #require(
            HealthSleepStagesModel.request(member: "LP-AAAA", nights: 14, today: "2026-12-17"))
        #expect(request.dateFrom == "2026-12-04")
        #expect(request.series.first?.metric == .healthSleepStages)
        #expect(request.series.first?.filters?.member == "LP-AAAA")
        if case .value(let groupBy)? = request.series.first?.groupBy {
            #expect(groupBy == .sleepStage)
        } else {
            Issue.record("Sleep stages must group by stage")
        }
    }

    @Test func aRefusedSleepStagesLoadHidesWhileOtherFailuresOfferARetry() {
        let refused = CubbyAPIError(status: 403, operationID: "plot.query", detail: nil)
        #expect(HealthPresentation.chartFailureMessage(for: refused) == nil)
        let failed = CubbyAPIError(status: 500, operationID: "plot.query", detail: nil)
        #expect(HealthPresentation.chartFailureMessage(for: failed) != nil)
        #expect(HealthSleepStagesModel.belowZeroStages == ["awake"])
    }

    @Test func rowsWithNothingObservedAreDropped() {
        func lane(_ id: String, _ values: [Double?]) -> PlotLane {
            PlotLane(
                id: id, label: id, metric: .healthSleepDuration, role: .named,
                style: PlotSeriesStyle(ink: .category(0)),
                unit: .hours, additive: false, aggregation: .avg,
                points: values.enumerated().map {
                    PeriodPoint(id: "\($0.offset)", label: "", value: $0.element, valueText: "")
                },
                countNoun: PlotCountNoun(singular: "night", plural: "nights"))
        }
        let frame = PlotFrame(
            dateFrom: "", dateTo: "", buckets: [],
            lanes: [lane("empty", [nil, nil]), lane("zero", [0, nil])])
        #expect(TodayTrendsModel.rows(frame).map(\.id) == ["zero"])
    }
}

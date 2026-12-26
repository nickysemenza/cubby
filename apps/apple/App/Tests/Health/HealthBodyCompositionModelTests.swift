import CubbyDesignSystem
import CubbyKit
import Foundation
import Testing

@testable import Cubby

/// Synthetic catalogs only: the body composition section's Health gate, range mapping, and lane order.
@Suite("Health body composition")
struct HealthBodyCompositionModelTests {
    private static func metric(_ id: String, unit: String) -> String {
        """
        {
          "id": "\(id)", "source": "health", "label": "L", "shortLabel": "S",
          "domain": "health", "description": "", "unit": "\(unit)",
          "missingPolicy": "gap", "defaultAggregation": "avg", "defaultChart": "line", "additive": false,
          "countNoun": ["reading", "readings"],
          "supportedGranularities": ["day", "week", "month"], "supportedGroupBys": [], "supportedFilters": ["member"],
          "requiresHealthAccess": true, "supportsCompare": true
        }
        """
    }

    private static func catalog(healthAuthorized: Bool, metrics: [(String, String)]) throws
        -> PlotCatalogOutput
    {
        let items = metrics.map { metric($0.0, unit: $0.1) }.joined(separator: ",")
        let json = #"{"metrics": [\#(items)], "presets": [], "healthAuthorized": \#(healthAuthorized)}"#
        return try JSONDecoder().decode(PlotCatalogOutput.self, from: Data(json.utf8))
    }

    private static let allMetrics: [(String, String)] = [
        ("coaching.scale_weight", "pounds"),
        ("health.lean_body_mass", "pounds"),
        ("health.body_fat", "percent"),
        ("health.bmi", "bmi"),
    ]

    @Test func oneYearQueriesWeeklyWithPreviousPeriodAndMemberFilter() throws {
        let request = try #require(
            HealthBodyCompositionModel.request(
                catalog: try Self.catalog(healthAuthorized: true, metrics: Self.allMetrics),
                member: "LP-AAAA",
                range: .oneYear,
                today: "2026-12-26"
            )
        )
        #expect(request.dateFrom == "2025-12-27")
        #expect(request.dateTo == "2026-12-26")
        #expect(request.granularity == .week)
        #expect(request.compare == .previousPeriod)
        #expect(request.trimLeadingEmpty == nil)
        #expect(
            request.series.map(\.metric) == [
                .coachingScaleWeight,
                .healthLeanBodyMass,
                .healthBodyFat,
                .healthBmi,
            ]
        )
        #expect(request.series.allSatisfy { $0.filters?.member == "LP-AAAA" })
    }

    @Test func allRangeQueriesMonthlyWithLeadingTrimAndNoComparison() throws {
        let request = try #require(
            HealthBodyCompositionModel.request(
                catalog: try Self.catalog(healthAuthorized: true, metrics: Self.allMetrics),
                member: nil,
                range: .all,
                today: "2026-12-26"
            )
        )
        #expect(request.granularity == .month)
        #expect(request.compare == PlotCompareMode.none)
        #expect(request.trimLeadingEmpty == true)
    }

    @Test func unauthorizedCatalogProducesNoRequest() throws {
        let catalog = try Self.catalog(healthAuthorized: false, metrics: Self.allMetrics)
        #expect(
            HealthBodyCompositionModel.request(
                catalog: catalog, member: "LP-AAAA", range: .oneYear, today: "2026-12-26") == nil
        )
    }

    @Test func lanesFollowCanonicalOrderAndDropEmptySeries() {
        func lane(_ metric: PlotMetricId, _ unit: PlotUnit, _ values: [Double?]) -> PlotLane {
            PlotLane(
                id: metric.rawValue,
                label: metric.rawValue,
                metric: metric,
                role: .named,
                style: PlotSeriesStyle(ink: .category(0)),
                unit: unit,
                additive: false,
                aggregation: .avg,
                points: values.enumerated().map {
                    PeriodPoint(id: "\($0.offset)", label: "", value: $0.element, valueText: "")
                },
                countNoun: PlotCountNoun(singular: "reading", plural: "readings")
            )
        }
        let frame = PlotFrame(
            dateFrom: "2026-01-01",
            dateTo: "2026-01-14",
            buckets: [],
            lanes: [
                lane(.healthBmi, .bmi, [23.4, nil]),
                lane(.healthBodyFat, .percent, [nil, nil]),
                lane(.coachingScaleWeight, .pounds, [164.0, 163.5]),
                lane(.healthLeanBodyMass, .pounds, [136.3, nil]),
            ]
        )
        #expect(
            HealthBodyCompositionModel.lanes(frame).map(\.metric) == [
                .coachingScaleWeight,
                .healthLeanBodyMass,
                .healthBmi,
            ]
        )
    }

    @Test func refusalHidesWhileOtherErrorsOfferRetry() {
        let refused = CubbyAPIError(status: 403, operationID: "plot.query", detail: nil)
        #expect(HealthBodyCompositionModel.failureMessage(for: refused) == nil)
        let failed = CubbyAPIError(status: 500, operationID: "plot.query", detail: nil)
        #expect(HealthBodyCompositionModel.failureMessage(for: failed) != nil)
    }
}

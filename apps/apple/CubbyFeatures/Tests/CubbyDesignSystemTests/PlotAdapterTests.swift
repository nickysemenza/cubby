import CubbyKitCore
import Foundation
import Testing

@testable import CubbyDesignSystem

/// Synthetic `plot.query` answers only: no household values.
@Suite("Plot adapter")
struct PlotAdapterTests {
    private static let output = """
        {
          "dateFrom": "2026-10-01", "dateTo": "2026-12-17", "granularity": "month",
          "compare": "previous_period",
          "compareRange": { "dateFrom": "2026-07-01", "dateTo": "2026-09-30" },
          "buckets": [
            { "key": "2026-10", "label": "Oct 2026", "start": "2026-10-01", "end": "2026-10-31", "isPartial": false },
            { "key": "2026-11", "label": "Nov 2026", "start": "2026-11-01", "end": "2026-11-30", "isPartial": false },
            { "key": "2026-12", "label": "Dec 2026", "start": "2026-12-01", "end": "2026-12-17", "isPartial": true }
          ],
          "series": [
            {
              "id": "s-a", "requestId": "r0", "metric": "expense.spending_net", "label": "Category A",
              "unit": "currency_cents", "missingPolicy": "zero", "aggregation": "sum", "role": "named",
              "rank": 1, "additive": true, "countNoun": ["expense", "expenses"],
              "semanticTone": null, "breakdownKey": "SPC-AAAA", "breakdownLabel": "Category A", "emoji": null,
              "values": [12000, 0, 4550], "compareValues": [10000, 10000, 10000],
              "total": 16550, "compareTotal": 30000, "count": 7,
              "drill": {
                "entity": "expense",
                "filters": [{ "id": "spendingCategoryId", "value": ["SPC-AAAA"] }],
                "supportsPivot": true, "pivotGroupBy": "spendingCategoryId", "dateFilterId": "date"
              }
            },
            {
              "id": "s-gap", "requestId": "r0", "metric": "expense.spending_net", "label": "Unclassified",
              "unit": "currency_cents", "missingPolicy": "zero", "aggregation": "sum", "role": "unresolved",
              "rank": 2, "additive": true, "countNoun": ["expense", "expenses"],
              "semanticTone": null, "breakdownKey": null, "breakdownLabel": null, "emoji": null,
              "values": [500, null, 250], "compareValues": null, "total": 750, "compareTotal": null,
              "count": null, "drill": null
            },
            {
              "id": "s-sleep", "requestId": "r1", "metric": "health.sleep_duration", "label": "Sleep",
              "unit": "hours", "missingPolicy": "gap", "aggregation": "avg", "role": "named",
              "rank": 0, "additive": false, "countNoun": ["night", "nights"],
              "semanticTone": "sleep_core", "breakdownKey": null, "breakdownLabel": null, "emoji": null,
              "values": [7.5, null, 6.5], "compareValues": [7, 7, 7], "total": null, "compareTotal": null,
              "count": null, "drill": null
            }
          ],
          "warnings": []
        }
        """

    private func frame() throws -> PlotFrame {
        PlotAdapter.frame(try JSONDecoder().decode(PlotQueryOutput.self, from: Data(Self.output.utf8)))
    }

    /// One synthetic sleep-stage series over two nights.
    private static func stage(_ key: String, tone: String, aggregation: String, _ values: [Double]) -> String
    {
        """
        {
          "id": "s-\(key)", "requestId": "r0", "metric": "health.sleep_stages", "label": "\(key)",
          "unit": "hours", "missingPolicy": "gap", "aggregation": "\(aggregation)", "role": "named",
          "rank": 0, "additive": true, "countNoun": ["night", "nights"],
          "semanticTone": "\(tone)", "breakdownKey": "\(key)", "breakdownLabel": "\(key)", "emoji": null,
          "values": [\(values.map { "\($0)" }.joined(separator: ","))], "compareValues": null,
          "total": null, "compareTotal": null, "count": null, "drill": null
        }
        """
    }

    /// Deep, core and awake hours per night, the shape `health.sleep_stages` answers in.
    private func sleepFrame(aggregation: String = "avg") throws -> PlotFrame {
        let series = [
            Self.stage("deep", tone: "sleep_deep", aggregation: aggregation, [1, 1.5]),
            Self.stage("core", tone: "sleep_core", aggregation: aggregation, [4, 4.5]),
            Self.stage("awake", tone: "sleep_awake", aggregation: aggregation, [0.5, 0.25]),
        ].joined(separator: ",")
        let json = """
            {
              "dateFrom": "2026-12-16", "dateTo": "2026-12-17", "granularity": "day", "compare": "none",
              "compareRange": null,
              "buckets": [
                { "key": "2026-12-16", "label": "Dec 16", "start": "2026-12-16", "end": "2026-12-16", "isPartial": false },
                { "key": "2026-12-17", "label": "Dec 17", "start": "2026-12-17", "end": "2026-12-17", "isPartial": false }
              ],
              "series": [\(series)],
              "warnings": []
            }
            """
        return PlotAdapter.frame(
            try JSONDecoder().decode(PlotQueryOutput.self, from: Data(json.utf8)), negativeKeys: ["awake"])
    }

    @Test func unmatchedBankAmountsStayOutsideTheChartUntilReconciled() throws {
        var output = try JSONDecoder().decode(PlotQueryOutput.self, from: Data(Self.output.utf8))
        let original = PlotAdapter.frame(output)
        #expect(PlotAdapter.unmatchedSpendingNote(output) == nil)
        for (count, cents, expected) in [
            (1, -215, "1 unmatched bank transaction · −$2.15 net · excluded from spending"),
            (2, 0, "2 unmatched bank transactions · $0 net · excluded from spending"),
            (0, 0, nil),
        ] {
            let json = #"{"count":\#(count),"netCents":\#(cents)}"#
            output.unmatchedSpending = try JSONDecoder().decode(
                PlotQueryOutputUnmatchedSpending.self, from: Data(json.utf8))
            #expect(PlotAdapter.unmatchedSpendingNote(output) == expected)
            #expect(PlotAdapter.frame(output) == original)
        }
    }

    @Test func aCategoryLaneSaysHowMuchOfItsTotalIsSuggested() throws {
        #expect(try frame().lanes.allSatisfy { PlotAdapter.suggestedNote($0) == nil })
        for (cents, expected) in [
            (6600, "includes $66 suggested"), (0, "includes suggested spending"),
        ] {
            let json = Self.output.replacingOccurrences(
                of: #""compareTotal": 30000,"#,
                with: #""compareTotal": 30000, "meta": {"suggestedCents": \#(cents)},"#)
            let lane = try #require(
                PlotAdapter.frame(try JSONDecoder().decode(PlotQueryOutput.self, from: Data(json.utf8)))
                    .lanes.first)
            #expect(PlotAdapter.suggestedNote(lane) == expected)
            #expect(PlotAdapter.suggestedNote(lane, readsBucket: true) == "window \(expected)")
        }
    }

    @Test func aTotalOverMonthsAddsOnlyTheMonthsThatHoldSuggestions() {
        let points = { (suggested: [Int?]) in
            suggested.enumerated().map {
                PeriodPoint(
                    id: "\($0.offset)", label: "", value: 1, valueText: "", suggestedCents: $0.element)
            }
        }
        #expect(PlotAdapter.suggestedNote(points([nil, nil])) == nil)
        #expect(PlotAdapter.suggestedNote(points([nil, 2500, 4100])) == "includes $66 suggested")
        #expect(PlotAdapter.suggestedNote(points([500, -500])) == "includes suggested spending")
    }

    @Test func lanesKeepTheirBucketsStyleAndPartialTail() throws {
        let frame = try frame()
        #expect(frame.bucketIDs == ["2026-10", "2026-11", "2026-12"])
        let spend = try #require(frame.lanes.first)
        #expect(spend.points.map(\.value) == [12000, 0, 4550])
        #expect(spend.points.map(\.valueText) == ["$120", "$0", "$45.50"])
        #expect(spend.comparePoints?.count == 3)
        #expect(spend.style == PlotSeriesStyle(ink: .category(1)))
        #expect(spend.isPartialLast)
        #expect(spend.countNoun(1) == "expense" && spend.countNoun(2) == "expenses")
        #expect(frame.lanes[1].style.pattern == .hatch)
        #expect(frame.lanes[2].style == PlotSeriesStyle(ink: .category(0)))
        #expect(frame.label(frame.buckets[2]) == "Dec 2026 · so far")
        #expect(frame.label(frame.buckets[0]) == "Oct 2026")
    }

    @Test func aGapStaysAGapAndZeroStaysZero() throws {
        let frame = try frame()
        #expect(frame.lanes[1].points[1].value == nil)
        #expect(frame.lanes[1].points[1].valueText == "—")
    }

    @Test func purchasedWeightKeepsMissingTotalsAndFormatsKnownPounds() throws {
        var output = try JSONDecoder().decode(PlotQueryOutput.self, from: Data(Self.output.utf8))
        var lane = try #require(output.series.first)
        lane.metric = .expensePurchasedWeight
        lane.unit = .pounds
        lane.values = [nil, nil, nil]
        lane.total = nil
        lane.compareValues = [nil, nil, nil]
        lane.compareTotal = nil
        output.series = [lane]

        let missing = try #require(PlotAdapter.frame(output).lanes.first)
        #expect(missing.figure == nil)
        #expect(missing.compareFigure == nil)
        #expect(missing.points.map(\.valueText) == ["—", "—", "—"])

        var second = lane
        second.id = "s-other-weight"
        output.series.append(second)
        #expect(PlotAdapter.frame(output).summary == "2 series")

        lane.values = [2.5, nil, 0]
        lane.total = 2.5
        output.series = [lane]
        let known = try #require(PlotAdapter.frame(output).lanes.first)
        #expect(known.figureText == "2.5 lb")
        #expect(known.points.map(\.valueText) == ["2.5 lb", "—", "0 lb"])

        lane.metric = .expensePurchasedWeightUnknownCount
        lane.unit = .count
        lane.aggregation = .count
        lane.values = [0, 2, 0]
        lane.total = 2
        output.series = [lane]
        #expect(PlotAdapter.frame(output).lanes.first?.figureText == "2")
    }

    @Test func figuresTotalAdditiveSeriesAndAverageObservations() throws {
        let frame = try frame()
        #expect(frame.lanes[0].figure == 16550)
        #expect(frame.lanes[0].compareFigure == 30000)
        // Two observed nights of three: the mean ignores the gap.
        #expect(frame.lanes[2].figure == 7)
        #expect(frame.lanes[2].figureText == "7h")
        #expect(frame.lanes[0].aggregation == .sum && frame.lanes[0].sums)
        #expect(frame.lanes[2].aggregation == .avg && !frame.lanes[2].sums)
    }

    @Test func onlySummedAdditivePartsInOneUnitAddAcrossLanes() throws {
        let frame = try frame()
        // Money and averaged hours share no total.
        #expect(!frame.sumsParts)
        #expect(frame.partsTotal(at: "2026-10") == nil)
        #expect(frame.summary == "3 series")
        let spend = PlotFrame(
            dateFrom: frame.dateFrom, dateTo: frame.dateTo, buckets: frame.buckets,
            lanes: Array(frame.lanes.prefix(2)))
        #expect(spend.sumsParts)
        #expect(spend.partsTotal(at: "2026-10") == 12500)
        #expect(spend.partsTotal(at: "2026-11") == 0)
        #expect(spend.summary == "Total $173")
    }

    @Test func averagedSleepStagesHaveNoTotalAndAwakeDrawsBelowZero() throws {
        let frame = try sleepFrame()
        let awake = try #require(frame.lanes.first { $0.id == "s-awake" })
        #expect(awake.belowZero)
        #expect(!frame.lanes[0].belowZero)
        #expect(frame.mirrorsBelowZero)
        // Drawn under the line, still labelled as positive time.
        #expect(awake.plotted(0.5) == -0.5)
        #expect(frame.lanes[0].plotted(1) == 1)
        #expect(awake.points.map(\.valueText) == ["30m", "15m"])
        #expect(awake.figureText == "23m")
        // Stage hours per night are averaged: no cross-lane total, in the header or at rest.
        #expect(!frame.sumsParts)
        #expect(frame.partsTotal(at: "2026-12-16") == nil)
        #expect(frame.summary == "3 series")
        #expect(frame.summedParts.map(\.id) == ["s-deep", "s-core"])
    }

    @Test func missingPooledPercentilesStayUnavailable() throws {
        for aggregation in ["p50", "p90"] {
            let frame = try sleepFrame(aggregation: aggregation)
            #expect(frame.lanes.first?.figure == nil)
        }
    }

    @Test func summedStagesTotalWithoutTheAwakeLane() throws {
        let frame = try sleepFrame(aggregation: "sum")
        #expect(frame.sumsParts)
        #expect(frame.partsTotal(at: "2026-12-16") == 5)
        #expect(frame.partsTotal(at: "2026-12-17") == 6)
        #expect(frame.summary == "Total 11h")
    }

    @Test func readoutsRankPartsAndNeverTheRollup() throws {
        func lane(_ id: String, _ role: PlotSeriesRole, _ values: [Double?]) -> PlotLane {
            PlotLane(
                id: id, label: id, metric: .expenseSpendingNet, role: role,
                style: PlotSeriesStyle(ink: .category(0)), unit: .currencyCents, additive: true,
                aggregation: .sum,
                points: values.enumerated().map {
                    PeriodPoint(id: "b\($0.offset)", label: "", value: $0.element, valueText: "")
                },
                countNoun: PlotCountNoun(singular: "expense", plural: "expenses"))
        }
        let frame = PlotFrame(
            dateFrom: "", dateTo: "", buckets: [],
            lanes: [
                lane("total", .rollup, [900]), lane("a", .named, [100]), lane("b", .named, [-450]),
                lane("c", .named, [nil]), lane("d", .named, [50]), lane("e", .named, [75]),
            ])
        #expect(frame.leading(at: "b0").map(\.id) == ["b", "a", "e"])
        let lone = PlotFrame(
            dateFrom: "", dateTo: "", buckets: [],
            lanes: [lane("total", .rollup, [900]), lane("a", .named, [100])])
        #expect(lone.leading(at: "b0").map(\.id) == ["a"])
    }

    @Test(arguments: [
        (12345.0, PlotUnit.currencyCents, "$123.45"),
        (0.0042, .usd, "$0.0042"),
        (14.8, .usd, "$14.80"),
        (3.0, .count, "3"),
        (1.0, .days, "1 day"),
        (2.5, .days, "2.5 days"),
        (7.5667, .hours, "7h 34m"),
        (0.75, .hours, "45m"),
        (-1.5, .hours, "−1h 30m"),
        (90.0, .minutes, "1h 30m"),
        (42.0, .minutes, "42m"),
        (8421.0, .steps, "8,421 steps"),
        (61.25, .bpm, "61 bpm"),
        (12.5, .percent, "12.5%"),
        (23.14, .bmi, "23.1"),
    ])
    func valuesPrintInTheirUnitAsTheWebDoes(value: Double, unit: PlotUnit, text: String) {
        #expect(PlotAdapter.format(value, unit: unit) == text)
    }

    @Test func packageTimingCatalogDecodesCalendarDays() throws {
        let json = """
            {
              "healthAuthorized": false, "presets": [],
              "metrics": [{
                "id": "shipment.order_to_delivery_p50_days", "source": "shipment",
                "label": "Order to package delivery", "shortLabel": "Order wait",
                "domain": "shipments", "description": "Calendar days", "unit": "days",
                "missingPolicy": "gap", "defaultAggregation": "p50", "defaultChart": "line",
                "additive": false, "countNoun": ["package", "packages"],
                "supportedGranularities": ["week", "month"], "supportedGroupBys": ["carrier"],
                "supportedFilters": ["carrier"], "requiresHealthAccess": false, "supportsCompare": false
              }]
            }
            """
        let catalog = try JSONDecoder().decode(PlotCatalogOutput.self, from: Data(json.utf8))
        let metric = try #require(catalog.metrics.first)
        #expect(metric.id == .shipmentOrderToDeliveryP50Days)
        #expect(metric.unit == .days)
    }

    @Test func aLoneLaneComparesEachBucketWithThePriorPeriod() throws {
        let frame = try frame()
        let single = PlotFrame(
            dateFrom: frame.dateFrom, dateTo: frame.dateTo, buckets: frame.buckets, lanes: [frame.lanes[0]])
        #expect(single.compareDelta(at: "2026-10") == "+$20 · +20%")
        // Several lanes have no single comparison to state.
        #expect(frame.compareDelta(at: "2026-10") == nil)
    }

    @Test func deltasSignTheAmountAndThePercent() {
        #expect(PlotAdapter.delta(11000, from: 10000, unit: .currencyCents) == "+$10 · +10%")
        #expect(PlotAdapter.delta(9400, from: 10000, unit: .currencyCents) == "−$6 · −6%")
        #expect(PlotAdapter.delta(5, from: 0, unit: .count) == "+5")
        #expect(PlotAdapter.delta(nil, from: 1, unit: .count) == nil)
    }

    @Test func windowsClampToTheServerSpanAndOrder() throws {
        let thirty = try #require(PlotAdapter.window(endingOn: "2026-12-17", days: 30))
        #expect(thirty.from == "2026-11-18" && thirty.to == "2026-12-17")
        let leap = try #require(PlotAdapter.window(endingOn: "2028-03-01", days: 2))
        #expect(leap.from == "2028-02-29")
        let huge = try #require(PlotAdapter.window(endingOn: "2026-12-17", days: 100_000))
        #expect(huge.from == "2006-12-18")
        let reversed = try #require(PlotAdapter.clamp(from: "2026-12-17", to: "2026-12-01"))
        #expect(reversed.from == "2026-12-01" && reversed.to == "2026-12-17")
        let trimmed = try #require(PlotAdapter.clamp(from: "1990-01-01", to: "2026-12-17"))
        #expect(trimmed.from == "2006-12-18")
        #expect(PlotAdapter.clamp(from: "2026-02-30", to: "2026-12-17") == nil)
        let months = try #require(PlotAdapter.monthWindow(endingOn: "2026-12-17", months: 6))
        #expect(months.from == "2026-07-01" && months.to == "2026-12-17")
    }

    @Test func drillsOpenTheEntityListUnderItsOwnFiltersAndTheReadDates() throws {
        let frame = try frame()
        let drill = try #require(frame.lanes[0].drill)
        let bucket = frame.buckets[1]
        let locked = try #require(PlotDrillMapper.destination(drill, start: bucket.start, end: bucket.end))
        #expect(locked.entity == .expense)
        #expect(drill.supportsPivot)
        #expect(locked.filters["spendingCategoryId"] == ["SPC-AAAA"])
        guard case .range(let from, let to, _)? = EntityCatalog[.expense].filter("date")?.wire else {
            Issue.record("Expense declares no date range filter")
            return
        }
        #expect(locked.filters[from] == ["2026-11-01"])
        #expect(locked.filters[to] == ["2026-11-30"])
        // With nothing read the window opens, never an unfiltered list.
        let window = try #require(
            PlotDrillMapper.destination(drill, start: frame.dateFrom, end: frame.dateTo))
        #expect(window.filters[from] == ["2026-10-01"])
    }

    @Test func drillsClampTheReadBucketToTheWindowAndSkipDisjointOnes() throws {
        let full = try frame()
        // The window opens mid-October and closes before December.
        let frame = PlotFrame(
            dateFrom: "2026-10-15", dateTo: "2026-11-20", buckets: full.buckets, lanes: full.lanes)
        let october = try #require(frame.drillRange(frame.buckets[0]))
        #expect(october.start == "2026-10-15" && october.end == "2026-10-31")
        let november = try #require(frame.drillRange(frame.buckets[1]))
        #expect(november.start == "2026-11-01" && november.end == "2026-11-20")
        #expect(frame.drillRange(frame.buckets[2]) == nil)
        let window = try #require(frame.drillRange(nil))
        #expect(window.start == "2026-10-15" && window.end == "2026-11-20")
        // A bucket inside the window keeps its own dates.
        let inside = try #require(full.drillRange(full.buckets[1]))
        #expect(inside.start == "2026-11-01" && inside.end == "2026-11-30")
    }

    @Test func aDrillWithAnUndeclaredFilterOpensNothing() throws {
        let json = """
            { "entity": "expense", "filters": [{ "id": "notAFilter", "value": "x" }], "supportsPivot": false }
            """
        let drill = try JSONDecoder().decode(PlotDrillTarget.self, from: Data(json.utf8))
        #expect(PlotDrillMapper.destination(drill) == nil)
    }

    @Test func drillValuesBecomeListValues() throws {
        let decode = { (raw: String) in
            try JSONDecoder().decode(PlotDrillTargetFiltersItemValue.self, from: Data(raw.utf8))
        }
        #expect(PlotDrillMapper.values(try decode("\"delivered\"")) == ["delivered"])
        #expect(PlotDrillMapper.values(try decode("[\"a\",\"b\"]")) == ["a", "b"])
        #expect(PlotDrillMapper.values(try decode("true")) == ["true"])
        #expect(PlotDrillMapper.values(try decode("false")) == ["false"])
    }

    @Test func drillTitlesCountOnlyWhatTheyCanCount() throws {
        let frame = try frame()
        let spend = frame.lanes[0]
        #expect(
            PlotAdapter.drillTitle(spend, count: PlotAdapter.drillCount(spend, bucket: nil))
                == "Show 7 expenses")
        // A month of money does not say how many expenses it spans.
        #expect(
            PlotAdapter.drillTitle(spend, count: PlotAdapter.drillCount(spend, bucket: frame.buckets[0]))
                == "Show expenses")
        let shipments = PlotLane(
            id: "s", label: "Shipments", metric: .shipmentCount, role: .named,
            style: PlotSeriesStyle(ink: .category(1)),
            unit: .count, additive: true, aggregation: .sum,
            points: PlotAdapter.points(frame.buckets, values: [1, 0, 3], unit: .count),
            countNoun: PlotCountNoun(singular: "shipment", plural: "shipments"))
        #expect(
            PlotAdapter.drillTitle(
                shipments, count: PlotAdapter.drillCount(shipments, bucket: frame.buckets[0]))
                == "Show 1 shipment")
        #expect(
            PlotAdapter.drillTitle(
                shipments, count: PlotAdapter.drillCount(shipments, bucket: frame.buckets[2]))
                == "Show 3 shipments")
    }

    @Test func legendRanksNamedLanesBySizeThenRemaindersThenRollups() {
        func lane(_ id: String, _ role: PlotSeriesRole, _ total: Double) -> PlotLane {
            PlotLane(
                id: id, label: id, metric: .expenseSpendingNet, role: role,
                style: PlotSeriesStyle(ink: .category(0)),
                unit: .currencyCents, additive: true, aggregation: .sum, points: [], total: total,
                countNoun: PlotCountNoun(singular: "expense", plural: "expenses"))
        }
        let ranked = PlotAdapter.ranked([
            lane("total", .rollup, 900), lane("gap", .unresolved, 50), lane("other", .other, 300),
            lane("small", .named, 100), lane("big", .named, 450),
        ])
        #expect(ranked.map(\.id) == ["big", "small", "other", "gap", "total"])
        #expect(PlotAdapter.share(ranked[0], of: Array(ranked.prefix(4))) == "50%")
    }

    @Test func partialTailsDashOnlyTheStepIntoTheFillingBucket() {
        let points = [1.0, 2, nil, 3, 4, 5].enumerated().map {
            PeriodPoint(id: "\($0.offset)", label: "", value: $0.element, valueText: "")
        }
        let segments = PeriodSeries.segments(points, partialLast: true)
        #expect(segments.map { $0.points.map(\.id) } == [["0", "1"], ["3", "4"], ["4", "5"]])
        #expect(segments.map(\.isPartial) == [false, false, true])
        #expect(PeriodSeries.segments(points, partialLast: false).count == 2)
        // A filling bucket after a gap keeps only its own dot.
        let lone = [1.0, nil, 2].enumerated().map {
            PeriodPoint(id: "\($0.offset)", label: "", value: $0.element, valueText: "")
        }
        #expect(PeriodSeries.segments(lone, partialLast: true).map(\.isPartial) == [false, true])
    }

    @Test func chartModesFollowLayoutThenTheMetricDefault() {
        #expect(PlotChartMode.resolve(layout: .donut, defaultChart: .stackedBar, additive: true) == .donut)
        #expect(PlotChartMode.resolve(layout: .donut, defaultChart: .line, additive: false) == .line)
        #expect(PlotChartMode.resolve(layout: .breakdown, defaultChart: .bar, additive: true) == .stackedBar)
        #expect(PlotChartMode.resolve(layout: .auto, defaultChart: .area, additive: false) == .area)
        #expect(PlotChartMode.resolve(layout: .auto, defaultChart: nil, additive: true) == .bar)
        #expect(
            PlotChartMode.resolve(
                layout: .unrecognized("ridge"), defaultChart: .unrecognized("x"), additive: false) == .line)
    }

    @Test func donutSlicesStartAtTwelveAndRunClockwise() {
        let size = CGSize(width: 100, height: 100)
        let weights = [1.0, 1, 2]
        #expect(PlotAxis.slice(at: CGPoint(x: 70, y: 10), in: size, weights: weights) == 0)
        #expect(PlotAxis.slice(at: CGPoint(x: 70, y: 90), in: size, weights: weights) == 1)
        #expect(PlotAxis.slice(at: CGPoint(x: 10, y: 50), in: size, weights: weights) == 2)
        // The hole and the corners read nothing.
        #expect(PlotAxis.slice(at: CGPoint(x: 50, y: 50), in: size, weights: weights) == nil)
        #expect(PlotAxis.slice(at: CGPoint(x: 1, y: 1), in: size, weights: weights) == nil)
    }

    @Test func axisLabelsAlwaysIncludeTheNewestBucket() {
        let keys = (1...30).map { "d\($0)" }
        let picked = PlotAxis.labelKeys(keys, count: 5)
        #expect(picked.last == "d30")
        #expect(picked.count <= 5)
        #expect(PlotAxis.labelKeys(["a", "b"], count: 5) == ["a", "b"])
        #expect(PlotAxis.tick(250_000, unit: .currencyCents) == "$2.5k")
    }

    @Test func scrubHapticsTickOnlyWhileAFingerDragsOntoAMark() {
        #expect(MarkScrub.ticks(dragging: true, to: "2026-11"))
        #expect(!MarkScrub.ticks(dragging: false, to: "2026-11"))
        #expect(!MarkScrub.ticks(dragging: true, to: nil))
    }
}

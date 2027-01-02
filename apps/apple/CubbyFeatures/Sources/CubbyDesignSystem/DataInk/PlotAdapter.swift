import CubbyKitCore
import Foundation

/// One series of a `plot.query` answer, ready to draw: its buckets as `PeriodPoint`s in its own
/// unit, its style, and where its records live.
nonisolated package struct PlotLane: Identifiable, Hashable, Sendable {
    /// How the server folds a bucket's samples (the wire's `aggregation`). Only a sum adds up
    /// across lanes.
    package enum Aggregation: Hashable, Sendable {
        case sum, avg, min, max, count, p50, p90
        case unrecognized(String)
    }

    package let id: String
    package let label: String
    package let metric: PlotMetricId
    package let role: PlotSeriesRole
    package let style: PlotSeriesStyle
    package let unit: PlotUnit
    package let additive: Bool
    package let aggregation: Aggregation
    package let points: [PeriodPoint]
    /// The same buckets one comparison period earlier, when the query asked for one.
    package let comparePoints: [PeriodPoint]?
    package let total: Double?
    package let compareTotal: Double?
    /// Records behind the whole window, when the server counted them.
    package let count: Int?
    package let countNoun: PlotCountNoun
    package let drill: PlotDrillTarget?
    /// The last bucket is still filling (this month so far).
    package let isPartialLast: Bool
    /// Drawn under the zero line, as web `negativeKeys` draws time awake under the sleep stages.
    /// Its values, labels and figure stay positive, and it never joins a cross-lane total.
    package let belowZero: Bool
    /// The part of the window's total whose category is only a saved suggestion, in cents. Nil when
    /// nothing is suggested, so a zero is suggested charges and refunds that cancel out.
    package let suggestedCents: Int?

    package nonisolated init(
        id: String, label: String, metric: PlotMetricId, role: PlotSeriesRole, style: PlotSeriesStyle,
        unit: PlotUnit, additive: Bool, aggregation: Aggregation, points: [PeriodPoint],
        comparePoints: [PeriodPoint]? = nil, total: Double? = nil, compareTotal: Double? = nil,
        count: Int? = nil, countNoun: PlotCountNoun, drill: PlotDrillTarget? = nil,
        isPartialLast: Bool = false, belowZero: Bool = false, suggestedCents: Int? = nil
    ) {
        self.id = id
        self.label = label
        self.metric = metric
        self.role = role
        self.style = style
        self.unit = unit
        self.additive = additive
        self.aggregation = aggregation
        self.points = points
        self.comparePoints = comparePoints
        self.total = total
        self.compareTotal = compareTotal
        self.count = count
        self.countNoun = countNoun
        self.drill = drill
        self.isPartialLast = isPartialLast
        self.belowZero = belowZero
        self.suggestedCents = suggestedCents
    }

    /// Additive and summed over the window, so it can join a cross-lane total.
    package nonisolated var sums: Bool { additive && aggregation == .sum }

    /// Where a value draws: a below-zero lane mirrors under the zero line.
    package nonisolated func plotted(_ value: Double) -> Double { belowZero ? -abs(value) : value }

    /// Percentiles require a pooled provider value. Bucket percentiles cannot be averaged.
    package nonisolated var figure: Double? {
        resolveFigure(total: total, points: points)
    }

    /// The comparison period's figure on the same rule, when there is one.
    package nonisolated var compareFigure: Double? {
        guard let comparePoints else {
            return (metric == .expensePurchasedWeight || aggregation == .p50 || aggregation == .p90)
                ? compareTotal : nil
        }
        return resolveFigure(total: compareTotal, points: comparePoints)
    }

    private nonisolated func resolveFigure(total: Double?, points: [PeriodPoint]) -> Double? {
        // The provider leaves the total absent when none of the purchased lines have known weight.
        if metric == .expensePurchasedWeight { return total }
        if aggregation == .p50 || aggregation == .p90 { return total }
        return total ?? (sums ? points.compactMap(\.value).reduce(0, +) : PeriodSeries.mean(points))
    }

    package nonisolated var figureText: String { PlotAdapter.format(figure, unit: unit) }
}

/// `["expense", "expenses"]`.
nonisolated package struct PlotCountNoun: Hashable, Sendable {
    package let singular: String
    package let plural: String

    package nonisolated init(singular: String, plural: String) {
        self.singular = singular
        self.plural = plural
    }

    package nonisolated func callAsFunction(_ count: Int) -> String { count == 1 ? singular : plural }
}

/// A whole `plot.query` answer: one bucket spine shared by every lane.
nonisolated package struct PlotFrame: Hashable, Sendable {
    package let dateFrom: String
    package let dateTo: String
    package let buckets: [PlotBucket]
    package let lanes: [PlotLane]
    package let warnings: [String]

    package nonisolated init(
        dateFrom: String, dateTo: String, buckets: [PlotBucket], lanes: [PlotLane], warnings: [String] = []
    ) {
        self.dateFrom = dateFrom
        self.dateTo = dateTo
        self.buckets = buckets
        self.lanes = lanes
        self.warnings = warnings
    }

    package nonisolated var bucketIDs: [String] { buckets.map(\.key) }

    package nonisolated func bucket(_ key: String?) -> PlotBucket? {
        guard let key else { return nil }
        return buckets.first { $0.key == key }
    }

    /// The bucket's own words, with "so far" while it is still filling.
    package nonisolated func label(_ bucket: PlotBucket) -> String {
        bucket.isPartial ? "\(bucket.label) · so far" : bucket.label
    }

    /// Lanes a stack or donut adds up; a rollup is drawn over its parts, never inside them.
    package nonisolated var parts: [PlotLane] { lanes.filter { $0.role != .rollup } }

    /// The parts a cross-lane total adds: a below-zero lane (time awake) never joins it.
    package nonisolated var summedParts: [PlotLane] { parts.filter { !$0.belowZero } }

    /// Whether several parts add up to one figure, as web `resolvePlotReadout` decides: each is
    /// additive and summed, in one unit. Average sleep-stage hours per night have no total.
    package nonisolated var sumsParts: Bool {
        let summed = summedParts
        guard parts.count > 1, let unit = summed.first?.unit else { return false }
        return summed.allSatisfy { $0.sums && $0.unit == unit }
    }

    /// The window in words: its total (or the lone lane's figure) and its change against the
    /// comparison period.
    package nonisolated var summary: String {
        let parts = parts
        guard let unit = parts.first?.unit else { return "No data" }
        let summed = summedParts
        var figure: Double?
        var compare: Double?
        if parts.count == 1 {
            figure = parts[0].figure
            compare = parts[0].compareFigure
        } else if sumsParts {
            let figures = summed.compactMap(\.figure)
            figure = figures.isEmpty ? nil : figures.reduce(0, +)
            if summed.allSatisfy({ $0.compareFigure != nil }) {
                compare = summed.compactMap(\.compareFigure).reduce(0, +)
            }
        }
        guard let figure else { return "\(parts.count) series" }
        let delta = PlotAdapter.delta(figure, from: compare, unit: unit).map { " · \($0)" } ?? ""
        let prefix = parts.count > 1 ? "Total " : ""
        return "\(prefix)\(PlotAdapter.format(figure, unit: unit))\(delta)"
    }

    /// A lone lane's change at one bucket against the same bucket of the comparison period.
    package nonisolated func compareDelta(at key: String) -> String? {
        guard parts.count == 1, let lane = parts.first,
            let current = lane.points.first(where: { $0.id == key })?.value,
            let previous = lane.comparePoints?.first(where: { $0.id == key })?.value
        else { return nil }
        return PlotAdapter.delta(current, from: previous, unit: lane.unit)
    }

    /// The parts' total at one bucket: nil unless they add up (`sumsParts`) and one observed
    /// something.
    package nonisolated func partsTotal(at key: String) -> Double? {
        guard sumsParts else { return nil }
        let values = summedParts.compactMap { lane in lane.points.first { $0.id == key }?.value }
        return values.isEmpty ? nil : values.reduce(0, +)
    }

    /// The largest parts at one bucket, so a readout stays one line. A rollup is their total,
    /// which a readout states once at most, so it never ranks among them.
    package nonisolated func leading(at key: String) -> [PlotLane] {
        let limit = parts.count > 1 ? 3 : 1
        func value(_ lane: PlotLane) -> Double? { lane.points.first { $0.id == key }?.value }
        return parts.filter { value($0) != nil }
            .sorted { abs(value($0) ?? 0) > abs(value($1) ?? 0) }
            .prefix(limit).map { $0 }
    }

    /// Whether any lane draws under the zero line, so the value axis labels magnitudes.
    package nonisolated var mirrorsBelowZero: Bool { lanes.contains(where: \.belowZero) }

    /// The dates a drill opens: the read bucket's, clamped to the window (a month bucket can
    /// start before a window that opens mid-month), or the whole window. Nil when the bucket lies
    /// wholly outside the window, so no link promises records the chart never counted.
    package nonisolated func drillRange(_ bucket: PlotBucket?) -> (start: String, end: String)? {
        guard let bucket else { return (dateFrom, dateTo) }
        // ISO civil dates order as strings.
        let start = max(bucket.start, dateFrom)
        let end = min(bucket.end, dateTo)
        return start <= end ? (start, end) : nil
    }
}

nonisolated package enum PlotAdapter {
    /// The longest window the server accepts (`plot.query`: twenty years of days).
    package nonisolated static let maxSpanDays = 7_305

    /// `negativeKeys` names the breakdown keys drawn under the zero line (`["awake"]` on sleep
    /// stages), as web `PlotCanvas` takes them.
    package nonisolated static func frame(_ output: PlotQueryOutput, negativeKeys: Set<String> = [])
        -> PlotFrame
    {
        let partial = output.buckets.last?.isPartial == true
        let lanes = output.series.map { series in
            let noun = PlotCountNoun(singular: series.countNoun.element1, plural: series.countNoun.element2)
            let aggregation: PlotLane.Aggregation =
                switch series.aggregation {
                case .sum: .sum
                case .avg: .avg
                case .min: .min
                case .max: .max
                case .count: .count
                case .p50: .p50
                case .p90: .p90
                case .unrecognized(let value): .unrecognized(value)
                }
            return PlotLane(
                id: series.id,
                label: series.label,
                metric: series.metric,
                role: series.role,
                style: .resolve(role: series.role, rank: series.rank, tone: series.semanticTone),
                unit: series.unit,
                additive: series.additive,
                aggregation: aggregation,
                points: points(output.buckets, values: series.values, unit: series.unit),
                comparePoints: series.compareValues.map {
                    points(output.buckets, values: $0, unit: series.unit)
                },
                total: series.total,
                compareTotal: series.compareTotal,
                count: series.count,
                countNoun: noun,
                drill: series.drill,
                isPartialLast: partial,
                belowZero: series.breakdownKey.map { negativeKeys.contains($0) } ?? false,
                suggestedCents: series.meta?.suggestedCents
            )
        }
        return PlotFrame(
            dateFrom: output.dateFrom, dateTo: output.dateTo, buckets: output.buckets, lanes: lanes,
            warnings: output.warnings)
    }

    /// Bucket values named by bucket key; a missing trailing value reads as a gap.
    package nonisolated static func points(_ buckets: [PlotBucket], values: [Double?], unit: PlotUnit)
        -> [PeriodPoint]
    {
        buckets.enumerated().map { index, bucket in
            let value = index < values.count ? values[index] : nil
            return PeriodPoint(
                id: bucket.key, label: bucket.label, value: value, valueText: format(value, unit: unit))
        }
    }

    /// Bank transactions awaiting reconciliation are outside the expense series.
    package static func unmatchedSpendingNote(_ output: PlotQueryOutput) -> String? {
        guard let summary = output.unmatchedSpending, summary.count > 0 else { return nil }
        let count = format(Double(summary.count), unit: .count)
        let noun = summary.count == 1 ? "transaction" : "transactions"
        let amount = format(Double(summary.netCents), unit: .currencyCents)
        return "\(count) unmatched bank \(noun) · \(amount) net · excluded from spending"
    }

    /// How much of a lane's window total rests on suggestions, worded as web
    /// `suggestedSpendText`. `readsBucket` names the window, since a bucket's part is not known.
    package nonisolated static func suggestedNote(_ lane: PlotLane, readsBucket: Bool = false) -> String? {
        suggestedNote(cents: lane.suggestedCents).map { readsBucket ? "window \($0)" : $0 }
    }

    /// The same for a total over `points`: absent when none of them rests on a suggestion.
    package nonisolated static func suggestedNote(_ points: [PeriodPoint]) -> String? {
        let suggested = points.compactMap(\.suggestedCents)
        return suggestedNote(cents: suggested.isEmpty ? nil : suggested.reduce(0, +))
    }

    /// Zero still says so: suggested charges and refunds can cancel out.
    private nonisolated static func suggestedNote(cents: Int?) -> String? {
        guard let cents else { return nil }
        return cents == 0
            ? SharedCopy.Spending.includesSuggested
            : SharedCopy.Spending.includesAmountSuggested(
                amount: format(Double(cents), unit: .currencyCents))
    }

    // MARK: Values

    /// A value in its canonical unit, as web `formatPlotValue` prints it.
    package nonisolated static func format(_ value: Double?, unit: PlotUnit) -> String {
        guard let value, value.isFinite else { return "—" }
        switch unit {
        case .currencyCents: return ValueFormat.currency(value / 100)
        case .usd:
            return abs(value) > 0 && abs(value) < 0.01
                ? ValueFormat.currency(value, minFractionDigits: 4, maxFractionDigits: 4)
                : ValueFormat.currency(value)
        case .count: return ValueFormat.count(value.rounded())
        case .steps: return "\(ValueFormat.count(value.rounded())) steps"
        case .days: return value == 1 ? "1 day" : "\(ValueFormat.count(value, maxFractionDigits: 1)) days"
        case .hours: return hoursMinutes(value)
        case .minutes: return abs(value) >= 60 ? hoursMinutes(value / 60) : "\(ValueFormat.count(value))m"
        case .kcal: return "\(ValueFormat.count(value.rounded())) kcal"
        case .pounds: return "\(ValueFormat.count(value, maxFractionDigits: 1)) lb"
        case .kilograms: return "\(ValueFormat.count(value, maxFractionDigits: 1)) kg"
        case .grams: return "\(ValueFormat.count(value)) g"
        case .bpm: return "\(ValueFormat.count(value)) bpm"
        case .ms: return "\(ValueFormat.count(value)) ms"
        case .percent: return "\(ValueFormat.count(value, maxFractionDigits: 1))%"
        case .bmi: return ValueFormat.count(value, maxFractionDigits: 1)
        case .kilowattHours: return "\(ValueFormat.count(value, maxFractionDigits: 1)) kWh"
        case .therms: return "\(ValueFormat.count(value, maxFractionDigits: 1)) therms"
        case .gallons: return "\(ValueFormat.count(value.rounded())) gal"
        case .points: return "\(ValueFormat.count(value.rounded())) \(value == 1 ? "point" : "points")"
        case .unrecognized: return ValueFormat.count(value, maxFractionDigits: 2)
        }
    }

    /// `6h 43m`, `43m`, `7h`; negative durations keep a true minus.
    package nonisolated static func hoursMinutes(_ hours: Double) -> String {
        let sign = hours < 0 ? "−" : ""
        let minutes = Int((abs(hours) * 60).rounded())
        let (h, m) = (minutes / 60, minutes % 60)
        if h == 0 { return "\(sign)\(m)m" }
        if m == 0 { return "\(sign)\(h)h" }
        return "\(sign)\(h)h \(m)m"
    }

    /// `+$12 · +4.2%` against the earlier figure; nil when either side is missing.
    package nonisolated static func delta(_ current: Double?, from previous: Double?, unit: PlotUnit)
        -> String?
    {
        guard let current, let previous, current.isFinite, previous.isFinite else { return nil }
        let diff = current - previous
        let sign = diff > 0 ? "+" : diff < 0 ? "−" : ""
        let amount = "\(sign)\(format(abs(diff), unit: unit))"
        guard previous != 0 else { return amount }
        let percent = (diff / abs(previous) * 1000).rounded() / 10
        let percentText =
            "\(percent > 0 ? "+" : percent < 0 ? "−" : "")\(ValueFormat.count(abs(percent), maxFractionDigits: 1))%"
        return "\(amount) · \(percentText)"
    }

    /// The drill's words: "Show 3 shipments" when the value is itself a record count, else the
    /// plural noun alone (a sum of money does not say how many records it spans).
    package nonisolated static func drillTitle(_ lane: PlotLane, count: Int?) -> String {
        guard let count else { return "Show \(lane.countNoun.plural)" }
        return "Show \(ValueFormat.count(Double(count))) \(lane.countNoun(count))"
    }

    /// The record count behind one bucket of a count series, or the window's own count.
    package nonisolated static func drillCount(_ lane: PlotLane, bucket: PlotBucket?) -> Int? {
        guard let bucket else { return lane.count }
        guard lane.unit == .count, let value = lane.points.first(where: { $0.id == bucket.key })?.value
        else { return nil }
        return Int(value.rounded())
    }

    /// `34%` of the lanes' positive window total.
    package nonisolated static func share(_ lane: PlotLane, of lanes: [PlotLane]) -> String {
        let total = lanes.compactMap(\.figure).filter { $0 > 0 }.reduce(0, +)
        guard total > 0, let figure = lane.figure else { return "" }
        return "\(ValueFormat.count(figure / total * 100))%"
    }

    /// Named lanes by size, then the folded remainder and the unexplained gap, then any rollup.
    package nonisolated static func ranked(_ lanes: [PlotLane]) -> [PlotLane] {
        func tier(_ lane: PlotLane) -> Int {
            switch lane.role {
            case .other: 1
            case .unresolved: 2
            case .rollup: 3
            case .named, .unrecognized: 0
            }
        }
        return lanes.enumerated().sorted { lhs, rhs in
            let (a, b) = (lhs.element, rhs.element)
            if tier(a) != tier(b) { return tier(a) < tier(b) }
            let (x, y) = (abs(a.figure ?? 0), abs(b.figure ?? 0))
            return x != y ? x > y : lhs.offset < rhs.offset
        }.map(\.element)
    }

    // MARK: Windows

    /// A window of `days` civil days ending on `today` (inclusive), clamped to the server's span.
    package nonisolated static func window(endingOn today: String, days: Int) -> (from: String, to: String)? {
        guard let end = civil(today) else { return nil }
        let span = min(max(days, 1), maxSpanDays)
        guard let start = calendar.date(byAdding: .day, value: -(span - 1), to: end) else { return nil }
        return (civilString(start), today)
    }

    /// The calendar months ending with `today`'s, from the first of the earliest month.
    package nonisolated static func monthWindow(endingOn today: String, months: Int) -> (
        from: String, to: String
    )? {
        guard let end = civil(today) else { return nil }
        let parts = calendar.dateComponents([.year, .month], from: end)
        guard let first = calendar.date(from: parts),
            let start = calendar.date(byAdding: .month, value: -(max(months, 1) - 1), to: first)
        else { return nil }
        return clamp(from: civilString(start), to: today)
    }

    /// Orders a reversed window and trims one longer than the server accepts from its start.
    package nonisolated static func clamp(from: String, to: String) -> (from: String, to: String)? {
        guard var start = civil(from), var end = civil(to) else { return nil }
        if start > end { swap(&start, &end) }
        let days = (calendar.dateComponents([.day], from: start, to: end).day ?? 0) + 1
        if days > maxSpanDays, let trimmed = calendar.date(byAdding: .day, value: -(maxSpanDays - 1), to: end)
        {
            start = trimmed
        }
        return (civilString(start), civilString(end))
    }

    private nonisolated static var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar
    }

    private nonisolated static func civil(_ value: String) -> Date? {
        let parts = value.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3, value.count == 10 else { return nil }
        let components = DateComponents(year: parts[0], month: parts[1], day: parts[2])
        guard let date = calendar.date(from: components),
            calendar.dateComponents([.year, .month, .day], from: date) == components
        else { return nil }
        return date
    }

    private nonisolated static func civilString(_ date: Date) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        let year = parts.year ?? 0
        let month = parts.month ?? 1
        let day = parts.day ?? 1
        return "\(year)-\(month < 10 ? "0" : "")\(month)-\(day < 10 ? "0" : "")\(day)"
    }
}

/// Where a chart's records open: an entity list under the drill's own filters, narrowed to the
/// read bucket's dates when the drill names its date filter.
nonisolated package struct PlotDrillDestination: Hashable, Sendable {
    package let entity: EntityKey
    package let filters: EntityFilterState
}

nonisolated package enum PlotDrillMapper {
    /// The records behind `start...end` (a locked bucket, or the whole window). Nil when a filter
    /// has no declared list filter: a list that silently drops one would show more records than
    /// the chart counted.
    package nonisolated static func destination(
        _ drill: PlotDrillTarget, start: String? = nil, end: String? = nil
    ) -> PlotDrillDestination? {
        let descriptor = EntityCatalog[drill.entity]
        var filters = EntityFilterState()
        for filter in drill.filters where filter.id != drill.dateFilterId {
            guard case .param(let name)? = descriptor.filter(filter.id)?.wire,
                let values = values(filter.value)
            else { return nil }
            filters.set(values, for: name)
        }
        if let dateFilterId = drill.dateFilterId, let start, let end {
            guard case .range(let from, let to, _)? = descriptor.filter(dateFilterId)?.wire else {
                return nil
            }
            filters.set([start], for: from)
            filters.set([end], for: to)
        }
        return PlotDrillDestination(entity: drill.entity, filters: filters)
    }

    /// A drill value as list values: a boolean reads `true`/`false`.
    package nonisolated static func values(_ value: PlotDrillTargetFiltersItemValue) -> [String]? {
        switch value {
        case .value1(let text): [text]
        case .value2(let texts): texts
        case .value3(let flag): [flag ? "true" : "false"]
        case .unrecognized: nil
        }
    }
}

extension PeriodSeries {
    /// The raw mean of the observed buckets, nil with none (unlike `PeriodSeries.average`, which
    /// cent-rounds money values and requires at least two points).
    fileprivate nonisolated static func mean(_ points: [PeriodPoint]) -> Double? {
        let values = points.compactMap(\.value)
        guard !values.isEmpty else { return nil }
        return values.reduce(0, +) / Double(values.count)
    }
}

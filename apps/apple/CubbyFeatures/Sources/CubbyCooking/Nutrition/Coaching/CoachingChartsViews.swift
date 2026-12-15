import Charts
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// Weight trend chart: measured scale weigh-in dots, smoothed trend estimate line,
/// optional target reference line, interactive day scrubbing, and optional imported benchmark.
struct WeightTrendChartView: View {
    let series: [CoachingDailyStateOut]
    let projectedWeightPoints: [CoachingProjectedPoint]
    let targetWeightKg: Double?
    let weightUnit: CoachingWeightUnit
    var hasHistoricalData: Bool = false

    @State private var showImportedBenchmark = true
    @State private var selectedDate: Date?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private struct Point: Identifiable {
        let id: String
        let date: Date
        let plainDate: PlainDate
        let scaleWeight: Double?
        let weightSource: WeightEvidenceSource?
        let trendWeight: Double?
        let velocity: Double?
        let benchmarkTrend: Double?
        var projection: Double? = nil
    }

    private var points: [Point] {
        series.compactMap { day in
            guard let date = HouseholdDay.date(from: day.date.rawValue) else { return nil }
            let scale = day.scaleWeightKg.map { weightUnit.displayValue(fromKg: $0) }
            let trend = day.trendWeightKg.map { weightUnit.displayValue(fromKg: $0) }
            let benchmark = day.benchmarks?.trendWeightKg.map { weightUnit.displayValue(fromKg: $0) }
            guard scale != nil || trend != nil || benchmark != nil else { return nil }
            return Point(
                id: day.date.rawValue,
                date: date,
                plainDate: day.date,
                scaleWeight: scale,
                weightSource: day.weightSource,
                trendWeight: trend,
                velocity: day.weightVelocityKgPerWeek,
                benchmarkTrend: benchmark
            )
        }
    }

    private var benchmarkPoints: [Point] {
        points.filter { $0.benchmarkTrend != nil }
    }

    private var scalePoints: [Point] {
        points.filter { $0.scaleWeight != nil }
    }

    private var trendPoints: [Point] {
        points.filter { $0.trendWeight != nil }
    }

    private var projectionPoints: [Point] {
        projectedWeightPoints.compactMap { projected in
            guard let date = HouseholdDay.date(from: projected.date.rawValue) else { return nil }
            return Point(
                id: projected.date.rawValue, date: date, plainDate: projected.date, scaleWeight: nil,
                weightSource: nil, trendWeight: nil, velocity: nil, benchmarkTrend: nil,
                projection: weightUnit.displayValue(fromKg: projected.projectedWeightKg)
            )
        }
    }

    private var plottedDays: [Point] {
        points.filter { $0.trendWeight != nil || $0.scaleWeight != nil || showImportedBenchmark }
            + projectionPoints
    }

    private var carriedDates: Set<String> {
        var carried = Set<String>()
        var gap: [String] = []
        for day in series {
            if day.scaleWeightKg == nil {
                gap.append(day.date.rawValue)
            } else {
                if gap.count > 2 { carried.formUnion(gap) }
                gap.removeAll(keepingCapacity: true)
            }
        }
        if gap.count > 2 { carried.formUnion(gap) }
        return carried
    }

    private struct TrendRun: Identifiable {
        let id: String
        let carried: Bool
        var points: [Point]
    }

    private var trendRuns: [TrendRun] {
        let carried = carriedDates
        var runs: [TrendRun] = []
        for point in trendPoints {
            let isCarried = carried.contains(point.id)
            if runs.last?.carried == isCarried {
                runs[runs.count - 1].points.append(point)
            } else {
                let bridge = runs.last?.points.last.map { [$0] } ?? []
                runs.append(TrendRun(id: point.id, carried: isCarried, points: bridge + [point]))
            }
        }
        return runs
    }

    private var selectedPoint: Point? {
        guard let selectedDate else { return nil }
        return plottedDays.min {
            abs($0.date.timeIntervalSince(selectedDate)) < abs($1.date.timeIntervalSince(selectedDate))
        }
    }

    private var targetDisplay: Double? {
        targetWeightKg.map { weightUnit.displayValue(fromKg: $0) }
    }

    private var yDomain: ClosedRange<Double> {
        var values: [Double] = []
        for point in points {
            if let s = point.scaleWeight { values.append(s) }
            if let t = point.trendWeight { values.append(t) }
            if showImportedBenchmark, let b = point.benchmarkTrend { values.append(b) }
        }
        values += projectionPoints.compactMap(\.projection)
        if let targetDisplay { values.append(targetDisplay) }
        guard let minValue = values.min(), let maxValue = values.max() else {
            return 0...100
        }
        let span = max(maxValue - minValue, weightUnit == .lb ? 2.0 : 1.0)
        let pad = span * 0.16
        return (minValue - pad)...(maxValue + pad)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            header
            if plottedDays.isEmpty {
                sparseNote(
                    icon: .weight,
                    title: "No weigh-ins in this range",
                    detail: hasHistoricalData
                        ? "Scale weights from Apple Health or imported history appear here once available. Missing days stay blank."
                        : "Scale weights from Apple Health appear here once synced. Missing days stay blank."
                )
            } else {
                if let selected = selectedPoint {
                    selectionReadout(selected, isCarried: carriedDates.contains(selected.id))
                }
                chart
                    .dynamicTypeSize(...DynamicTypeSize.xxLarge)
                legend
            }
        }
    }

    private func selectionReadout(_ point: Point, isCarried: Bool) -> some View {
        WellInset {
            VStack(alignment: .leading, spacing: 2) {
                WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                    Text(CoachingFormat.weekdayDay(point.plainDate))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                    if let projection = point.projection {
                        Text(
                            "Goal pace (projected) \(CoachingFormat.decimal(projection, fractionDigits: 1)) \(weightUnit.label)"
                        )
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.positive)
                    } else if let trend = point.trendWeight {
                        Text("Trend \(CoachingFormat.decimal(trend, fractionDigits: 1)) \(weightUnit.label)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.interaction)
                    }
                }
                WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
                    if let scale = point.scaleWeight {
                        let sourceSuffix =
                            point.weightSource.map {
                                " (\(CoachingFormat.weightSourceLabel($0)))"
                            } ?? ""
                        Text(
                            "Measured \(CoachingFormat.decimal(scale, fractionDigits: 1)) \(weightUnit.label)\(sourceSuffix)"
                        )
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                    } else if point.projection == nil {
                        Text(isCarried ? "Carried trend · no weigh-in" : "No weigh-in")
                            .font(.caption2)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    if showImportedBenchmark, let benchmark = point.benchmarkTrend {
                        Text(
                            "Imported \(CoachingFormat.decimal(benchmark, fractionDigits: 1)) \(weightUnit.label)"
                        )
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                    if let velocity = point.velocity {
                        Text(CoachingFormat.velocity(velocity, unit: weightUnit))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var header: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                titleBlock
                Spacer(minLength: CubbyTokens.Space.sm)
                if !benchmarkPoints.isEmpty { benchmarkToggle }
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                titleBlock
                if !benchmarkPoints.isEmpty { benchmarkToggle }
            }
        }
    }

    private var titleBlock: some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
            Text("Weight trend")
                .font(.cubbyTitle)
                .foregroundStyle(CubbyTokens.foreground)
                .accessibilityAddTraits(.isHeader)
            if !scalePoints.isEmpty {
                Text("\(scalePoints.count) weigh-in\(scalePoints.count == 1 ? "" : "s")")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    private var benchmarkToggle: some View {
        Toggle("Imported benchmark", isOn: $showImportedBenchmark)
            .toggleStyle(.switch)
            .controlSize(.mini)
            .font(.caption)
    }

    private var chart: some View {
        let selected = selectedPoint
        return Chart {
            if let targetDisplay {
                RuleMark(y: .value("Goal", targetDisplay))
                    .foregroundStyle(CubbyTokens.positive.opacity(0.65))
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 4]))
                    .annotation(position: .top, alignment: .trailing) {
                        Text(
                            "Goal \(CoachingFormat.decimal(targetDisplay, fractionDigits: 1)) \(weightUnit.label)"
                        )
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(CubbyTokens.positive)
                    }
            }

            if let selected {
                RuleMark(x: .value("Selected date", selected.date))
                    .foregroundStyle(CubbyTokens.hairlineStrong)
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                    .accessibilityHidden(true)
            }

            if showImportedBenchmark {
                ForEach(benchmarkPoints) { point in
                    if let benchmark = point.benchmarkTrend {
                        if benchmarkPoints.count == 1 {
                            PointMark(x: .value("Date", point.date), y: .value("Imported trend", benchmark))
                                .foregroundStyle(CubbyTokens.categoryRamp[1])
                        } else {
                            LineMark(
                                x: .value("Date", point.date),
                                y: .value("Imported trend", benchmark),
                                series: .value("Series", "Imported benchmark")
                            )
                            .foregroundStyle(CubbyTokens.categoryRamp[1])
                            .lineStyle(StrokeStyle(lineWidth: 1.5, dash: [5, 4]))
                            .interpolationMethod(.monotone)
                        }
                    }
                }
            }

            ForEach(trendRuns) { run in
                let color = run.carried ? CubbyTokens.interaction.opacity(0.55) : CubbyTokens.interaction
                ForEach(run.points) { point in
                    if let trend = point.trendWeight {
                        if run.points.count == 1 {
                            PointMark(x: .value("Date", point.date), y: .value("Trend weight", trend))
                                .foregroundStyle(color)
                        } else {
                            LineMark(
                                x: .value("Date", point.date), y: .value("Trend weight", trend),
                                series: .value("Series", "Trend \(run.id)")
                            )
                            .foregroundStyle(color)
                            .lineStyle(
                                StrokeStyle(
                                    lineWidth: run.carried ? 1.7 : 2.5, lineCap: .round,
                                    lineJoin: .round, dash: run.carried ? [4, 4] : []
                                )
                            )
                            .interpolationMethod(.monotone)
                        }
                    }
                }
            }

            if !projectionPoints.isEmpty {
                if let anchor = trendPoints.last, let weight = anchor.trendWeight {
                    projectedLine(date: anchor.date, weight: weight)
                }
                ForEach(projectionPoints) { point in
                    if let projection = point.projection {
                        projectedLine(date: point.date, weight: projection)
                    }
                }
            }

            ForEach(scalePoints) { point in
                if let scale = point.scaleWeight {
                    let isSelected = selected?.id == point.id
                    PointMark(
                        x: .value("Date", point.date),
                        y: .value("Scale weight", scale)
                    )
                    .symbol {
                        Circle()
                            .fill(CubbyTokens.categoryRamp[3])
                            .overlay(
                                Circle().strokeBorder(
                                    CubbyTokens.surface,
                                    lineWidth: isSelected ? 2 : 1.5
                                )
                            )
                            .frame(width: isSelected ? 10 : 7.5, height: isSelected ? 10 : 7.5)
                    }
                }
            }
        }
        .chartYScale(domain: yDomain)
        .chartXSelection(value: $selectedDate)
        .chartXAxis {
            AxisMarks(values: .automatic(desiredCount: dynamicTypeSize.isAccessibilitySize ? 3 : 4)) {
                value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                    .foregroundStyle(CubbyTokens.hairline)
                if let date = value.as(Date.self) {
                    AxisValueLabel {
                        Text(DatePresentation.format(date, as: .monthDay))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
        }
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                    .foregroundStyle(CubbyTokens.hairline)
                if let number = value.as(Double.self) {
                    AxisValueLabel {
                        Text(CoachingFormat.decimal(number, fractionDigits: 1))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
        }
        .frame(height: dynamicTypeSize.isAccessibilitySize ? 210 : 184)
        .accessibilityRepresentation {
            VStack {
                Text("Weight trend chart")
                    .accessibilityValue(accessibilitySummary)
                let carried = carriedDates
                ForEach(plottedDays) { point in
                    selectionReadout(point, isCarried: carried.contains(point.id))
                }
            }
        }
    }

    private func projectedLine(date: Date, weight: Double) -> some ChartContent {
        LineMark(
            x: .value("Date", date),
            y: .value("Goal pace (projected)", weight),
            series: .value("Series", "Goal pace (projected)")
        )
        .foregroundStyle(CubbyTokens.positive)
        .lineStyle(StrokeStyle(lineWidth: 1.4, lineCap: .round, dash: [1, 4]))
    }

    private var legend: some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            if trendRuns.contains(where: { !$0.carried }) {
                legendItem(color: CubbyTokens.interaction, label: "Trend estimate", style: .line)
            }
            if trendRuns.contains(where: \.carried) {
                legendItem(
                    color: CubbyTokens.interaction.opacity(0.55), label: "Carried trend", style: .dashed)
            }
            if !scalePoints.isEmpty {
                legendItem(color: CubbyTokens.categoryRamp[3], label: "Measured weigh-in", style: .dot)
            }
            if !projectionPoints.isEmpty {
                legendItem(color: CubbyTokens.positive, label: "Goal pace (projected)", style: .dotted)
            }
            if targetDisplay != nil {
                legendItem(color: CubbyTokens.positive, label: "Goal", style: .dashed)
            }
            if showImportedBenchmark, !benchmarkPoints.isEmpty {
                legendItem(
                    color: CubbyTokens.categoryRamp[1], label: "Imported",
                    style: benchmarkPoints.count == 1 ? .dot : .dashed)
            }
        }
    }

    private var accessibilitySummary: String {
        let firstTrend = trendPoints.first?.trendWeight
        let lastTrend = trendPoints.last?.trendWeight
        var parts: [String] = ["\(scalePoints.count) scale weigh-ins."]
        if let first = firstTrend, let last = lastTrend {
            let delta = last - first
            let sign = delta > 0 ? "+" : ""
            parts.append(
                "Trend moved from \(CoachingFormat.decimal(first, fractionDigits: 1)) to \(CoachingFormat.decimal(last, fractionDigits: 1)) \(weightUnit.label) (\(sign)\(CoachingFormat.decimal(delta, fractionDigits: 1)) \(weightUnit.label))."
            )
        }
        if let targetDisplay {
            parts.append(
                "Goal \(CoachingFormat.decimal(targetDisplay, fractionDigits: 1)) \(weightUnit.label).")
        }
        if let projected = projectionPoints.last, let weight = projected.projection {
            parts.append(
                "Goal pace (projected) \(CoachingFormat.decimal(weight, fractionDigits: 1)) \(weightUnit.label) on \(CoachingFormat.fullDate(projected.plainDate))."
            )
        }
        return parts.joined(separator: " ")
    }
}

/// Adaptive energy expenditure and logged intake chart with explicit uncertainty ribbon,
/// solid-vs-dashed paused segments, measured dots vs estimated rings, and interactive day scrubbing.
struct ExpenditureIntakeChartView: View {
    let series: [CoachingDailyStateOut]
    let latestState: CoachingDailyStateOut?
    let expenditureStatus: CoachingExpenditureStatus
    let lastExpenditureUpdateDate: PlainDate?
    var activeTargetKcal: Int? = nil

    @State private var showImportedBenchmark = true
    @State private var selectedDate: Date?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private struct DayPoint: Identifiable {
        let id: String
        let date: Date
        let plainDate: PlainDate
        let expenditure: Double?
        let uncertainty: Double?
        let lowBand: Double?
        let highBand: Double?
        let intake: Double?
        let completeness: DayCompletenessKind
        let hasEstimates: Bool
        let status: CoachingExpenditureStatus
        let lastUpdated: PlainDate?
        let confidence: CoachingConfidence
        let benchmarkExpenditure: Double?
    }

    private struct ExpenditureRun: Identifiable {
        let id: String
        let status: CoachingExpenditureStatus
        var points: [DayPoint]
    }

    private var points: [DayPoint] {
        var lastUpdated: PlainDate?
        return series.compactMap { day in
            guard let date = HouseholdDay.date(from: day.date.rawValue) else { return nil }
            if let lastExpenditureUpdateDate, lastExpenditureUpdateDate.rawValue <= day.date.rawValue {
                lastUpdated = lastExpenditureUpdateDate
            } else if case .value(let update?) = day.updateBreakdown {
                lastUpdated = update.date
            }
            let exp = day.expenditureKcal
            let unc = day.expenditureStatus == .active ? day.expenditureUncertaintyKcal : nil
            let low = exp.flatMap { e in unc.map { max(0, e - $0) } }
            let high = exp.flatMap { e in unc.map { e + $0 } }
            // Fasting is an intentional zero. Other zero or missing values have no intake mark.
            let plottedIntake: Double? =
                switch day.dayCompleteness {
                case .untracked: nil
                case .fasting: 0
                default: day.intakeKcal.flatMap { $0 > 0 ? $0 : nil }
                }
            return DayPoint(
                id: day.date.rawValue,
                date: date,
                plainDate: day.date,
                expenditure: exp,
                uncertainty: day.expenditureUncertaintyKcal,
                lowBand: low,
                highBand: high,
                intake: plottedIntake,
                completeness: day.dayCompleteness,
                hasEstimates: day.hasEstimates,
                status: day.expenditureStatus,
                lastUpdated: lastUpdated,
                confidence: day.confidence,
                benchmarkExpenditure: day.benchmarks?.expenditureKcal
            )
        }
    }

    private var expenditureRuns: [ExpenditureRun] {
        var runs: [ExpenditureRun] = []
        var previous: DayPoint?
        for point in points {
            guard point.expenditure != nil else {
                previous = nil
                continue
            }
            if previous != nil, runs.last?.status == point.status {
                runs[runs.count - 1].points.append(point)
            } else {
                let bridge = previous.map { [$0] } ?? []
                runs.append(ExpenditureRun(id: point.id, status: point.status, points: bridge + [point]))
            }
            previous = point
        }
        return runs
    }

    private func expenditureLabel(_ status: CoachingExpenditureStatus) -> String {
        switch status {
        case .active: "Expenditure"
        case .initialBaseline: "Initial baseline"
        case .held: "Held (paused)"
        case .none, .unrecognized: "Expenditure estimate"
        }
    }

    private func expenditureColor(_ status: CoachingExpenditureStatus) -> Color {
        switch status {
        case .active: CubbyTokens.interaction
        case .initialBaseline: CubbyTokens.graphiteSecondary
        case .held, .none, .unrecognized: CubbyTokens.interaction.opacity(0.6)
        }
    }

    private var selectedPoint: DayPoint? {
        guard let selectedDate, !points.isEmpty else { return nil }
        return points.min {
            abs($0.date.timeIntervalSince(selectedDate)) < abs($1.date.timeIntervalSince(selectedDate))
        }
    }

    private var hasExpenditure: Bool {
        points.contains { $0.expenditure != nil }
    }

    private var hasIntake: Bool {
        points.contains { $0.intake != nil }
    }

    private var benchmarkPoints: [DayPoint] {
        points.filter { $0.benchmarkExpenditure != nil }
    }

    private var hasMeasuredIntake: Bool {
        points.contains {
            $0.intake != nil && $0.completeness != .fasting && $0.completeness != .partial
                && $0.completeness != .uncertain && !$0.hasEstimates
        }
    }

    private var completeOrFastingCount: Int {
        points.filter { $0.completeness == .complete || $0.completeness == .fasting }.count
    }

    private var estimatedCount: Int {
        points.filter {
            $0.intake != nil && $0.completeness != .fasting && $0.completeness != .partial
                && $0.completeness != .uncertain && $0.hasEstimates
        }.count
    }

    private var partialOrUncertainCount: Int {
        points.filter {
            ($0.completeness == .partial || $0.completeness == .uncertain) && $0.intake != nil
        }.count
    }

    private var yDomain: ClosedRange<Double> {
        var values: [Double] = []
        for point in points {
            if let exp = point.expenditure { values.append(exp) }
            if let low = point.lowBand { values.append(low) }
            if let high = point.highBand { values.append(high) }
            if let intake = point.intake {
                values.append(intake)
            }
            if showImportedBenchmark, let bench = point.benchmarkExpenditure { values.append(bench) }
        }
        if let activeTargetKcal, !values.isEmpty {
            values.append(Double(activeTargetKcal))
        }
        guard let minVal = values.min(), let maxVal = values.max() else {
            return 1000...3000
        }
        let lower = max(0, (minVal - 220).rounded(.down))
        let upper = (maxVal + 220).rounded(.up)
        return lower...max(upper, lower + 400)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            header
            if !hasExpenditure && !hasIntake && (!showImportedBenchmark || benchmarkPoints.isEmpty) {
                sparseNote(
                    icon: .calories,
                    title: "No energy balance data yet",
                    detail:
                        "Log complete food days and scale weigh-ins to estimate adaptive expenditure. Missing days stay blank rather than zero."
                )
            } else {
                if let selected = selectedPoint {
                    selectionReadout(selected)
                }
                chart
                    .dynamicTypeSize(...DynamicTypeSize.xxLarge)
                legend
                Text(assumptions)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var assumptions: String {
        let hasMargin = expenditureRuns.contains { run in run.points.contains { $0.lowBand != nil } }
        return [CoachingFormat.pointIntakeNote, hasMargin ? CoachingFormat.modelMarginNote : nil]
            .compactMap { $0 }.joined(separator: " ")
    }

    private var header: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                titleBlock
                Spacer(minLength: CubbyTokens.Space.sm)
                if !benchmarkPoints.isEmpty { benchmarkToggle }
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                titleBlock
                if !benchmarkPoints.isEmpty { benchmarkToggle }
            }
        }
    }

    private var titleBlock: some View {
        Text("Expenditure & intake")
            .font(.cubbyTitle)
            .foregroundStyle(CubbyTokens.foreground)
            .accessibilityAddTraits(.isHeader)
    }

    private var benchmarkToggle: some View {
        Toggle("Imported benchmark", isOn: $showImportedBenchmark)
            .toggleStyle(.switch)
            .controlSize(.mini)
            .font(.caption)
    }

    private func selectionReadout(_ point: DayPoint) -> some View {
        WellInset {
            VStack(alignment: .leading, spacing: 2) {
                WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                    Text(CoachingFormat.weekdayDay(point.plainDate))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                    if let exp = point.expenditure {
                        let unc =
                            point.status == .active
                            ? point.uncertainty.map { " · \(CoachingFormat.modelMargin($0))" }
                                ?? ""
                            : ""
                        Text("\(expenditureLabel(point.status)) \(CoachingFormat.kcal(exp))\(unc)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(expenditureColor(point.status))
                    }
                }
                WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
                    if point.status == .held, let updated = CoachingFormat.lastUpdated(point.lastUpdated) {
                        Text(updated)
                            .font(.caption2)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                    if showImportedBenchmark, let imported = point.benchmarkExpenditure {
                        Text("Imported \(CoachingFormat.kcal(imported))")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                    if point.completeness == .fasting {
                        Text("Fasting (0 kcal)")
                            .font(.caption2)
                            .foregroundStyle(CubbyTokens.info)
                    } else if let intake = point.intake {
                        let kind =
                            point.completeness == .partial || point.completeness == .uncertain
                            ? CoachingFormat.completenessLabel(point.completeness)
                            : (point.hasEstimates ? "Includes estimates" : "Logged")
                        Text("Intake \(CoachingFormat.kcal(intake)) · \(kind)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    } else {
                        Text("\(CoachingFormat.completenessLabel(point.completeness)) · No calories recorded")
                            .font(.caption2)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    if point.status == .active {
                        Text(CoachingFormat.confidenceLabel(point.confidence))
                            .font(.caption2)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var chart: some View {
        let selected = selectedPoint
        return Chart {
            if let activeTargetKcal {
                RuleMark(y: .value("Current weekly average", Double(activeTargetKcal)))
                    .foregroundStyle(CubbyTokens.graphiteSecondary.opacity(0.65))
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 4]))
            }

            if let selected {
                RuleMark(x: .value("Selected date", selected.date))
                    .foregroundStyle(CubbyTokens.hairlineStrong)
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                    .accessibilityHidden(true)
            }

            ForEach(expenditureRuns) { run in
                if run.status == .active {
                    ForEach(run.points) { point in
                        if let low = point.lowBand, let high = point.highBand {
                            AreaMark(
                                x: .value("Date", point.date),
                                yStart: .value("Lower bound", low),
                                yEnd: .value("Upper bound", high),
                                series: .value("Update run", run.id)
                            )
                            .foregroundStyle(CubbyTokens.interaction.opacity(0.12))
                            .interpolationMethod(.monotone)
                        }
                    }
                }
            }

            if showImportedBenchmark {
                ForEach(benchmarkPoints) { point in
                    if let bench = point.benchmarkExpenditure {
                        if benchmarkPoints.count == 1 {
                            PointMark(x: .value("Date", point.date), y: .value("Imported expenditure", bench))
                                .foregroundStyle(CubbyTokens.categoryRamp[1])
                        } else {
                            LineMark(
                                x: .value("Date", point.date),
                                y: .value("Imported expenditure", bench),
                                series: .value("Series", "Imported benchmark")
                            )
                            .foregroundStyle(CubbyTokens.categoryRamp[1])
                            .lineStyle(StrokeStyle(lineWidth: 1.5, dash: [5, 4]))
                            .interpolationMethod(.monotone)
                        }
                    }
                }
            }

            ForEach(expenditureRuns) { run in
                ForEach(run.points) { point in
                    if let exp = point.expenditure {
                        if run.points.count == 1 {
                            PointMark(x: .value("Date", point.date), y: .value("Expenditure", exp))
                                .foregroundStyle(expenditureColor(run.status))
                        } else {
                            LineMark(
                                x: .value("Date", point.date),
                                y: .value("Expenditure", exp),
                                series: .value("Series", run.id)
                            )
                            .foregroundStyle(expenditureColor(run.status))
                            .lineStyle(
                                StrokeStyle(
                                    lineWidth: run.status == .active ? 2.5 : 1.8,
                                    lineCap: .round, lineJoin: .round,
                                    dash: run.status == .active ? [] : [5, 4]
                                )
                            )
                            .interpolationMethod(.monotone)
                        }
                    }
                }
            }

            ForEach(points) { point in
                let isSelected = selected?.id == point.id
                if point.completeness == .fasting {
                    PointMark(
                        x: .value("Date", point.date),
                        y: .value("Fasting", 0.0)
                    )
                    .symbol(.diamond)
                    .symbolSize(isSelected ? 54 : 30)
                    .foregroundStyle(CubbyTokens.info)
                } else if let intake = point.intake {
                    let dotSize: CGFloat = isSelected ? 10 : 7.5
                    PointMark(
                        x: .value("Date", point.date),
                        y: .value("Intake", intake)
                    )
                    .symbol {
                        if point.completeness == .partial || point.completeness == .uncertain {
                            Circle()
                                .fill(CubbyTokens.surface)
                                .overlay(
                                    Circle().strokeBorder(
                                        CubbyTokens.warning,
                                        style: StrokeStyle(lineWidth: 1.75, dash: [2.5, 1.5])
                                    )
                                )
                                .frame(width: dotSize, height: dotSize)
                        } else if point.hasEstimates {
                            Circle()
                                .fill(CubbyTokens.surface)
                                .overlay(
                                    Circle().strokeBorder(
                                        CubbyTokens.categoryRamp[2],
                                        lineWidth: 2
                                    )
                                )
                                .frame(width: dotSize, height: dotSize)
                        } else {
                            Circle()
                                .fill(CubbyTokens.categoryRamp[2])
                                .overlay(
                                    Circle().strokeBorder(
                                        CubbyTokens.surface,
                                        lineWidth: isSelected ? 2 : 1.5
                                    )
                                )
                                .frame(width: dotSize, height: dotSize)
                        }
                    }
                }
            }
        }
        .chartYScale(domain: yDomain)
        .chartXSelection(value: $selectedDate)
        .chartXAxis {
            AxisMarks(values: .automatic(desiredCount: dynamicTypeSize.isAccessibilitySize ? 3 : 4)) {
                value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                    .foregroundStyle(CubbyTokens.hairline)
                if let date = value.as(Date.self) {
                    AxisValueLabel {
                        Text(DatePresentation.format(date, as: .monthDay))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
        }
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                    .foregroundStyle(CubbyTokens.hairline)
                if let number = value.as(Double.self) {
                    AxisValueLabel {
                        Text(ValueFormat.count(number.rounded(), maxFractionDigits: 0))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
        }
        .frame(height: dynamicTypeSize.isAccessibilitySize ? 210 : 184)
        .accessibilityRepresentation {
            VStack {
                Text("Adaptive expenditure and daily intake chart")
                    .accessibilityValue(accessibilitySummary)
                ForEach(points) { point in
                    selectionReadout(point)
                }
            }
        }
    }

    private var legend: some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            expenditureLegend(.active)
            expenditureLegend(.initialBaseline)
            expenditureLegend(.held)
            if let other = expenditureRuns.first(where: {
                $0.status != .active && $0.status != .initialBaseline && $0.status != .held
            }) {
                expenditureLegend(other.status)
            }
            if hasMeasuredIntake {
                legendItem(color: CubbyTokens.categoryRamp[2], label: "Logged intake", style: .dot)
            }
            if estimatedCount > 0 {
                legendItem(color: CubbyTokens.categoryRamp[2], label: "Includes estimates", style: .ring)
            }
            if partialOrUncertainCount > 0 {
                legendItem(
                    color: CubbyTokens.warning, label: "Partial / uncertain", style: .dashedRing)
            }
            if let activeTargetKcal {
                legendItem(
                    color: CubbyTokens.graphiteSecondary,
                    label: "Current weekly average \(CoachingFormat.kcal(activeTargetKcal))",
                    style: .dashed
                )
            }
            if points.contains(where: { $0.completeness == .fasting }) {
                legendItem(color: CubbyTokens.info, label: "Fasting (0 kcal)", style: .diamond)
            }
            if showImportedBenchmark, !benchmarkPoints.isEmpty {
                legendItem(
                    color: CubbyTokens.categoryRamp[1], label: "Imported",
                    style: benchmarkPoints.count == 1 ? .dot : .dashed)
            }
        }
    }

    @ViewBuilder private func expenditureLegend(_ status: CoachingExpenditureStatus) -> some View {
        let runs = expenditureRuns.filter { $0.status == status }
        if !runs.isEmpty {
            let hasBand = runs.contains { $0.points.filter { $0.lowBand != nil }.count > 1 }
            let hasLine = runs.contains { $0.points.count > 1 }
            legendItem(
                color: expenditureColor(status),
                label: expenditureLabel(status) + (hasBand ? " (band is the model margin)" : ""),
                style: hasLine ? (status == .active ? .line : .dashed) : .dot
            )
        }
    }

    private var accessibilitySummary: String {
        let status = CoachingFormat.expenditureCaption(
            status: expenditureStatus, updatedOn: lastExpenditureUpdateDate, state: latestState
        )
        var parts = [status + "."]
        if let exp = latestState?.expenditureKcal {
            parts.append("Latest expenditure \(CoachingFormat.kcal(exp)).")
        }
        parts.append("\(completeOrFastingCount) valid logged intake days shown.")
        if estimatedCount > 0 {
            parts.append("\(estimatedCount) with estimated foods.")
        }
        if partialOrUncertainCount > 0 {
            parts.append("\(partialOrUncertainCount) partial or uncertain days.")
        }
        return parts.joined(separator: " ")
    }
}

// MARK: - Shared chart chrome

private enum LegendMarkStyle {
    case line, dashed, dotted, dot, ring, dashedRing, diamond
}

private func legendItem(color: Color, label: String, style: LegendMarkStyle) -> some View {
    HStack(spacing: CubbyTokens.Space.xs) {
        Group {
            switch style {
            case .line:
                Capsule().fill(color).frame(width: 14, height: 3)
            case .dashed:
                HStack(spacing: 2) {
                    Capsule().fill(color).frame(width: 6, height: 2)
                    Capsule().fill(color).frame(width: 6, height: 2)
                }
            case .dotted:
                HStack(spacing: 3) {
                    ForEach(0..<3) { _ in
                        Circle().fill(color).frame(width: 2, height: 2)
                    }
                }
            case .dot:
                Circle().fill(color).frame(width: 7.5, height: 7.5)
            case .ring:
                Circle()
                    .fill(CubbyTokens.surface)
                    .overlay(Circle().strokeBorder(color, lineWidth: 1.75))
                    .frame(width: 7.5, height: 7.5)
            case .dashedRing:
                Circle()
                    .fill(CubbyTokens.surface)
                    .overlay(
                        Circle().strokeBorder(
                            color, style: StrokeStyle(lineWidth: 1.5, dash: [2, 1.5]))
                    )
                    .frame(width: 7.5, height: 7.5)
            case .diamond:
                Rectangle()
                    .fill(color)
                    .frame(width: 6.5, height: 6.5)
                    .rotationEffect(.degrees(45))
            }
        }
        .accessibilityHidden(true)
        Text(label)
            .font(.caption)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .fixedSize(horizontal: false, vertical: true)
    }
    .accessibilityElement(children: .combine)
}

private func sparseNote(icon: CubbyIcon, title: String, detail: String) -> some View {
    WellInset {
        HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
            Image(icon)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(CubbyTokens.foreground)
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
    .accessibilityElement(children: .combine)
}

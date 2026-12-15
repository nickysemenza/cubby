import Charts
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// Weight trend chart: measured scale weigh-in dots, smoothed trend estimate line,
/// optional target reference line, interactive day scrubbing, and optional imported benchmark.
struct WeightTrendChartView: View {
    let series: [CoachingDailyStateOut]
    let targetWeightKg: Double?
    let weightUnit: CoachingWeightUnit
    var hasHistoricalData: Bool = false

    @State private var showImportedBenchmark = false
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

    private var selectedPoint: Point? {
        guard let selectedDate, !points.isEmpty else { return nil }
        return points.min {
            abs($0.date.timeIntervalSince(selectedDate)) < abs($1.date.timeIntervalSince(selectedDate))
        }
    }

    private var hasBenchmarks: Bool {
        points.contains { $0.benchmarkTrend != nil }
    }

    private var scaleCount: Int {
        points.filter { $0.scaleWeight != nil }.count
    }

    private var trendPoints: [Point] {
        points.filter { $0.trendWeight != nil }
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
            if points.isEmpty {
                sparseNote(
                    icon: .weight,
                    title: "No weigh-ins in this range",
                    detail: hasHistoricalData
                        ? "Scale weights from Apple Health or imported history appear here once available. Missing days stay blank."
                        : "Scale weights from Apple Health appear here once synced. Missing days stay blank."
                )
            } else if trendPoints.count < 2, scaleCount < 2 {
                if let only = points.first {
                    let valueText =
                        only.scaleWeight.map {
                            "\(CoachingFormat.decimal($0, fractionDigits: 1)) \(weightUnit.label)"
                        }
                        ?? only.trendWeight.map {
                            "\(CoachingFormat.decimal($0, fractionDigits: 1)) \(weightUnit.label)"
                        }
                        ?? "—"
                    sparseNote(
                        icon: .weight,
                        title:
                            "One weigh-in logged (\(valueText) on \(CoachingFormat.shortDay(only.plainDate)))",
                        detail:
                            "Trend smoothing begins as additional weigh-ins arrive. Single-day water shifts are damped automatically."
                    )
                }
            } else {
                if let selected = selectedPoint {
                    selectionReadout(selected)
                }
                chart
                    .dynamicTypeSize(...DynamicTypeSize.xxLarge)
                legend
            }
        }
    }

    private func selectionReadout(_ point: Point) -> some View {
        WellInset {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    Text(CoachingFormat.weekdayDay(point.plainDate))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                    Spacer()
                    if let trend = point.trendWeight {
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
                    } else {
                        Text("No weigh-in · Carried trend")
                            .font(.caption2)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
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
                if hasBenchmarks { benchmarkToggle }
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                titleBlock
                if hasBenchmarks { benchmarkToggle }
            }
        }
    }

    private var titleBlock: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            Text("Weight trend")
                .font(.cubbyTitle)
                .foregroundStyle(CubbyTokens.foreground)
                .accessibilityAddTraits(.isHeader)
            if scaleCount > 0 {
                Text("\(scaleCount) weigh-in\(scaleCount == 1 ? "" : "s")")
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
            .fixedSize()
    }

    private var chart: some View {
        Chart {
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

            if let selected = selectedPoint {
                RuleMark(x: .value("Selected date", selected.date))
                    .foregroundStyle(CubbyTokens.hairlineStrong)
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                    .accessibilityHidden(true)
            }

            if showImportedBenchmark {
                ForEach(points) { point in
                    if let benchmark = point.benchmarkTrend {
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

            ForEach(points) { point in
                if let trend = point.trendWeight {
                    LineMark(
                        x: .value("Date", point.date),
                        y: .value("Trend weight", trend),
                        series: .value("Series", "Computed trend")
                    )
                    .foregroundStyle(CubbyTokens.interaction)
                    .lineStyle(StrokeStyle(lineWidth: 2.5, lineCap: .round, lineJoin: .round))
                    .interpolationMethod(.monotone)
                }
            }

            ForEach(points) { point in
                if let scale = point.scaleWeight {
                    let isSelected = selectedPoint?.id == point.id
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
                ForEach(points) { point in
                    selectionReadout(point)
                }
            }
        }
    }

    private var legend: some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            legendItem(color: CubbyTokens.interaction, label: "Trend estimate", style: .line)
            legendItem(color: CubbyTokens.categoryRamp[3], label: "Measured weigh-in", style: .dot)
            if targetDisplay != nil {
                legendItem(color: CubbyTokens.positive, label: "Goal", style: .dashed)
            }
            if showImportedBenchmark, hasBenchmarks {
                legendItem(color: CubbyTokens.categoryRamp[1], label: "Imported", style: .dashed)
            }
        }
    }

    private var accessibilitySummary: String {
        let firstTrend = trendPoints.first?.trendWeight
        let lastTrend = trendPoints.last?.trendWeight
        var parts: [String] = ["\(scaleCount) scale weigh-ins."]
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
        return parts.joined(separator: " ")
    }
}

/// Adaptive energy expenditure and logged intake chart with explicit uncertainty ribbon,
/// solid-vs-dashed paused segments, measured dots vs estimated rings, and interactive day scrubbing.
struct ExpenditureIntakeChartView: View {
    let series: [CoachingDailyStateOut]
    let latestState: CoachingDailyStateOut?
    var activeTargetKcal: Int? = nil

    @State private var showImportedBenchmark = false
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
        let isHeld: Bool
        let holdReason: CoachingHoldReason?
        let confidence: CoachingConfidence
        let benchmarkExpenditure: Double?
    }

    private struct ExpenditureRun: Identifiable {
        let id: String
        let isHeld: Bool
        let points: [DayPoint]
    }

    private var points: [DayPoint] {
        series.compactMap { day in
            guard let date = HouseholdDay.date(from: day.date.rawValue) else { return nil }
            let exp = day.expenditureKcal
            let unc = day.expenditureUncertaintyKcal.map { min($0, 600) }
            let low = exp.flatMap { e in unc.map { max(0, e - $0) } }
            let high = exp.flatMap { e in unc.map { e + $0 } }
            // Never plot untracked/missing days as 0 kcal; only explicit fasting is 0.
            let plottedIntake: Double? =
                switch day.dayCompleteness {
                case .untracked: nil
                case .fasting: 0
                default: day.intakeKcal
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
                isHeld: day.isHeld,
                holdReason: day.holdReason,
                confidence: day.confidence,
                benchmarkExpenditure: day.benchmarks?.expenditureKcal
            )
        }
    }

    private var expenditureRuns: [ExpenditureRun] {
        let defined = points.filter { $0.expenditure != nil }
        guard !defined.isEmpty else { return [] }
        var runs: [ExpenditureRun] = []
        for point in defined {
            if let last = runs.last, last.isHeld == point.isHeld {
                runs[runs.count - 1] = ExpenditureRun(
                    id: last.id,
                    isHeld: last.isHeld,
                    points: last.points + [point]
                )
            } else if let bridge = runs.last?.points.last {
                runs.append(
                    ExpenditureRun(
                        id: "\(point.id)-\(point.isHeld ? "paused" : "active")",
                        isHeld: point.isHeld,
                        points: [bridge, point]
                    )
                )
            } else {
                runs.append(
                    ExpenditureRun(
                        id: "\(point.id)-\(point.isHeld ? "paused" : "active")",
                        isHeld: point.isHeld,
                        points: [point]
                    )
                )
            }
        }
        return runs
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

    private var hasBenchmarks: Bool {
        points.contains { $0.benchmarkExpenditure != nil }
    }

    private var hasPausedDays: Bool {
        points.contains { $0.expenditure != nil && $0.isHeld }
    }

    private var completeOrFastingCount: Int {
        points.filter { $0.completeness == .complete || $0.completeness == .fasting }.count
    }

    private var estimatedCount: Int {
        points.filter { $0.completeness == .complete && $0.hasEstimates && $0.intake != nil }.count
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
            if let intake = point.intake, intake > 0 || point.completeness == .fasting {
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
            if let latest = latestState, latest.expenditureKcal != nil, latest.isHeld {
                holdBanner(latest)
            }
            if !hasExpenditure && !hasIntake {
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
            }
        }
    }

    private var header: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                titleBlock
                Spacer(minLength: CubbyTokens.Space.sm)
                if hasBenchmarks { benchmarkToggle }
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                titleBlock
                if hasBenchmarks { benchmarkToggle }
            }
        }
    }

    private var titleBlock: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text("Expenditure & intake")
                .font(.cubbyTitle)
                .foregroundStyle(CubbyTokens.foreground)
                .accessibilityAddTraits(.isHeader)
            if let latest = latestState, latest.expenditureKcal != nil {
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                    if latest.isHeld {
                        StatusPill(
                            text: CoachingFormat.holdBadgeLabel(latest.holdReason),
                            tone: .warning,
                            symbol: .paused
                        )
                    }
                    StatusPill(
                        text: CoachingFormat.confidenceLabel(latest.confidence),
                        tone: CoachingFormat.confidenceTone(latest.confidence)
                    )
                }
            }
        }
    }

    private var benchmarkToggle: some View {
        Toggle("Imported benchmark", isOn: $showImportedBenchmark)
            .toggleStyle(.switch)
            .controlSize(.mini)
            .font(.caption)
            .fixedSize()
    }

    private func holdBanner(_ latest: CoachingDailyStateOut) -> some View {
        WellInset {
            HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                Image(.paused)
                    .foregroundStyle(CubbyTokens.warningInk)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(CoachingFormat.holdBadgeLabel(latest.holdReason))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                    Text(CoachingFormat.holdReasonLabel(latest.holdReason))
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func selectionReadout(_ point: DayPoint) -> some View {
        WellInset {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    Text(CoachingFormat.weekdayDay(point.plainDate))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                    Spacer()
                    if let exp = point.expenditure {
                        let unc =
                            point.uncertainty.map {
                                " ± \(CoachingFormat.kcalNumber(Int($0.rounded())))"
                            } ?? ""
                        Text("\(point.isHeld ? "Paused" : "Exp.") \(CoachingFormat.kcal(exp))\(unc)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(point.isHeld ? CubbyTokens.warningInk : CubbyTokens.interaction)
                    }
                }
                WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
                    if point.completeness == .fasting {
                        Text("Fasting (0 kcal)")
                            .font(.caption2)
                            .foregroundStyle(CubbyTokens.info)
                    } else if let intake = point.intake {
                        let kind =
                            point.completeness == .complete
                            ? (point.hasEstimates ? "Includes estimates" : "Measured")
                            : CoachingFormat.completenessLabel(point.completeness)
                        Text("Intake \(CoachingFormat.kcal(intake)) · \(kind)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    } else {
                        Text("\(CoachingFormat.completenessLabel(point.completeness)) · No calories recorded")
                            .font(.caption2)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    Text(CoachingFormat.confidenceLabel(point.confidence))
                        .font(.caption2)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var chart: some View {
        Chart {
            if let activeTargetKcal {
                RuleMark(y: .value("Current weekly average", Double(activeTargetKcal)))
                    .foregroundStyle(CubbyTokens.graphiteSecondary.opacity(0.65))
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 4]))
            }

            if let selected = selectedPoint {
                RuleMark(x: .value("Selected date", selected.date))
                    .foregroundStyle(CubbyTokens.hairlineStrong)
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                    .accessibilityHidden(true)
            }

            ForEach(points) { point in
                if let low = point.lowBand, let high = point.highBand {
                    AreaMark(
                        x: .value("Date", point.date),
                        yStart: .value("Lower bound", low),
                        yEnd: .value("Upper bound", high)
                    )
                    .foregroundStyle(CubbyTokens.interaction.opacity(0.12))
                    .interpolationMethod(.monotone)
                }
            }

            if showImportedBenchmark {
                ForEach(points) { point in
                    if let bench = point.benchmarkExpenditure {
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

            ForEach(expenditureRuns) { run in
                ForEach(run.points) { point in
                    if let exp = point.expenditure {
                        LineMark(
                            x: .value("Date", point.date),
                            y: .value("Expenditure", exp),
                            series: .value("Series", run.id)
                        )
                        .foregroundStyle(CubbyTokens.interaction.opacity(run.isHeld ? 0.78 : 1))
                        .lineStyle(
                            run.isHeld
                                ? StrokeStyle(
                                    lineWidth: 2.25, lineCap: .round, lineJoin: .round, dash: [5, 4])
                                : StrokeStyle(lineWidth: 2.5, lineCap: .round, lineJoin: .round)
                        )
                        .interpolationMethod(.monotone)
                    }
                }
            }

            ForEach(points) { point in
                let isSelected = selectedPoint?.id == point.id
                if point.completeness == .fasting {
                    PointMark(
                        x: .value("Date", point.date),
                        y: .value("Fasting", 0.0)
                    )
                    .symbol(.diamond)
                    .symbolSize(isSelected ? 54 : 30)
                    .foregroundStyle(CubbyTokens.info)
                } else if let intake = point.intake, intake > 0 {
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
            legendItem(
                color: CubbyTokens.interaction,
                label: latestState?.isHeld == true ? "Expenditure (paused)" : "Expenditure (± band)",
                style: latestState?.isHeld == true ? .dashed : .line
            )
            legendItem(color: CubbyTokens.categoryRamp[2], label: "Measured intake", style: .dot)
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
            if hasPausedDays && latestState?.isHeld != true {
                legendItem(color: CubbyTokens.interaction, label: "Paused days", style: .dashed)
            }
            if showImportedBenchmark, hasBenchmarks {
                legendItem(color: CubbyTokens.categoryRamp[1], label: "Imported", style: .dashed)
            }
        }
    }

    private var accessibilitySummary: String {
        var parts: [String] = []
        if let latest = latestState, let exp = latest.expenditureKcal {
            let uncText =
                latest.expenditureUncertaintyKcal.map {
                    " plus or minus \(CoachingFormat.kcal($0))"
                } ?? ""
            parts.append("Latest expenditure \(CoachingFormat.kcal(exp))\(uncText).")
        } else {
            parts.append("No expenditure estimate yet.")
        }
        if let latest = latestState {
            parts.append("\(CoachingFormat.confidenceLabel(latest.confidence)).")
            if latest.isHeld {
                parts.append(CoachingFormat.holdReasonLabel(latest.holdReason))
            }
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
    case line, dashed, dot, ring, dashedRing, diamond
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

import Charts
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// Weight trend chart: raw scale weigh-ins, causal Huber-damped trend line, optional target
/// reference line, and optional separate imported benchmark overlay.
struct WeightTrendChartView: View {
    let series: [CoachingDailyStateOut]
    let targetWeightKg: Double?
    let weightUnit: CoachingWeightUnit

    @State private var showImportedBenchmark = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private struct Point: Identifiable {
        let id: String
        let date: Date
        let plainDate: PlainDate
        let scaleWeight: Double?
        let trendWeight: Double?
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
                trendWeight: trend,
                benchmarkTrend: benchmark
            )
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
                    detail:
                        "Scale weights from Apple Health (InBody preferred) or imported history appear here once available."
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
                            "Causal trend smoothing begins as additional weigh-ins arrive. Single-day water shifts are damped automatically."
                    )
                }
            } else {
                chart
                legend
            }
        }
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

            ForEach(points) { point in
                if let scale = point.scaleWeight {
                    PointMark(
                        x: .value("Date", point.date),
                        y: .value("Scale weight", scale)
                    )
                    .symbolSize(26)
                    .foregroundStyle(CubbyTokens.graphiteSecondary.opacity(0.6))
                }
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
        }
        .chartYScale(domain: yDomain)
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
        .frame(height: dynamicTypeSize.isAccessibilitySize ? 210 : 176)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Weight trend chart")
        .accessibilityValue(accessibilitySummary)
    }

    private var legend: some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            legendItem(color: CubbyTokens.interaction, label: "Trend", style: .line)
            legendItem(color: CubbyTokens.graphiteSecondary.opacity(0.7), label: "Scale", style: .dot)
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
/// hold/sparse explanations, and completeness-aware intake encoding (never treating missing as zero).
struct ExpenditureIntakeChartView: View {
    let series: [CoachingDailyStateOut]
    let latestState: CoachingDailyStateOut?

    @State private var showImportedBenchmark = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private struct DayPoint: Identifiable {
        let id: String
        let date: Date
        let plainDate: PlainDate
        let expenditure: Double?
        let lowBand: Double?
        let highBand: Double?
        let intake: Double?
        let completeness: DayCompletenessKind
        let benchmarkExpenditure: Double?
    }

    private var points: [DayPoint] {
        series.compactMap { day in
            guard let date = HouseholdDay.date(from: day.date.rawValue) else { return nil }
            let exp = day.expenditureKcal
            let unc = day.expenditureUncertaintyKcal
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
                lowBand: low,
                highBand: high,
                intake: plottedIntake,
                completeness: day.dayCompleteness,
                benchmarkExpenditure: day.benchmarks?.expenditureKcal
            )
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

    private var completeOrFastingCount: Int {
        points.filter { $0.completeness == .complete || $0.completeness == .fasting }.count
    }

    private var partialOrUncertainCount: Int {
        points.filter { $0.completeness == .partial || $0.completeness == .uncertain }.count
    }

    private var yDomain: ClosedRange<Double> {
        var values: [Double] = []
        for point in points {
            if let exp = point.expenditure { values.append(exp) }
            if let low = point.lowBand { values.append(low) }
            if let high = point.highBand { values.append(high) }
            if let intake = point.intake, intake > 0 { values.append(intake) }
            if showImportedBenchmark, let bench = point.benchmarkExpenditure { values.append(bench) }
        }
        guard let minVal = values.min(), let maxVal = values.max() else {
            return 1000...3000
        }
        let lower = max(0, (minVal - 250).rounded(.down))
        let upper = (maxVal + 250).rounded(.up)
        return lower...max(upper, lower + 400)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            header
            if let latest = latestState, latest.isHeld {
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
                chart
                legend
            }
        }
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
            Text("Expenditure & intake")
                .font(.cubbyTitle)
                .foregroundStyle(CubbyTokens.foreground)
                .accessibilityAddTraits(.isHeader)
            if let latest = latestState {
                StatusPill(
                    text: CoachingFormat.confidenceLabel(latest.confidence),
                    tone: CoachingFormat.confidenceTone(latest.confidence)
                )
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
                    .foregroundStyle(CubbyTokens.warning)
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

    private var chart: some View {
        Chart {
            ForEach(points) { point in
                if let intake = point.intake, intake > 0 {
                    BarMark(
                        x: .value("Date", point.date, unit: .day),
                        y: .value("Intake", intake)
                    )
                    .foregroundStyle(intakeColor(for: point.completeness))
                    .cornerRadius(2)
                } else if point.completeness == .fasting {
                    PointMark(
                        x: .value("Date", point.date),
                        y: .value("Fasting", yDomain.lowerBound)
                    )
                    .symbol(.diamond)
                    .symbolSize(24)
                    .foregroundStyle(CubbyTokens.info)
                }
            }

            ForEach(points) { point in
                if let low = point.lowBand, let high = point.highBand {
                    AreaMark(
                        x: .value("Date", point.date),
                        yStart: .value("Lower bound", low),
                        yEnd: .value("Upper bound", high)
                    )
                    .foregroundStyle(CubbyTokens.interaction.opacity(0.14))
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

            ForEach(points) { point in
                if let exp = point.expenditure {
                    LineMark(
                        x: .value("Date", point.date),
                        y: .value("Expenditure", exp),
                        series: .value("Series", "Adaptive expenditure")
                    )
                    .foregroundStyle(CubbyTokens.interaction)
                    .lineStyle(StrokeStyle(lineWidth: 2.5, lineCap: .round, lineJoin: .round))
                    .interpolationMethod(.monotone)
                }
            }
        }
        .chartYScale(domain: yDomain)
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
        .frame(height: dynamicTypeSize.isAccessibilitySize ? 210 : 176)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Adaptive expenditure and daily intake chart")
        .accessibilityValue(accessibilitySummary)
    }

    private func intakeColor(for completeness: DayCompletenessKind) -> Color {
        switch completeness {
        case .complete: CubbyTokens.positive.opacity(0.32)
        case .partial, .uncertain: CubbyTokens.warning.opacity(0.55)
        default: CubbyTokens.graphiteSecondary.opacity(0.25)
        }
    }

    private var legend: some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            legendItem(color: CubbyTokens.interaction, label: "Expenditure (± band)", style: .line)
            legendItem(color: CubbyTokens.positive.opacity(0.5), label: "Complete intake", style: .swatch)
            if partialOrUncertainCount > 0 {
                legendItem(
                    color: CubbyTokens.warning.opacity(0.75), label: "Partial/uncertain", style: .swatch)
            }
            if points.contains(where: { $0.completeness == .fasting }) {
                legendItem(color: CubbyTokens.info, label: "Fasting (0 kcal)", style: .dot)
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
        parts.append("\(completeOrFastingCount) complete or fasting intake days shown.")
        if partialOrUncertainCount > 0 {
            parts.append("\(partialOrUncertainCount) partial or uncertain days.")
        }
        return parts.joined(separator: " ")
    }
}

// MARK: - Shared chart chrome

private enum LegendMarkStyle {
    case line, dashed, dot, swatch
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
                Circle().fill(color).frame(width: 7, height: 7)
            case .swatch:
                SummarySwatch(color: color)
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

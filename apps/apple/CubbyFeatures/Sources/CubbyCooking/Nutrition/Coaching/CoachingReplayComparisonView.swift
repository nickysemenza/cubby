import Charts
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// Side-by-side comparison of imported historical benchmarks against Cubby's independently
/// computed causal estimates, plus an informational per-member switch readiness checklist.
/// Never executes a real switch.
package struct CoachingReplayComparisonView: View {
    package let overview: CoachingOverviewOut
    package let healthStatus: HealthStatus?
    package let weightUnit: CoachingWeightUnit
    package let isRecomputing: Bool
    package let recomputeNotice: String?
    package let recomputeError: String?
    package let onRecompute: @MainActor () async -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    package init(
        overview: CoachingOverviewOut,
        healthStatus: HealthStatus?,
        weightUnit: CoachingWeightUnit,
        isRecomputing: Bool,
        recomputeNotice: String?,
        recomputeError: String?,
        onRecompute: @escaping @MainActor () async -> Void
    ) {
        self.overview = overview
        self.healthStatus = healthStatus
        self.weightUnit = weightUnit
        self.isRecomputing = isRecomputing
        self.recomputeNotice = recomputeNotice
        self.recomputeError = recomputeError
        self.onRecompute = onRecompute
    }

    private var replay: CoachingReplayComparison {
        CoachingReplayComparison.compute(from: overview.series)
    }

    private var readiness: CoachingSwitchReadiness {
        CoachingSwitchReadiness.evaluate(
            overview: overview,
            healthStatus: healthStatus,
            replay: replay,
            weightUnit: weightUnit
        )
    }

    package var body: some View {
        List {
            readinessSection
            comparisonSection
            historyInventorySection
            if overview.member.isOwner {
                recomputeSection
            }
        }
        .sunroomListCanvas()
        .cubbyDetailDensity()
        .navigationTitle("Replay & readiness")
        .navigationSubtitle(overview.member.name)
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .accessibilityIdentifier("nutrition.trend.replay")
    }

    // MARK: - Independent Switch Readiness

    private var readinessSection: some View {
        Section {
            WellInset {
                HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                    Image(.info)
                        .foregroundStyle(CubbyTokens.info)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Readiness check only — no switch action here")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(CubbyTokens.foreground)
                        Text(
                            "Each household member switches independently on their own timeline and does not wait for full Apple Health archive backfill."
                        )
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .accessibilityElement(children: .combine)
            .sunroomRowOnPhone()

            ForEach(readiness.items) { item in
                HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                    Image(item.status.icon)
                        .foregroundStyle(item.status.tone.color)
                        .cubbyIconSlot(width: 18, relativeTo: .subheadline)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                            Text(item.title)
                                .font(.cubbyTitle)
                                .foregroundStyle(CubbyTokens.foreground)
                            Spacer(minLength: CubbyTokens.Space.xs)
                            StatusPill(text: item.status.label, tone: item.status.tone)
                        }
                        Text(item.detail)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.vertical, CubbyTokens.Space.xs)
                .accessibilityElement(children: .combine)
                .sunroomRowOnPhone()
            }
        } header: {
            HStack {
                Text("Switch readiness")
                Spacer()
                Text("\(readiness.readyCount) of \(readiness.requiredCount) core ready")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    // MARK: - Imported vs Computed Replay Comparison

    private var comparisonSection: some View {
        Section {
            if !replay.hasAnyComparison {
                WellInset {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Label("No imported benchmarks in this window", icon: .history)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(CubbyTokens.foreground)
                        Text(
                            "Imported trend weights, expenditure estimates, and target snapshots stay stored separately from Cubby's computed series. Once historical exports are imported, side-by-side deltas appear here."
                        )
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .accessibilityElement(children: .combine)
                .sunroomRowOnPhone()
            } else {
                if let trend = replay.trendWeight {
                    trendComparisonBlock(trend)
                        .sunroomRowOnPhone()
                }
                if let expenditure = replay.expenditure {
                    expenditureComparisonBlock(expenditure)
                        .sunroomRowOnPhone()
                }
                if replay.historicalTargetDays > 0 {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text("Historical target snapshots")
                            .font(.cubbyTitle)
                        LabeledContent("Days with imported target") {
                            Text("\(replay.historicalTargetDays)")
                                .font(.cubbyData)
                        }
                        if let importedKcal = replay.latestHistoricalTargetKcal {
                            LabeledContent("Latest imported target") {
                                Text(CoachingFormat.kcal(importedKcal))
                                    .font(.cubbyData)
                            }
                        }
                        if let activeKcal = overview.program?.activeTargetKcal {
                            LabeledContent("Cubby active target") {
                                Text(CoachingFormat.kcal(activeKcal))
                                    .font(.cubbyData)
                            }
                        }
                        if let source = replay.latestHistoricalTargetSource {
                            Text("Benchmark source: \(source)")
                                .font(.caption2)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .sunroomRowOnPhone()
                }
            }
        } header: {
            Text("Imported vs computed")
        } footer: {
            Text(
                "Cubby's adaptive algorithm (\(overview.algorithmVersion)) is independently developed; imported benchmarks are shown for comparison only and never mixed into computed outputs."
            )
        }
    }

    private func trendComparisonBlock(_ metric: CoachingReplayComparison.MetricComparison) -> some View {
        let pairs: [(id: String, date: Date, computed: Double, imported: Double)] = overview.series.compactMap
        {
            day in
            guard let date = HouseholdDay.date(from: day.date.rawValue),
                let computed = day.trendWeightKg,
                let imported = day.benchmarks?.trendWeightKg
            else { return nil }
            return (
                day.date.rawValue,
                date,
                weightUnit.displayValue(fromKg: computed),
                weightUnit.displayValue(fromKg: imported)
            )
        }
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack(alignment: .firstTextBaseline) {
                Text("Trend weight")
                    .font(.cubbyTitle)
                Spacer()
                Text("\(metric.overlapDays) overlapping day\(metric.overlapDays == 1 ? "" : "s")")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }

            if pairs.count >= 2 {
                let allVals = pairs.flatMap { [$0.computed, $0.imported] }
                let minV = (allVals.min() ?? 0) - (weightUnit == .lb ? 1.0 : 0.5)
                let maxV = (allVals.max() ?? 100) + (weightUnit == .lb ? 1.0 : 0.5)
                Chart {
                    ForEach(pairs, id: \.id) { row in
                        LineMark(
                            x: .value("Date", row.date),
                            y: .value("Computed", row.computed),
                            series: .value("Series", "Cubby computed")
                        )
                        .foregroundStyle(CubbyTokens.interaction)
                        .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round))
                        .interpolationMethod(.monotone)

                        LineMark(
                            x: .value("Date", row.date),
                            y: .value("Imported", row.imported),
                            series: .value("Series", "Imported benchmark")
                        )
                        .foregroundStyle(CubbyTokens.categoryRamp[1])
                        .lineStyle(StrokeStyle(lineWidth: 1.5, dash: [5, 4]))
                        .interpolationMethod(.monotone)
                    }
                }
                .chartYScale(domain: minV...maxV)
                .chartXAxis {
                    AxisMarks(values: .automatic(desiredCount: 3)) { value in
                        if let date = value.as(Date.self) {
                            AxisValueLabel {
                                Text(DatePresentation.format(date, as: .monthDay))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                        }
                    }
                }
                .frame(height: dynamicTypeSize.isAccessibilitySize ? 160 : 128)
                .dynamicTypeSize(...DynamicTypeSize.xxLarge)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Trend weight replay comparison chart")
                .accessibilityValue(
                    "Latest computed \(CoachingFormat.weight(metric.latestComputed, unit: weightUnit)) vs imported \(CoachingFormat.weight(metric.latestImported, unit: weightUnit)), mean absolute difference \(CoachingFormat.weight(metric.meanAbsoluteDelta, unit: weightUnit))."
                )
            }

            LabeledContent("Latest computed (\(CoachingFormat.shortDay(metric.latestDate)))") {
                Text(CoachingFormat.weight(metric.latestComputed, unit: weightUnit)).font(.cubbyData)
            }
            LabeledContent("Latest imported") {
                Text(CoachingFormat.weight(metric.latestImported, unit: weightUnit)).font(.cubbyData)
            }
            LabeledContent("Mean difference (computed − imported)") {
                Text(CoachingFormat.signedWeightDelta(metric.meanDelta, unit: weightUnit)).font(.cubbyData)
            }
            LabeledContent("Mean absolute difference") {
                Text(CoachingFormat.weight(metric.meanAbsoluteDelta, unit: weightUnit)).font(.cubbyData)
            }
            if let source = metric.source {
                Text("Benchmark source: \(source)")
                    .font(.caption2)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    private func expenditureComparisonBlock(_ metric: CoachingReplayComparison.MetricComparison) -> some View
    {
        let pairs: [(id: String, date: Date, computed: Double, imported: Double)] = overview.series.compactMap
        {
            day in
            guard let date = HouseholdDay.date(from: day.date.rawValue),
                let computed = day.expenditureKcal,
                let imported = day.benchmarks?.expenditureKcal
            else { return nil }
            return (day.date.rawValue, date, computed, imported)
        }
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack(alignment: .firstTextBaseline) {
                Text("Adaptive expenditure")
                    .font(.cubbyTitle)
                Spacer()
                Text("\(metric.overlapDays) overlapping day\(metric.overlapDays == 1 ? "" : "s")")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }

            if pairs.count >= 2 {
                let allVals = pairs.flatMap { [$0.computed, $0.imported] }
                let minV = max(0, (allVals.min() ?? 1000) - 150)
                let maxV = (allVals.max() ?? 3000) + 150
                Chart {
                    ForEach(pairs, id: \.id) { row in
                        LineMark(
                            x: .value("Date", row.date),
                            y: .value("Computed", row.computed),
                            series: .value("Series", "Cubby computed")
                        )
                        .foregroundStyle(CubbyTokens.interaction)
                        .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round))
                        .interpolationMethod(.monotone)

                        LineMark(
                            x: .value("Date", row.date),
                            y: .value("Imported", row.imported),
                            series: .value("Series", "Imported benchmark")
                        )
                        .foregroundStyle(CubbyTokens.categoryRamp[1])
                        .lineStyle(StrokeStyle(lineWidth: 1.5, dash: [5, 4]))
                        .interpolationMethod(.monotone)
                    }
                }
                .chartYScale(domain: minV...maxV)
                .chartXAxis {
                    AxisMarks(values: .automatic(desiredCount: 3)) { value in
                        if let date = value.as(Date.self) {
                            AxisValueLabel {
                                Text(DatePresentation.format(date, as: .monthDay))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                        }
                    }
                }
                .frame(height: dynamicTypeSize.isAccessibilitySize ? 160 : 128)
                .dynamicTypeSize(...DynamicTypeSize.xxLarge)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Expenditure replay comparison chart")
                .accessibilityValue(
                    "Latest computed \(CoachingFormat.kcal(metric.latestComputed)) vs imported \(CoachingFormat.kcal(metric.latestImported)), mean absolute difference \(CoachingFormat.kcal(metric.meanAbsoluteDelta))."
                )
            }

            LabeledContent("Latest computed (\(CoachingFormat.shortDay(metric.latestDate)))") {
                Text(CoachingFormat.kcal(metric.latestComputed)).font(.cubbyData)
            }
            LabeledContent("Latest imported") {
                Text(CoachingFormat.kcal(metric.latestImported)).font(.cubbyData)
            }
            LabeledContent("Mean difference (computed − imported)") {
                Text(CoachingFormat.signedKcal(metric.meanDelta)).font(.cubbyData)
            }
            LabeledContent("Mean absolute difference") {
                Text(CoachingFormat.kcal(metric.meanAbsoluteDelta)).font(.cubbyData)
            }
            if let source = metric.source {
                Text("Benchmark source: \(source)")
                    .font(.caption2)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    // MARK: - History Summary

    private var historyInventorySection: some View {
        let summary = overview.historySummary
        return Section("Historical records on file") {
            if !summary.hasHistoricalData {
                Text("No historical nutrition records imported for \(overview.member.name) yet.")
                    .font(.callout)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .sunroomRowOnPhone()
            } else {
                if let earliest = summary.earliestDate, let latest = summary.latestDate {
                    LabeledContent(
                        "Date span",
                        value: "\(CoachingFormat.fullDate(earliest)) – \(CoachingFormat.fullDate(latest))"
                    )
                    .sunroomRowOnPhone()
                }
                LabeledContent(
                    "Daily intake days", value: ValueFormat.count(Double(summary.dailyIntakeCount))
                )
                .sunroomRowOnPhone()
                LabeledContent("Food entries", value: ValueFormat.count(Double(summary.foodEntryCount)))
                    .sunroomRowOnPhone()
                LabeledContent(
                    "Body measurements",
                    value: ValueFormat.count(Double(summary.bodyMeasurementCount))
                )
                .sunroomRowOnPhone()
                LabeledContent(
                    "Target snapshots", value: ValueFormat.count(Double(summary.targetSnapshotCount))
                )
                .sunroomRowOnPhone()
                LabeledContent(
                    "Trend benchmarks", value: ValueFormat.count(Double(summary.trendBenchmarkCount))
                )
                .sunroomRowOnPhone()
                LabeledContent(
                    "Expenditure benchmarks",
                    value: ValueFormat.count(Double(summary.expenditureBenchmarkCount))
                )
                .sunroomRowOnPhone()
            }
        }
    }

    // MARK: - Manual Causal Recompute

    private var recomputeSection: some View {
        Section {
            if let recomputeError {
                ActionFailureNotice(title: "Couldn’t recompute history", message: recomputeError)
                    .sunroomRowOnPhone()
            }
            if let recomputeNotice {
                Label(recomputeNotice, icon: .approve)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.positive)
                    .sunroomRowOnPhone()
            }
            Button {
                Task { await onRecompute() }
            } label: {
                if isRecomputing {
                    LoadingIndicator(label: "Recomputing causal series")
                } else {
                    Label("Recompute causal history", icon: .sync)
                }
            }
            .disabled(isRecomputing)
            .sunroomRowOnPhone()
        } header: {
            Text("Maintenance")
        } footer: {
            Text(
                "Deterministically rebuilds cached causal trend and expenditure rows from current evidence without changing accepted check-in targets."
            )
        }
    }
}

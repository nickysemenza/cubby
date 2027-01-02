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
    package let isRecomputing: Bool
    package let recomputeNotice: String?
    package let recomputeError: String?
    package let onRecompute: @MainActor () async -> Void

    package var body: some View {
        List {
            if let readiness = overview.readiness {
                readinessSection(readiness)
            }
            if let replay = overview.replaySummary {
                comparisonSection(replay)
            }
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

    private func readinessSection(_ readiness: CoachingReadiness) -> some View {
        Section {
            WellInset {
                HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                    Image(.info)
                        .foregroundStyle(CubbyTokens.info)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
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

            ForEach(readiness.items, id: \.key) { item in
                HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                    Image(item.status.icon)
                        .foregroundStyle(item.status.tone.color)
                        .cubbyIconSlot(width: 18, relativeTo: .subheadline)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                            Text(item.label)
                                .font(.cubbyTitle)
                                .foregroundStyle(CubbyTokens.foreground)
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
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                Text("Switch readiness")
                Text("\(readiness.readyRequiredCount) of \(readiness.totalRequiredCount) core ready")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    // MARK: - Imported vs Computed Replay Comparison

    private func comparisonSection(_ replay: CoachingReplaySummary) -> some View {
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
                if let trend = replay.trendWeightKg {
                    comparisonBlock(
                        trend, title: "Trend weight", chartLabel: "Trend weight replay comparison chart",
                        values: {
                            (
                                $0.trendWeightKg.map(BodyWeight.pounds(fromKg:)),
                                $0.benchmarks?.trendWeightKg.map(BodyWeight.pounds(fromKg:))
                            )
                        },
                        yDomain: { $0.lowerBound - 1...$0.upperBound + 1 },
                        format: { CoachingFormat.weight($0) },
                        signed: { CoachingFormat.signedWeightDelta($0) }
                    )
                    .sunroomRowOnPhone()
                }
                if let expenditure = replay.expenditureKcal {
                    comparisonBlock(
                        expenditure, title: "Adaptive expenditure",
                        chartLabel: "Expenditure replay comparison chart",
                        values: { ($0.expenditureKcal, $0.benchmarks?.expenditureKcal) },
                        yDomain: { max(0, $0.lowerBound - 150)...$0.upperBound + 150 },
                        format: { CoachingFormat.kcal($0) }, signed: { CoachingFormat.signedKcal($0) }
                    )
                    .sunroomRowOnPhone()
                }
                if replay.targetDays > 0 {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text("Historical target snapshots")
                            .font(.cubbyTitle)
                        LabeledContent("Days with imported target") {
                            Text("\(replay.targetDays)")
                                .font(.cubbyData)
                        }
                        if let importedKcal = replay.latestTargetKcal {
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
                        if let source = replay.latestTargetSource {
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

    private func comparisonBlock(
        _ metric: CoachingReplayMetric, title: String, chartLabel: String,
        values: (CoachingDailyStateOut) -> (computed: Double?, imported: Double?),
        yDomain: (ClosedRange<Double>) -> ClosedRange<Double>,
        format: @escaping (Double?) -> String, signed: (Double?) -> String
    ) -> some View {
        let pairs: [(id: String, date: Date, computed: Double, imported: Double)] = overview.series.compactMap
        {
            day in
            let found = values(day)
            guard let date = HouseholdDay.date(from: day.date.rawValue), let computed = found.computed,
                let imported = found.imported
            else { return nil }
            return (day.date.rawValue, date, computed, imported)
        }
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                Text(title)
                    .font(.cubbyTitle)
                Text("\(metric.pairedDays) overlapping day\(metric.pairedDays == 1 ? "" : "s")")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }

            let plotted = pairs.flatMap { [$0.computed, $0.imported] }
            if pairs.count >= 2, let low = plotted.min(), let high = plotted.max() {
                ReplayComparisonChart(
                    pairs: pairs.map {
                        ReplayComparisonPoint(
                            id: $0.id, date: $0.date, computed: $0.computed, imported: $0.imported)
                    },
                    chartLabel: chartLabel,
                    yDomain: yDomain(low...high),
                    summary:
                        "Latest computed \(format(metric.latestComputed)) vs imported \(format(metric.latestImported)), mean absolute difference \(format(metric.meanAbsoluteDelta)).",
                    format: format
                )
            }

            LabeledContent("Latest computed (\(CoachingFormat.shortDay(metric.latestDate)))") {
                Text(format(metric.latestComputed)).font(.cubbyData)
            }
            LabeledContent("Latest imported") {
                Text(format(metric.latestImported)).font(.cubbyData)
            }
            LabeledContent("Mean difference (computed − imported)") {
                Text(signed(metric.meanDelta)).font(.cubbyData)
            }
            LabeledContent("Mean absolute difference") {
                Text(format(metric.meanAbsoluteDelta)).font(.cubbyData)
            }
            if let source = metric.latestSource {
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
                    "Daily intake days", value: ValueFormat.count(summary.dailyIntakeCount)
                )
                .sunroomRowOnPhone()
                LabeledContent("Food entries", value: ValueFormat.count(summary.foodEntryCount))
                    .sunroomRowOnPhone()
                LabeledContent(
                    "Body measurements",
                    value: ValueFormat.count(summary.bodyMeasurementCount)
                )
                .sunroomRowOnPhone()
                LabeledContent(
                    "Target snapshots", value: ValueFormat.count(summary.targetSnapshotCount)
                )
                .sunroomRowOnPhone()
                LabeledContent(
                    "Trend benchmarks", value: ValueFormat.count(summary.trendBenchmarkCount)
                )
                .sunroomRowOnPhone()
                LabeledContent(
                    "Expenditure benchmarks",
                    value: ValueFormat.count(summary.expenditureBenchmarkCount)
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

extension CoachingReplaySummary {
    var hasAnyComparison: Bool {
        trendWeightKg != nil || expenditureKcal != nil || targetDays > 0
    }
}

extension CoachingReadinessStatus {
    fileprivate var label: String {
        switch self {
        case .ready: "Ready"
        case .attention: "Needs attention"
        case .optional: "Optional"
        case .unrecognized(let value): value.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    fileprivate var tone: StatusPill.Tone {
        switch self {
        case .ready: .positive
        case .attention: .warning
        case .optional, .unrecognized: .neutral
        }
    }

    fileprivate var icon: CubbyIcon {
        switch self {
        case .ready: .approve
        case .attention: .warning
        case .optional, .unrecognized: .info
        }
    }
}

private struct ReplayComparisonPoint: Identifiable {
    let id: String
    let date: Date
    let computed: Double
    let imported: Double
}

private struct ReplayComparisonChart: View {
    let pairs: [ReplayComparisonPoint]
    let chartLabel: String
    let yDomain: ClosedRange<Double>
    let summary: String
    let format: (Double?) -> String

    @State private var reading = MarkSelection()

    private var selected: ReplayComparisonPoint? {
        guard let active = reading.active else { return nil }
        return pairs.first { $0.id == active }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let selected {
                WellInset {
                    WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                        Text(DatePresentation.format(day: selected.id, as: .weekdayMonthDay) ?? selected.id)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(CubbyTokens.foreground)
                        Text("Computed \(format(selected.computed))")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.interaction)
                        Text("Imported \(format(selected.imported))")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                }
                .accessibilityElement(children: .combine)
            }
            Chart {
                if let selected {
                    RuleMark(x: .value("Selected date", selected.date))
                        .foregroundStyle(CubbyTokens.hairlineStrong)
                        .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                        .accessibilityHidden(true)
                }
                ForEach(pairs) { row in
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
            .chartYScale(domain: yDomain)
            .dateXAxis(desiredCount: 3, grid: false)
            .frame(height: 128)
            .chartOverlay { proxy in
                GeometryReader { geometry in
                    if let frame = proxy.plotFrame {
                        let rect = geometry[frame]
                        Color.clear.frame(width: rect.width, height: rect.height)
                            .markReading(
                                $reading,
                                ids: pairs.map(\.id),
                                label: chartLabel,
                                spoken: { id in
                                    guard let id, let row = pairs.first(where: { $0.id == id }) else {
                                        return summary
                                    }
                                    let day =
                                        DatePresentation.format(day: row.id, as: .weekdayMonthDay) ?? row.id
                                    return
                                        "\(day): computed \(format(row.computed)), imported \(format(row.imported))"
                                },
                                locate: { point, _ in
                                    guard let date = proxy.value(atX: point.x, as: Date.self) else {
                                        return nil
                                    }
                                    return pairs.min {
                                        abs($0.date.timeIntervalSince(date))
                                            < abs($1.date.timeIntervalSince(date))
                                    }?.id
                                }
                            )
                            .position(x: rect.midX, y: rect.midY)
                    }
                }
            }
        }
    }
}

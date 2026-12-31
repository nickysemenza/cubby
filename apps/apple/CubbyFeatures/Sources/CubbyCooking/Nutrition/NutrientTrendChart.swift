import Charts
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// One nutrient per day: a solid bar for what was certainly eaten, a lighter top for the rest of a
/// range, and a faint extension for what is planned. A day whose value is unknown is marked, never
/// drawn as zero.
struct NutrientTrendChart: View {
    let trend: NutrientTrend
    /// Every date of the period, so a day that has not loaded leaves a gap.
    let dates: [String]

    let onSelectDay: (String) -> Void
    @State private var reading = MarkSelection()
    private var selectedDate: String? { reading.active }
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private struct Bar: Identifiable {
        var id: String { day.date }
        let day: NutrientTrend.Day
        let certain: Double
        let possible: Double
        let planned: Double
        let isUnknown: Bool
        let isProxy: Bool
        var isPartial: Bool { day.actual.isPartial || (day.hasPlanned && day.projected.isPartial) }

        init(_ day: NutrientTrend.Day) {
            self.day = day
            certain = day.certain
            isProxy = day.actual.bounds != nil && day.actual.factualTotal == nil
            possible = max(certain, day.actual.bounds?.upper ?? 0)
            planned = max(possible, day.projected.bounds?.upper ?? 0)
            isUnknown =
                (day.hasEaten && day.actual.bounds == nil)
                || (!day.hasEaten && day.hasPlanned && day.projected.bounds == nil)
        }
    }

    private var bars: [Bar] { trend.days.filter { $0.hasEaten || $0.hasPlanned }.map(Bar.init) }
    private var selected: NutrientTrend.Day? { trend.days.first { $0.date == selectedDate } }

    /// About five labels, however long the period is.
    private var labelledDates: [String] {
        let wanted = 5
        let step = max(1, Int((Double(dates.count) / Double(wanted)).rounded(.up)))
        return stride(from: 0, to: dates.count, by: step).map { dates[$0] }
    }

    var body: some View {
        let bars = bars
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if bars.isEmpty {
                WellInset {
                    Text("No food in this period")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(CubbyTokens.foreground)
                    Text("Days without entries stay blank rather than counting as zero.")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } else {
                chart(bars)
                if let selected {
                    readout(selected)
                    if reading.isLocked {
                        Button("Open food log for " + title(selected)) { onSelectDay(selected.date) }
                    }
                } else if let selectedDate {
                    Text(selectedDate + " · Not loaded").font(.caption)
                }
                legend(bars)
            }
        }
    }

    private func chart(_ bars: [Bar]) -> some View {
        Chart {
            if let goal = trend.goal {
                RuleMark(y: .value("Goal", goal.target))
                    .foregroundStyle(CubbyTokens.positive.opacity(0.65))
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 4]))
            }
            if let selectedDate {
                RuleMark(x: .value("Selected day", selectedDate))
                    .foregroundStyle(CubbyTokens.hairlineStrong)
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
            }
            ForEach(bars) { bar in
                segment(bar, from: 0, to: bar.certain, opacity: 1)
                segment(bar, from: bar.certain, to: bar.possible, opacity: bar.isProxy ? 0.35 : 0.5)
                segment(bar, from: bar.possible, to: bar.planned, opacity: 0.2)
                if bar.isUnknown {
                    PointMark(x: .value("Day", bar.id), y: .value("Amount", 0))
                        .symbol(.circle)
                        .symbolSize(28)
                        .foregroundStyle(CubbyTokens.warning)
                } else if bar.isPartial {
                    PointMark(x: .value("Day", bar.id), y: .value("Amount", bar.planned))
                        .symbol(.diamond)
                        .symbolSize(28)
                        .foregroundStyle(CubbyTokens.warning)
                }
            }
        }
        .chartXScale(domain: dates)

        .chartXAxis {
            AxisMarks(values: labelledDates) { value in
                if let day = value.as(String.self) {
                    AxisValueLabel {
                        AxisText(DatePresentation.format(day: day, as: .monthDay) ?? day)
                    }
                }
            }
        }
        .valueYAxis { ValueFormat.number($0) }
        .frame(height: 184)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: bars.map(\.planned))
        .chartOverlay { proxy in
            GeometryReader { geometry in
                if let frame = proxy.plotFrame {
                    let rect = geometry[frame]
                    Color.clear.frame(width: rect.width, height: rect.height)
                        .markReading(
                            $reading, ids: dates, label: trend.nutrient.label + " by day",
                            spoken: { id in
                                guard let id else { return "Select a day" }
                                if let day = trend.days.first(where: { $0.date == id }) { return spoken(day) }
                                return id + " · Not loaded"
                            }, locate: { point, _ in proxy.value(atX: point.x, as: String.self) }
                        )
                        .position(x: rect.midX, y: rect.midY)
                }
            }
        }
    }

    private func segment(
        _ bar: Bar, from start: Double, to end: Double, opacity: Double
    ) -> some ChartContent {
        BarMark(
            x: .value("Day", bar.id), yStart: .value("From", start), yEnd: .value("To", end),
            width: .ratio(0.62)
        )
        .foregroundStyle(trend.nutrient.fill.opacity(opacity))
    }

    private func readout(_ day: NutrientTrend.Day) -> some View {
        let style = trend.nutrient.style
        return WellInset {
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                Text(title(day))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                Text(
                    day.hasEaten
                        ? "Eaten \(MeasuredText.label(day.actual, style: style, estimated: day.isEstimated))"
                        : "Nothing eaten"
                )
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.foreground)
                if day.hasPlanned {
                    Text(
                        "With planned \(MeasuredText.label(day.projected, style: style, estimated: day.projectedIsEstimated))"
                    )
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                if day.isReviewedIncomplete {
                    Text(SharedCopy.Nutrition.reviewedIncomplete)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken(day))
    }

    private func title(_ day: NutrientTrend.Day) -> String {
        DatePresentation.format(day: day.date, as: .weekdayMonthDay) ?? day.date
    }

    private func spoken(_ day: NutrientTrend.Day) -> String {
        let style = trend.nutrient.style
        let eaten =
            day.hasEaten
            ? MeasuredText.spoken(day.actual, style: style, estimated: day.isEstimated) : "nothing eaten"
        let planned =
            day.hasPlanned
            ? ", with planned \(MeasuredText.spoken(day.projected, style: style, estimated: day.projectedIsEstimated))"
            : ""
        let review = day.isReviewedIncomplete ? ", reviewed as incomplete" : ""
        return "\(title(day)): \(eaten)\(planned)\(review)"
    }

    private func legend(_ bars: [Bar]) -> some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            swatch(trend.nutrient.fill, SharedCopy.Nutrition.eaten)
            if bars.contains(where: \.isProxy) {
                swatch(trend.nutrient.fill.opacity(0.35), SharedCopy.Nutrition.otherSource)
            }
            if bars.contains(where: { !$0.isProxy && !$0.day.isEstimated && $0.possible > $0.certain }) {
                swatch(trend.nutrient.fill.opacity(0.5), SharedCopy.Nutrition.upperRange)
            }
            if bars.contains(where: { !$0.isProxy && $0.day.isEstimated && $0.possible > $0.certain }) {
                swatch(trend.nutrient.fill.opacity(0.5), SharedCopy.Nutrition.estimated)
            }
            if bars.contains(where: { $0.planned > $0.possible && $0.day.hasPlanned }) {
                swatch(trend.nutrient.fill.opacity(0.2), SharedCopy.Nutrition.planned)
            }
            if let goal = trend.goal {
                let target = MeasuredText.label(
                    MeasuredAmount(known: goal.target), style: trend.nutrient.style)
                swatch(CubbyTokens.positive, "Goal \(target)")
            }
            if bars.contains(where: { $0.isUnknown || $0.isPartial }) {
                swatch(CubbyTokens.warning, SharedCopy.Nutrition.someValuesMissing)
            }
        }
    }

    private func swatch(_ color: Color, _ label: String) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            // token-ok: micro-geometry corner radius smaller than chip token
            RoundedRectangle(cornerRadius: 2)
                .fill(color)
                .frame(width: 10, height: 10)
                .accessibilityHidden(true)
            Text(label)
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

package struct DiaryNutrientTrendSpecimen: View {
    package init() {}

    package var body: some View {
        let days = [
            day("2027-04-15", actual: 1_600, certain: 1_600),
            day("2027-04-16", actual: 1_900, certain: 1_200, planned: 350),
            day("2027-04-17", actual: 2_100, certain: 0),
        ]
        NutrientTrendChart(trend: NutrientTrend(.calories, days: days), dates: days.map(\.date)) { _ in }
    }

    private func day(
        _ date: String, actual: Double, certain: Double, planned: Double = 0
    ) -> DiaryWeekDaySummary {
        let nutrient = DiaryNutrient.calories
        let eaten = MacroRollup(manual: [nutrient.manualKey: actual], isEstimate: actual > certain)
        var projected = eaten
        projected.calories = MeasuredAmount(known: actual + planned)
        let plannedCount = planned > 0 ? 1 : 0
        return DiaryWeekDaySummary(
            date: date, status: .logged, entries: 1 + plannedCount, eaten: 1, planned: plannedCount,
            skipped: 0, actual: eaten, projected: projected, review: nil, reviewNote: nil,
            target: .init(calories: 2_000, protein: 90, carbs: 230, fat: 65),
            contributors: nil, certainNutrition: [nutrient.rawValue: certain])
    }
}

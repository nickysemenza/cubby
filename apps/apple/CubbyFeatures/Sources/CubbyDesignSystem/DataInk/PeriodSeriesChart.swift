import Charts
import CubbyKitCore
import SwiftUI

/// One bucket of a time series, named by its own period so rows compare by date, never by index.
nonisolated package struct PeriodPoint: Identifiable, Hashable, Sendable {
    /// The bucket's stable key (`2026-11`), shared by every series with the same buckets.
    package let id: String
    /// The bucket in words ("Nov 2026").
    package let label: String
    /// Nil when nothing was observed: drawn as a gap. Zero is a real value.
    package let value: Double?
    package let valueText: String

    package nonisolated init(id: String, label: String, value: Double?, valueText: String) {
        self.id = id
        self.label = label
        self.value = value
        self.valueText = valueText
    }

    package var spoken: String { "\(label), \(valueText)" }
}

/// A named horizontal reference (a period average, an estimate). Never an invented target.
nonisolated package struct PeriodReference: Hashable, Sendable {
    package let label: String
    package let value: Double
    package let valueText: String

    package nonisolated init(label: String, value: Double, valueText: String) {
        self.label = label
        self.value = value
        self.valueText = valueText
    }
}

package enum PeriodSeries {
    /// The vertical extent. Totals keep an honest zero baseline; observations (`line`) fit their own
    /// range, padded so a flat series draws mid-height.
    package nonisolated static func domain(
        _ points: [PeriodPoint], mark: PeriodSeriesChart.Mark, reference: Double? = nil
    ) -> ClosedRange<Double> {
        let values = points.compactMap(\.value) + [reference].compactMap { $0 }
        guard let low = values.min(), let high = values.max() else { return 0...1 }
        switch mark {
        case .bar:
            let lower = min(low, 0)
            let upper = max(high, 0)
            return lower == upper ? 0...1 : lower...upper
        case .line:
            let pad = low == high ? max(abs(low) * 0.1, 1) : (high - low) * 0.12
            return (low - pad)...(high + pad)
        }
    }

    /// Consecutive observed runs, so a line breaks at a gap instead of inventing the middle.
    package nonisolated static func runs(_ points: [PeriodPoint]) -> [[PeriodPoint]] {
        points.split { $0.value == nil }.map(Array.init)
    }

    /// One drawn stretch of a line: a run of observed buckets, or the dashed step into a bucket
    /// that is still filling.
    nonisolated package struct Segment: Identifiable, Hashable, Sendable {
        package let id: String
        package let points: [PeriodPoint]
        package let isPartial: Bool

        package nonisolated init(id: String, points: [PeriodPoint], isPartial: Bool) {
            self.id = id
            self.points = points
            self.isPartial = isPartial
        }
    }

    /// The line's stretches. With `partialLast`, the step from the last settled bucket into the
    /// still-filling one splits off as its own dashed segment; a partial bucket after a gap keeps
    /// only its dot.
    package nonisolated static func segments(_ points: [PeriodPoint], partialLast: Bool) -> [Segment] {
        var runs = runs(points)
        guard partialLast, let lastID = points.last?.id, let tail = runs.last, tail.last?.id == lastID
        else {
            return runs.enumerated().map { Segment(id: "\($0.offset)", points: $0.element, isPartial: false) }
        }
        runs.removeLast()
        var settled = runs.enumerated().map {
            Segment(id: "\($0.offset)", points: $0.element, isPartial: false)
        }
        if tail.count > 1 {
            settled.append(Segment(id: "\(runs.count)", points: Array(tail.dropLast()), isPartial: false))
            settled.append(Segment(id: "partial", points: Array(tail.suffix(2)), isPartial: true))
        } else {
            settled.append(Segment(id: "partial", points: tail, isPartial: true))
        }
        return settled
    }

    /// The mean of the observed buckets; nil with fewer than two, where it says nothing.
    package nonisolated static func average(_ points: [PeriodPoint]) -> Double? {
        let values = points.compactMap(\.value)
        guard values.count > 1 else { return nil }
        return values.reduce(0, +) / Double(values.count)
    }
}

/// A time series drawn small (a spark in a glance cell or row) or full width, read by the shared
/// `markReading` grammar. The whole plot is the target, buckets sit at equal widths, and the caller
/// shows the active bucket's value; the mark is shape, never the only place a number appears.
package struct PeriodSeriesChart: View {
    package enum Mark: Hashable, Sendable { case bar, line }

    private let points: [PeriodPoint]
    private let mark: Mark
    private let label: String
    private let reference: PeriodReference?
    private let height: CGFloat
    private let tint: Color
    private let isPartialLastBucket: Bool
    @Binding private var selection: MarkSelection
    @ScaledMetric(relativeTo: .caption) private var scale: CGFloat = 1
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// `isPartialLastBucket` marks the newest bucket as still filling (this month so far): its
    /// bar draws faded and the line into it dashes, the web's partial-bucket grammar.
    package init(
        points: [PeriodPoint], mark: Mark, label: String, selection: Binding<MarkSelection>,
        reference: PeriodReference? = nil, height: CGFloat = 20, tint: Color = CubbyTokens.interaction,
        isPartialLastBucket: Bool = false
    ) {
        self.points = points
        self.mark = mark
        self.label = label
        _selection = selection
        self.reference = reference
        self.height = height
        self.tint = tint
        self.isPartialLastBucket = isPartialLastBucket
    }

    /// One `plot.query` lane in its own colour: totals as bars, observations as a line.
    package init(
        lane: PlotLane, selection: Binding<MarkSelection>, mark: Mark? = nil,
        reference: PeriodReference? = nil, height: CGFloat = 20
    ) {
        self.init(
            points: lane.points, mark: mark ?? (lane.additive ? .bar : .line), label: lane.label,
            selection: selection, reference: reference, height: height, tint: lane.style.color,
            isPartialLastBucket: lane.isPartialLast)
    }

    package var body: some View {
        let domain = PeriodSeries.domain(points, mark: mark, reference: reference?.value)
        Chart {
            if domain.contains(0) {
                RuleMark(y: .value("Zero", 0))
                    .foregroundStyle(CubbyTokens.hairlineStrong)
                    .lineStyle(StrokeStyle(lineWidth: 1))
            }
            if let reference {
                RuleMark(y: .value(reference.label, reference.value))
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
            }
            switch mark {
            case .bar: bars
            case .line: line
            }
            if let active = points.first(where: { $0.id == selection.active }) {
                RuleMark(x: .value("Period", active.id))
                    .foregroundStyle(CubbyTokens.foreground.opacity(selection.isLocked ? 0.5 : 0.25))
                    .lineStyle(StrokeStyle(lineWidth: 1))
            }
        }
        // Every bucket keeps its place even when it holds nothing.
        .chartXScale(domain: points.map(\.id))
        .chartYScale(domain: domain)
        .chartXAxis(.hidden)
        .chartYAxis(.hidden)
        .chartLegend(.hidden)
        // Range, filter and live changes glide; reading a mark is immediate.
        .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: points)
        .frame(height: height * scale)
        .frame(minHeight: CubbyTokens.hitTarget)
        .markReading(
            $selection, ids: points.map(\.id), label: label,
            spoken: { id in points.first { $0.id == id }?.spoken ?? summary },
            locate: { point, size in
                MarkGeometry.bucket(at: point.x, count: points.count, width: size.width)
                    .map { points[$0].id }
            }
        )
        .accessibilityChartDescriptor(PeriodAudioGraph(title: label, points: points, domain: domain))
    }

    private var bars: some ChartContent {
        ForEach(points) { point in
            if let value = point.value {
                BarMark(
                    x: .value("Period", point.id), yStart: .value("Zero", min(0, value)),
                    yEnd: .value("Value", max(0, value)), width: .ratio(0.72)
                )
                .foregroundStyle(value < 0 ? CubbyTokens.graphiteSecondary : tint)
                .opacity(opacity(point) * (isPartial(point) ? 0.45 : 1))
            }
        }
    }

    private var line: some ChartContent {
        let segments = PeriodSeries.segments(points, partialLast: isPartialLastBucket)
        return ForEach(segments) { segment in
            ForEach(segment.points) { point in
                LineMark(
                    x: .value("Period", point.id), y: .value("Value", point.value ?? 0),
                    series: .value("Run", segment.id)
                )
                .foregroundStyle(tint)
                .lineStyle(
                    StrokeStyle(lineWidth: 1.5, lineJoin: .round, dash: segment.isPartial ? [3, 2.5] : []))
                // A lone observation has no line, so every point keeps its own dot.
                PointMark(x: .value("Period", point.id), y: .value("Value", point.value ?? 0))
                    .symbolSize(point.id == selection.active ? 44 : 10)
                    .foregroundStyle(tint)
            }
        }
    }

    private func opacity(_ point: PeriodPoint) -> Double {
        selection.active == nil || selection.active == point.id ? 1 : 0.4
    }

    private func isPartial(_ point: PeriodPoint) -> Bool {
        isPartialLastBucket && point.id == points.last?.id
    }

    private var summary: String {
        guard let first = points.first, let last = points.last else { return "No data" }
        return "\(points.count) periods, \(first.label) to \(last.label). Latest \(last.valueText)"
    }
}

/// VoiceOver's audio graph and data table for the same buckets.
private struct PeriodAudioGraph: AXChartDescriptorRepresentable {
    let title: String
    let points: [PeriodPoint]
    let domain: ClosedRange<Double>

    func makeChartDescriptor() -> AXChartDescriptor {
        let texts = Dictionary(
            points.compactMap { point in point.value.map { ($0, point.valueText) } },
            uniquingKeysWith: { first, _ in first })
        return AXChartDescriptor(
            title: title, summary: nil,
            xAxis: AXCategoricalDataAxisDescriptor(title: "Period", categoryOrder: points.map(\.label)),
            yAxis: AXNumericDataAxisDescriptor(
                title: "Value", range: domain, gridlinePositions: [],
                valueDescriptionProvider: { texts[$0] ?? ValueFormat.number($0) }),
            additionalAxes: [],
            series: [
                AXDataSeriesDescriptor(
                    name: title, isContinuous: false,
                    dataPoints: points.map { AXDataPoint(x: $0.label, y: $0.value, label: $0.valueText) })
            ])
    }
}

/// The one line that answers "which bucket, how much": the active bucket while something is read,
/// else `resting`. It keeps its height, so reading never moves the rows beneath it.
package struct PeriodReadout: View {
    private let point: PeriodPoint?
    private let resting: String
    private let locked: Bool

    package init(points: [PeriodPoint], selection: MarkSelection, resting: String) {
        point = points.first { $0.id == selection.active }
        self.resting = resting
        locked = selection.isLocked
    }

    package var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
            if let point {
                Text(point.label).foregroundStyle(CubbyTokens.graphiteSecondary)
                Text(point.valueText).foregroundStyle(CubbyTokens.foreground)
                if locked {
                    Image(.lock).imageScale(.small).foregroundStyle(CubbyTokens.graphiteSecondary)
                        .help("Locked. Press Escape or click the bar again to release.")
                }
            } else {
                Text(resting).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
        .font(.caption.monospacedDigit())
        .lineLimit(1)
        .minimumScaleFactor(0.85)
        // The chart already speaks the active bucket.
        .accessibilityHidden(point != nil)
    }
}

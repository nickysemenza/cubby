import Charts
import CubbyKitCore
import SwiftUI

/// How a `plot.query` answer draws. A donut needs parts of one whole, so it holds only for
/// additive metrics; everything else follows the layout, then the metric's default chart.
nonisolated package enum PlotChartMode: Hashable, Sendable {
    case bar, stackedBar, line, area, donut

    package nonisolated static func resolve(
        layout: PlotLayoutMode, defaultChart: PlotDefaultChart?, additive: Bool
    ) -> PlotChartMode {
        switch layout {
        case .donut where additive: return .donut
        case .breakdown: return additive ? .stackedBar : .line
        default: break
        }
        switch defaultChart {
        case .bar: return .bar
        case .stackedBar: return additive ? .stackedBar : .line
        case .line: return .line
        case .area: return .area
        case .unrecognized, nil: return additive ? .bar : .line
        }
    }

    /// A donut reads one part at a time; every other mode reads one bucket across its lanes.
    package nonisolated var readsBuckets: Bool { self != .donut }
}

/// What a chart is being read at: a bucket across every lane, or one lane of a donut.
nonisolated package struct PlotReading: Hashable, Sendable {
    package let bucket: PlotBucket?
    package let lane: PlotLane?
    package let locked: Bool
}

/// A multi-series `plot.query` chart in the shared reading grammar: the whole plot reads by bucket
/// key through `markReading` (pointer, drag with haptics, tap to lock, keys, VoiceOver), and the
/// header above it always says which bucket and how much. Mark taps are never the only way to the
/// records: `PlotLegend` lists each lane.
package struct PlotChart: View {
    private let frame: PlotFrame
    private let mode: PlotChartMode
    private let title: String
    private let height: CGFloat
    @Binding private var selection: MarkSelection
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @Environment(\.previewReduceMotion) private var previewReduceMotion

    private var reduceMotion: Bool { systemReduceMotion || previewReduceMotion }

    package init(
        frame: PlotFrame, mode: PlotChartMode, title: String, selection: Binding<MarkSelection>,
        height: CGFloat = 160
    ) {
        self.frame = frame
        self.mode = mode
        self.title = title
        _selection = selection
        self.height = height
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            PlotReadoutHeader(frame: frame, reading: reading) { selection.release() }
            if mode == .donut { donut } else { timeChart }
        }
    }

    private var reading: PlotReading {
        if mode.readsBuckets {
            return PlotReading(bucket: frame.bucket(selection.active), lane: nil, locked: selection.isLocked)
        }
        return PlotReading(
            bucket: nil, lane: frame.lanes.first { $0.id == selection.active }, locked: selection.isLocked)
    }

    // MARK: Time modes

    private var timeChart: some View {
        let keys = frame.bucketIDs
        let labels = Set(PlotAxis.labelKeys(keys, count: 5))
        let crossesZero = frame.lanes.contains { lane in
            lane.points.contains { lane.plotted($0.value ?? 0) < 0 }
        }
        let mirrored = frame.mirrorsBelowZero
        return Chart {
            if crossesZero {
                RuleMark(y: .value("Zero", 0))
                    .foregroundStyle(CubbyTokens.hairlineStrong)
                    .lineStyle(StrokeStyle(lineWidth: 1))
            }
            switch mode {
            case .bar, .stackedBar: bars
            case .area: areas
            case .line, .donut: lines(frame.parts)
            }
            // Parts never hold a rollup, so every mode draws it once, over them.
            lines(frame.lanes.filter { $0.role == .rollup })
            compareLines
            if let active = frame.bucket(selection.active) {
                RuleMark(x: .value("Period", active.key))
                    .foregroundStyle(CubbyTokens.foreground.opacity(selection.isLocked ? 0.5 : 0.25))
                    .lineStyle(StrokeStyle(lineWidth: 1))
            }
        }
        .chartXScale(domain: keys)
        .chartForegroundStyleScale(domain: frame.lanes.map(\.id), range: frame.lanes.map(\.style.color))
        .chartLegend(.hidden)
        .chartXAxis {
            // Swift Charts may enumerate every category even with explicit mark values.
            AxisMarks(values: keys) { value in
                if let key = value.as(String.self), labels.contains(key), let bucket = frame.bucket(key) {
                    AxisValueLabel {
                        AxisText(bucket.label)
                    }
                }
            }
        }
        .chartYAxis {
            AxisMarks(
                position: .trailing,
                values: .automatic(desiredCount: mirrored ? 5 : 3, roundLowerBound: mirrored ? false : nil)
            ) { value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                    .foregroundStyle(CubbyTokens.hairline)
                if let number = value.as(Double.self) {
                    AxisValueLabel {
                        // A mirrored lane still reads in positive magnitudes below zero.
                        AxisText(
                            PlotAxis.tick(
                                mirrored ? abs(number) : number, unit: frame.lanes.first?.unit ?? .count)
                        )
                    }
                }
            }
        }
        .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: frame)
        .chartOverlay { proxy in
            GeometryReader { geometry in
                Color.clear.markReading(
                    $selection, ids: keys, label: title, spoken: spokenBucket,
                    locate: { location, _ in
                        let origin = proxy.plotFrame.map { geometry[$0].minX } ?? 0
                        let width = proxy.plotFrame.map { geometry[$0].width } ?? geometry.size.width
                        return MarkGeometry.bucket(at: location.x - origin, count: keys.count, width: width)
                            .map { keys[$0] }
                    })
            }
        }
        .frame(height: height)
        .accessibilityChartDescriptor(PlotAudioGraph(title: title, frame: frame))
    }

    @ChartContentBuilder private var bars: some ChartContent {
        let parts = frame.parts
        ForEach(parts) { lane in
            ForEach(lane.points) { point in
                if let value = point.value {
                    if mode == .bar && parts.count > 1 {
                        BarMark(
                            x: .value("Period", point.id), y: .value("Value", lane.plotted(value)),
                            width: .ratio(0.8)
                        )
                        .position(by: .value("Series", lane.id))
                        .foregroundStyle(by: .value("Series", lane.id))
                        .opacity(opacity(lane: lane, point: point))
                    } else {
                        BarMark(
                            x: .value("Period", point.id), y: .value("Value", lane.plotted(value)),
                            width: .ratio(0.72)
                        )
                        .foregroundStyle(by: .value("Series", lane.id))
                        .opacity(opacity(lane: lane, point: point))
                    }
                }
            }
        }
    }

    private var areas: some ChartContent {
        ForEach(frame.parts) { lane in
            ForEach(PeriodSeries.runs(lane.points).stableKeyed { $0.first?.id ?? "" }) { run in
                ForEach(run.value) { point in
                    if let value = point.value {
                        AreaMark(
                            x: .value("Period", point.id), y: .value("Value", lane.plotted(value)),
                            series: .value("Run", "\(lane.id)/\(run.value.first?.id ?? "")"),
                            stacking: frame.parts.count > 1 ? .standard : .unstacked
                        )
                        .foregroundStyle(by: .value("Series", lane.id))
                        .opacity(0.3 * lane.style.markOpacity)
                    }
                }
            }
            if frame.parts.count == 1 { lineMarks(lane) }
        }
    }

    private func lines(_ lanes: [PlotLane]) -> some ChartContent {
        ForEach(lanes) { lane in lineMarks(lane) }
    }

    @ChartContentBuilder private func lineMarks(_ lane: PlotLane) -> some ChartContent {
        ForEach(PeriodSeries.segments(lane.points, partialLast: lane.isPartialLast)) { segment in
            ForEach(segment.points) { point in
                LineMark(
                    x: .value("Period", point.id), y: .value("Value", lane.plotted(point.value ?? 0)),
                    series: .value("Run", "\(lane.id)/\(segment.id)")
                )
                .foregroundStyle(by: .value("Series", lane.id))
                .lineStyle(
                    StrokeStyle(
                        lineWidth: lane.role == .rollup ? 1.25 : 1.75, lineCap: .round, lineJoin: .round,
                        dash: segment.isPartial ? [3, 2.5] : [])
                )
                .opacity(lane.style.markOpacity)
                if segment.points.count == 1 || point.id == selection.active {
                    PointMark(
                        x: .value("Period", point.id), y: .value("Value", lane.plotted(point.value ?? 0))
                    )
                    .symbolSize(point.id == selection.active ? 36 : 12)
                    .foregroundStyle(by: .value("Series", lane.id))
                }
            }
        }
    }

    /// The comparison period as a quiet dashed line under one or two lanes; more would clutter.
    @ChartContentBuilder private var compareLines: some ChartContent {
        if mode != .stackedBar, frame.parts.count <= 2 {
            ForEach(frame.parts) { lane in
                if let compare = lane.comparePoints {
                    ForEach(
                        PeriodSeries.runs(compare).stableKeyed { $0.first?.id ?? "" }
                    ) { entry in
                        let index = entry.position
                        let run = entry.value
                        ForEach(run) { point in
                            LineMark(
                                x: .value("Period", point.id),
                                y: .value("Value", lane.plotted(point.value ?? 0)),
                                series: .value("Run", "compare/\(lane.id)/\(index)")
                            )
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                        }
                    }
                }
            }
        }
    }

    private func opacity(lane: PlotLane, point: PeriodPoint) -> Double {
        let dimmed = selection.active == nil || selection.active == point.id ? 1 : 0.4
        let partial = lane.isPartialLast && point.id == frame.buckets.last?.key ? 0.5 : 1
        return dimmed * partial * lane.style.markOpacity
    }

    private func spokenBucket(_ key: String?) -> String {
        guard let bucket = frame.bucket(key) else {
            return "\(frame.buckets.count) periods. \(frame.summary)"
        }
        let values = frame.lanes.compactMap { lane -> String? in
            guard let point = lane.points.first(where: { $0.id == bucket.key }), point.value != nil else {
                return nil
            }
            return "\(lane.label) \(point.valueText)"
        }
        return ([frame.label(bucket)] + (values.isEmpty ? ["No data"] : values)).joined(separator: ", ")
    }

    // MARK: Donut

    private var donut: some View {
        let slices = frame.donutSlices
        let ids = slices.map(\.id)
        let weights = slices.map { $0.figure ?? 0 }
        return Chart(slices) { lane in
            SectorMark(
                angle: .value("Total", lane.figure ?? 0),
                innerRadius: .ratio(PlotAxis.donutInnerRadius),
                outerRadius: .ratio(selection.active == lane.id ? 1 : 0.94),
                angularInset: 1
            )
            .foregroundStyle(by: .value("Series", lane.id))
            .opacity(
                (selection.active == nil || selection.active == lane.id ? 1 : 0.45) * lane.style.markOpacity)
        }
        .chartForegroundStyleScale(domain: frame.lanes.map(\.id), range: frame.lanes.map(\.style.color))
        .chartLegend(.hidden)
        .frame(height: height)
        .markReading(
            $selection, ids: ids, label: title,
            spoken: { id in
                guard let lane = slices.first(where: { $0.id == id }) else {
                    return frame.summary
                }
                return "\(lane.label), \(lane.figureText), \(PlotAdapter.share(lane, of: slices))"
            },
            locate: { point, size in
                PlotAxis.slice(at: point, in: size, weights: weights).map { ids[$0] }
            }
        )
        .accessibilityChartDescriptor(PlotDonutAudioGraph(title: title, frame: frame, slices: slices))
    }
}

/// The fixed-height line over a `PlotChart`: the window at rest; the read bucket's label, total
/// and leading lanes while reading; and an accessible Unlock button once a reading is locked.
private struct PlotReadoutHeader: View {
    let frame: PlotFrame
    let reading: PlotReading
    let onUnlock: () -> Void

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            figures
                // The chart already speaks the active reading.
                .accessibilityHidden(reading.bucket != nil || reading.lane != nil)
            Spacer(minLength: 0)
            if reading.locked {
                Button(action: onUnlock) {
                    Image(.lock)
                        .imageScale(.small)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .frame(
                            minWidth: CubbyTokens.hitTarget,
                            minHeight: CubbyTokens.hitTarget,
                            alignment: .trailing
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Locked. Tap or press Escape to release.")
                .accessibilityLabel("Unlock selected reading")
            }
        }
        .font(.caption.monospacedDigit())
        .lineLimit(1)
        .minimumScaleFactor(0.8)
        .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
    }

    @ViewBuilder private var figures: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            if let bucket = reading.bucket {
                Text(frame.label(bucket)).foregroundStyle(CubbyTokens.graphiteSecondary)
                // Only summed additive parts have a total; time awake never joins it.
                if let unit = frame.summedParts.first?.unit, let total = frame.partsTotal(at: bucket.key) {
                    Text(PlotAdapter.format(total, unit: unit))
                        .foregroundStyle(CubbyTokens.foreground)
                }
                ForEach(frame.leading(at: bucket.key)) { lane in
                    HStack(spacing: CubbyTokens.Space.xs) {
                        ChartSwatch(style: lane.style)
                        Text(lane.points.first { $0.id == bucket.key }?.valueText ?? "—")
                            .foregroundStyle(CubbyTokens.foreground)
                    }
                }
                if let delta = frame.compareDelta(at: bucket.key) {
                    Text("\(delta) vs prior").foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            } else if let lane = reading.lane {
                ChartSwatch(style: lane.style)
                Text(lane.label).foregroundStyle(CubbyTokens.graphiteSecondary)
                Text(lane.figureText).foregroundStyle(CubbyTokens.foreground)
            } else {
                Text(frame.summary).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }
}

/// The lanes ranked by size under a `PlotChart`: swatch, name and the read bucket's value (or the
/// window's), a share for a donut, and the caller's trailing drill for each lane.
extension PlotFrame {
    /// The positive parts of one whole; a below-zero lane is not a share of it.
    fileprivate var donutSlices: [PlotLane] {
        summedParts.filter { ($0.figure ?? 0) > 0 }
    }
}

package struct PlotLegend<Trailing: View>: View {
    private let frame: PlotFrame
    private let mode: PlotChartMode
    @Binding private var selection: MarkSelection
    private let trailing: (PlotLane, PlotBucket?) -> Trailing

    package init(
        frame: PlotFrame, mode: PlotChartMode, selection: Binding<MarkSelection>,
        @ViewBuilder trailing: @escaping (PlotLane, PlotBucket?) -> Trailing
    ) {
        self.frame = frame
        self.mode = mode
        _selection = selection
        self.trailing = trailing
    }

    package var body: some View {
        let bucket = mode.readsBuckets ? frame.bucket(selection.active) : nil
        let lanes = PlotAdapter.ranked(frame.lanes)
        let parts = frame.donutSlices
        VStack(spacing: 0) {
            ForEach(Array(lanes.enumerated()), id: \.element.id) { index, lane in
                if index > 0 {
                    Separator()
                }
                row(lane, bucket: bucket, parts: parts)
            }
        }
    }

    private func row(_ lane: PlotLane, bucket: PlotBucket?, parts: [PlotLane]) -> some View {
        let value =
            bucket.map { bucket in lane.points.first { $0.id == bucket.key }?.valueText ?? "—" }
            ?? lane.figureText
        let isSlice = mode == .donut && parts.contains { $0.id == lane.id }
        let isSelected = isSlice && selection.active == lane.id
        let share = isSlice ? PlotAdapter.share(lane, of: parts) : nil
        let info = HStack(spacing: CubbyTokens.Space.sm) {
            ChartSwatch(style: lane.style)
            VStack(alignment: .leading, spacing: 0) {
                Text(lane.label)
                    .foregroundStyle(CubbyTokens.foreground)
                    .lineLimit(1)
                if let note = PlotAdapter.suggestedNote(lane, readsBucket: bucket != nil) {
                    Text(note)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            Spacer(minLength: CubbyTokens.Space.sm)
            if let share {
                Text(share).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            Text(value).foregroundStyle(CubbyTokens.foreground)
        }
        .frame(maxWidth: .infinity, minHeight: CubbyTokens.hitTarget, alignment: .leading)
        .contentShape(Rectangle())

        return HStack(spacing: CubbyTokens.Space.sm) {
            if isSlice {
                Button {
                    selection.toggle(lane.id)
                } label: {
                    info
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityHint(
                    selection.locked == lane.id
                        ? "Releases this slice" : "Locks this slice on the chart")
            } else {
                info
            }
            trailing(lane, bucket)
        }
        .font(.callout.monospacedDigit())
        .frame(minHeight: CubbyTokens.hitTarget)
        .background(isSelected ? CubbyTokens.well : .clear)
        .onHover { hovering in
            guard isSlice, !selection.isLocked else { return }
            selection.preview(hovering ? lane.id : nil)
        }
    }
}

/// Axis labels and hit testing shared by the plot views.
package enum PlotAxis {
    fileprivate nonisolated static let donutInnerRadius: CGFloat = 0.62

    /// About `count` evenly spaced keys to label, always including the newest.
    package nonisolated static func labelKeys(_ keys: [String], count: Int) -> [String] {
        guard keys.count > count, count > 1 else { return keys }
        let step = Int((Double(keys.count - 1) / Double(count - 1)).rounded(.up))
        var picked = stride(from: keys.count - 1, through: 0, by: -step).map { keys[$0] }
        picked.reverse()
        return picked
    }

    /// A short tick: `$1.2k`, `7h`, `12`.
    package nonisolated static func tick(_ value: Double, unit: PlotUnit) -> String {
        switch unit {
        case .currencyCents, .usd:
            let dollars = unit == .currencyCents ? value / 100 : value
            return abs(dollars) >= 1000
                ? "$\(ValueFormat.count(dollars / 1000, maxFractionDigits: 1))k"
                : ValueFormat.currency(dollars)
        case .days: return "\(ValueFormat.count(value, maxFractionDigits: 1))d"
        case .hours: return "\(ValueFormat.count(value, maxFractionDigits: 1))h"
        case .minutes: return "\(ValueFormat.count(value))m"
        case .percent: return "\(ValueFormat.count(value))%"
        case .steps, .points:
            return abs(value) >= 1000
                ? "\(ValueFormat.count(value / 1000, maxFractionDigits: 1))k" : ValueFormat.count(value)
        default: return ValueFormat.count(value, maxFractionDigits: 1)
        }
    }

    /// The donut slice under `point`: Swift Charts starts at twelve o'clock and runs clockwise.
    /// Nil inside the hole or outside the ring's square.
    package nonisolated static func slice(at point: CGPoint, in size: CGSize, weights: [Double]) -> Int? {
        let radius = min(size.width, size.height) / 2
        let dx = point.x - size.width / 2
        let dy = point.y - size.height / 2
        let distance = (dx * dx + dy * dy).squareRoot()
        guard radius > 0, distance <= radius, distance >= radius * donutInnerRadius else { return nil }
        var angle = atan2(dx, -dy)
        if angle < 0 { angle += 2 * .pi }
        let frames = MarkGeometry.frames(weights: weights, width: 2 * .pi, gap: 0)
        return MarkGeometry.index(at: angle, in: frames)
    }
}

/// VoiceOver's audio graph for every lane over the shared buckets.
private struct PlotAudioGraph: AXChartDescriptorRepresentable {
    let title: String
    let frame: PlotFrame

    func makeChartDescriptor() -> AXChartDescriptor {
        let values = frame.lanes.flatMap { $0.points.compactMap(\.value) }
        let low = min(values.min() ?? 0, 0)
        let high = max(values.max() ?? 1, low + 1)
        let unit = frame.lanes.first?.unit ?? .count
        return AXChartDescriptor(
            title: title, summary: frame.summary,
            xAxis: AXCategoricalDataAxisDescriptor(
                title: "Period", categoryOrder: frame.buckets.map(\.label)),
            yAxis: AXNumericDataAxisDescriptor(
                title: "Value", range: low...high, gridlinePositions: [],
                valueDescriptionProvider: { PlotAdapter.format($0, unit: unit) }),
            additionalAxes: [],
            series: frame.lanes.map { lane in
                AXDataSeriesDescriptor(
                    name: lane.label, isContinuous: !lane.additive,
                    dataPoints: lane.points.map { AXDataPoint(x: $0.label, y: $0.value, label: $0.valueText) }
                )
            })
    }
}

/// VoiceOver's audio graph and data table for a donut chart's positive slices.
private struct PlotDonutAudioGraph: AXChartDescriptorRepresentable {
    let title: String
    let frame: PlotFrame
    let slices: [PlotLane]

    func makeChartDescriptor() -> AXChartDescriptor {
        let maxValue = slices.compactMap(\.figure).max() ?? 0
        let high = maxValue > 0 ? maxValue : 1
        let unit = slices.first?.unit ?? frame.lanes.first?.unit ?? .count
        return AXChartDescriptor(
            title: title, summary: frame.summary,
            xAxis: AXCategoricalDataAxisDescriptor(
                title: "Category", categoryOrder: slices.map(\.label)),
            yAxis: AXNumericDataAxisDescriptor(
                title: "Value", range: 0...high, gridlinePositions: [],
                valueDescriptionProvider: { PlotAdapter.format($0, unit: unit) }),
            additionalAxes: [],
            series: [
                AXDataSeriesDescriptor(
                    name: title, isContinuous: false,
                    dataPoints: slices.map { lane in
                        AXDataPoint(
                            x: lane.label, y: lane.figure ?? 0,
                            label: "\(lane.figureText), \(PlotAdapter.share(lane, of: slices))")
                    })
            ])
    }
}

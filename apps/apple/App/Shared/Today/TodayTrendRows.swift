import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Today's trend strip: one row per series over the same 30 daily buckets, all bound to one
/// reading. Dragging any spark reads that day on every row (with a haptic tick on iPhone); a tap
/// locks it, and each row then offers its records for that day. At rest a row shows the window's
/// figure and its change against the 30 days before.
struct TodayTrendRows: View {
    @Environment(AppModel.self) private var appModel
    let model: TodayTrendsModel
    @State private var selection = MarkSelection()

    var body: some View {
        switch model.load.state {
        case .loading:
            LoadingIndicator(label: "Loading trends")
                .frame(minHeight: CubbyTokens.touchTarget, alignment: .leading)
        case .failed: EmptyView()
        case .loaded(let frame):
            let lanes = TodayTrendsModel.rows(frame)
            if lanes.isEmpty {
                Text("Nothing recorded in the last \(TodayTrendsModel.days) days.").font(.callout)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(lanes) { lane in
                    TodayTrendRow(
                        lane: lane, frame: frame, label: model.shortLabels[lane.metric] ?? lane.label,
                        selection: $selection)
                }
            }
        }
        RetainedLoadFailure(load: model.load) { await model.refresh(reloadCatalog: true) }
        destination("Spending by category", icon: .money, route: .spendingBreakdown)
            .accessibilityIdentifier("today.trends.spending")
        if let frame = model.load.value,
            TodayTrendsModel.rows(frame).contains(where: { $0.metric == .healthSleepDuration })
        {
            destination("Sleep stages", icon: .sleep, route: .healthArchive)
                .accessibilityIdentifier("today.trends.sleep")
        }
    }

    private func destination(_ title: String, icon: CubbyIcon, route: Route) -> some View {
        Button {
            appModel.navigator.push(route)
        } label: {
            HStack(spacing: CubbyTokens.Space.sm) {
                Label(title, icon: icon).foregroundStyle(CubbyTokens.foreground)
                Spacer(minLength: CubbyTokens.Space.sm)
                Image(.chevronRight)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.tertiary)
                    .accessibilityHidden(true)
            }
            .frame(maxWidth: .infinity, minHeight: rowHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var rowHeight: CGFloat {
        #if os(macOS)
            CubbyTokens.controlHeight
        #else
            CubbyTokens.touchTarget
        #endif
    }
}

/// One series: its name, the figure (the read day's value, or the window's), and a spark tinted
/// with the series' plot colour.
private struct TodayTrendRow: View {
    let lane: PlotLane
    let frame: PlotFrame
    let label: String
    @Binding var selection: MarkSelection
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    #if os(iOS)
        @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif

    private var stacksVertically: Bool {
        if dynamicTypeSize.isAccessibilitySize { return true }
        #if os(iOS)
            if selection.isLocked && horizontalSizeClass == .compact { return true }
        #endif
        return false
    }

    var body: some View {
        Group {
            if stacksVertically {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    metricsBlock
                    chartCluster(maxChartWidth: .infinity)
                }
            } else {
                HStack(alignment: .center, spacing: CubbyTokens.Space.md) {
                    metricsBlock
                        .frame(maxWidth: .infinity, alignment: .leading)
                    chartCluster(maxChartWidth: 128)
                }
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .accessibilityElement(children: .contain)
    }

    private var metricsBlock: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(label)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(CubbyTokens.foreground)
            WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                Text(figure)
                    .font(.callout.monospacedDigit().weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                Text(detail)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            .accessibilityElement(children: .combine)
        }
    }

    private func chartCluster(maxChartWidth: CGFloat) -> some View {
        HStack(spacing: 0) {
            PeriodSeriesChart(lane: lane, selection: $selection, height: 20)
                .frame(maxWidth: maxChartWidth)
            if selection.isLocked {
                PlotDrillLink(lane: lane, frame: frame, bucket: frame.bucket(selection.locked))
            }
        }
    }

    private var active: PeriodPoint? {
        lane.points.first { $0.id == selection.active }
    }

    private var figure: String {
        active?.valueText ?? lane.figureText
    }

    /// The read day, or how the window compares with the 30 days before it.
    private var detail: String {
        if let bucket = frame.bucket(active?.id) { return frame.label(bucket) }
        let span = lane.additive ? "\(TodayTrendsModel.days) days" : "\(TodayTrendsModel.days)d avg"
        guard let delta = PlotAdapter.delta(lane.figure, from: lane.compareFigure, unit: lane.unit) else {
            return span
        }
        return "\(span) · \(delta)"
    }
}

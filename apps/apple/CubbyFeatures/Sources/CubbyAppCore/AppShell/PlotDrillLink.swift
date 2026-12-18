import CubbyDesignSystem
import CubbyKit
import SwiftUI

extension PlotDrillDestination {
    /// The native list under the drill's filters. A pivot stays a web view (`OpenOnWebButton`).
    package var route: Route { .entityList(entity, filters: filters) }
}

/// Opens the records behind one plot lane: the read bucket's when one is locked (clamped to the
/// window), else the whole window's. Draws nothing when the lane has no drill, its filters have no
/// native list filter, or the bucket lies outside the window.
package struct PlotDrillLink: View {
    package enum Style { case icon, text }

    private let lane: PlotLane
    private let frame: PlotFrame
    private let bucket: PlotBucket?
    private let style: Style

    package init(lane: PlotLane, frame: PlotFrame, bucket: PlotBucket?, style: Style = .icon) {
        self.lane = lane
        self.frame = frame
        self.bucket = bucket
        self.style = style
    }

    package var body: some View {
        if let drill = lane.drill, let range = frame.drillRange(bucket),
            let destination = PlotDrillMapper.destination(drill, start: range.start, end: range.end)
        {
            let title = PlotAdapter.drillTitle(lane, count: PlotAdapter.drillCount(lane, bucket: bucket))
            let scope = bucket.map { "in \(frame.label($0))" } ?? "in this range"
            NavigationLink(value: destination.route) {
                switch style {
                case .icon:
                    Image(.open)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.interaction)
                        .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                case .text:
                    HStack(spacing: CubbyTokens.Space.xs) {
                        Text(title)
                        Image(.chevronRight).imageScale(.small)
                    }
                    .font(.caption.weight(.medium))
                    .foregroundStyle(CubbyTokens.interaction)
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
                }
            }
            .buttonStyle(.plain)
            .help("\(title) \(scope)")
            .accessibilityLabel("\(title) \(scope), \(lane.label)")
        }
    }
}

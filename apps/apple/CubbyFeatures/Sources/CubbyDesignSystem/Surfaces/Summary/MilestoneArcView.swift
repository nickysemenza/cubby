import CubbyKitCore
import Foundation
import SwiftUI

/// One dated point on a Summary's arc: a sub-project finish, a transplant, an expected harvest.
package struct SummaryMilestone: Identifiable, Hashable {
    package let id: String
    package let label: String
    package let icon: CubbyIcon?
    package let date: Date
    package let isDone: Bool

    package init(id: String, label: String, date: Date, isDone: Bool, icon: CubbyIcon? = nil) {
        self.id = id
        self.label = label
        self.icon = icon
        self.date = date
        self.isDone = isDone
    }
}

/// A horizontal season or schedule track from start to end: the elapsed part filled in the
/// record's domain hue, milestones as dots, and a terracotta Today tick. The dated list beneath
/// carries the meaning (overdue milestones say so in words); the track is shape only.
package struct MilestoneArcView: View {
    private let start: Date
    private let end: Date
    private let today: Date
    private let milestones: [SummaryMilestone]
    private let tint: Color
    @ScaledMetric(relativeTo: .caption) private var trackHeight: CGFloat = 22

    package init(
        start: Date, end: Date, today: Date = .now, milestones: [SummaryMilestone] = [],
        tint: Color = CubbyTokens.cta
    ) {
        self.start = min(start, end)
        self.end = max(start, end)
        self.today = today
        self.milestones = milestones.sorted { $0.date < $1.date }
        self.tint = tint
    }

    private func fraction(_ date: Date) -> CGFloat {
        let span = end.timeIntervalSince(start)
        guard span > 0 else { return date >= end ? 1 : 0 }
        return CGFloat(min(max(date.timeIntervalSince(start) / span, 0), 1))
    }

    private var todayInRange: Bool { today >= start && today <= end }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            track
            HStack {
                Text(Self.day(start))
                Spacer(minLength: CubbyTokens.Space.sm)
                if todayInRange {
                    Text("Today").foregroundStyle(CubbyTokens.urgency)
                } else if today > end {
                    Text("Past end date").foregroundStyle(CubbyTokens.urgency)
                }
                Spacer(minLength: CubbyTokens.Space.sm)
                Text(Self.day(end))
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            if !milestones.isEmpty {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    ForEach(milestones) { MilestoneRow(milestone: $0, today: today) }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var track: some View {
        GeometryReader { proxy in
            let width = proxy.size.width
            let mid = proxy.size.height / 2
            ZStack(alignment: .leading) {
                Capsule().fill(CubbyTokens.well).frame(height: 4).position(x: width / 2, y: mid)
                Capsule().fill(tint).frame(width: width * fraction(today), height: 4)
                    .position(x: width * fraction(today) / 2, y: mid)
                ForEach(milestones) { milestone in
                    Circle()
                        .fill(milestone.isDone ? tint : CubbyTokens.surface)
                        .overlay(Circle().strokeBorder(tint, lineWidth: 1.5))
                        .frame(width: 10, height: 10)
                        .position(x: min(max(width * fraction(milestone.date), 5), width - 5), y: mid)
                }
                if todayInRange {
                    Rectangle().fill(CubbyTokens.urgency).frame(width: 2, height: proxy.size.height)
                        .position(x: width * fraction(today), y: mid)
                }
            }
        }
        .frame(height: trackHeight)
        .accessibilityHidden(true)
    }

    static func day(_ date: Date) -> String {
        DatePresentation.format(date, as: .monthDay)
    }
}

/// One milestone in the dated list: done, upcoming, or overdue in words and glyph.
private struct MilestoneRow: View {
    let milestone: SummaryMilestone
    let today: Date

    private var overdue: Bool { !milestone.isDone && milestone.date < today }

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            Image(milestone.isDone ? .success : overdue ? .error : .incomplete)
                .foregroundStyle(
                    milestone.isDone
                        ? CubbyTokens.positive : overdue ? CubbyTokens.urgency : CubbyTokens.graphiteSecondary
                )
                .font(.caption)
                .accessibilityHidden(true)
            AttributeLabel(milestone.label, icon: milestone.icon)
                .font(.subheadline)
                .foregroundStyle(milestone.isDone ? CubbyTokens.foregroundSecondary : CubbyTokens.foreground)
                .lineLimit(2)
            Spacer(minLength: CubbyTokens.Space.sm)
            Text(
                overdue
                    ? "Overdue · \(MilestoneArcView.day(milestone.date))"
                    : MilestoneArcView.day(milestone.date)
            )
            .font(.caption.monospacedDigit())
            .foregroundStyle(overdue ? CubbyTokens.urgency : CubbyTokens.graphiteSecondary)
        }
        .accessibilityElement(children: .combine)
        .accessibilityValue(milestone.isDone ? "Done" : overdue ? "Overdue" : "Upcoming")
    }
}

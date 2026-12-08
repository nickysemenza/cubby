import SwiftUI

/// A stateful record's lifecycle, as a Clearbill-style stepper: done steps are filled pine, the
/// current step is ringed, later steps are hollow. Purchases read `Ordered → Shipped → Delivered →
/// Stocked → Reconciled`; Products read `Identified → Priced → Stocked → Nutrition → Verified`.
/// At accessibility sizes the steps stack vertically so labels never truncate.
package struct LifecycleStepperView: View {
    package let steps: [String]
    /// The index of the current step; `steps.count` means every step is done.
    package let current: Int
    package var finished = false
    package var failed = false

    package init(steps: [String], current: Int, finished: Bool = false, failed: Bool = false) {
        self.steps = steps
        self.current = current
        self.finished = finished
        self.failed = failed
    }

    @Environment(\.dynamicTypeSize) private var textSize
    @ScaledMetric(relativeTo: .caption2) private var markSize: CGFloat = 16

    package var body: some View {
        let layout =
            textSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.xs))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 0))
        layout {
            // Step names are unique within a lifecycle, so each step keeps its identity (and its
            // animation) when the list changes.
            ForEach(Array(steps.enumerated()), id: \.element) { index, step in
                stepView(index: index, title: step)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Lifecycle")
        .accessibilityValue(accessibilityValue)
    }

    @ViewBuilder private func stepView(index: Int, title: String) -> some View {
        let done = index < current || (finished && index == current)
        let isCurrent = index == current && !done
        let isStuck = isCurrent && failed
        let ringColor = isStuck ? CubbyTokens.destructive : CubbyTokens.cta
        let mark = ZStack {
            Circle()
                .fill(
                    done
                        ? CubbyTokens.cta
                        : (isStuck ? CubbyTokens.destructiveSurface : CubbyTokens.surface))
            Circle()
                .strokeBorder(
                    done || isCurrent ? ringColor : CubbyTokens.hairlineStrong,
                    lineWidth: isCurrent ? 2 : 1)
            if done {
                Image(systemName: "checkmark").font(.system(size: markSize / 2, weight: .bold))
                    .foregroundStyle(CubbyTokens.onAccent)
            } else if isStuck {
                Image(systemName: "xmark").font(.system(size: markSize / 2, weight: .bold))
                    .foregroundStyle(CubbyTokens.destructive)
            }
        }
        .frame(width: markSize, height: markSize)
        if textSize.isAccessibilitySize {
            HStack(spacing: CubbyTokens.Space.sm) {
                mark
                Text(title).font(.footnote.weight(isCurrent ? .semibold : .regular))
            }
        } else {
            VStack(spacing: CubbyTokens.Space.xs) {
                HStack(spacing: 0) {
                    connector(visible: index > 0, done: index <= current && !isStuck)
                    mark
                    connector(visible: index < steps.count - 1, done: index < current)
                }
                let titleWeight: Font.Weight =
                    isCurrent || (finished && index == current) ? .semibold : .regular
                Text(title)
                    .font(.caption2.weight(titleWeight))
                    .foregroundStyle(
                        isStuck
                            ? CubbyTokens.destructive
                            : (done || isCurrent ? CubbyTokens.foreground : CubbyTokens.graphiteSecondary)
                    )
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity)
        }
    }

    private func connector(visible: Bool, done: Bool) -> some View {
        Rectangle()
            .fill(visible ? (done ? CubbyTokens.cta : CubbyTokens.hairlineStrong) : .clear)
            .frame(height: 2)
            .frame(maxWidth: .infinity)
    }

    private var accessibilityValue: String {
        guard current < steps.count else { return "Complete: \(steps.joined(separator: ", "))" }
        if finished { return "Complete: \(steps[current])" }
        if failed { return "Failed at step \(current + 1) of \(steps.count), \(steps[current])" }
        return "Step \(current + 1) of \(steps.count), \(steps[current])"
    }
}

import SwiftUI

/// A stateful record's lifecycle, as a Clearbill-style stepper: done steps are filled pine, the
/// current step is ringed, later steps are hollow. Purchases read `Ordered → Shipped → Delivered →
/// Stocked → Reconciled`; Products read `Identified → Priced → Stocked → Nutrition → Verified`.
/// At accessibility sizes the steps stack vertically so labels never truncate.
package struct LifecycleStepperView: View {
    package let steps: [String]
    /// The index of the current step; `steps.count` means every step is done.
    package let current: Int

    package init(steps: [String], current: Int) {
        self.steps = steps
        self.current = current
    }

    @Environment(\.dynamicTypeSize) private var textSize

    package var body: some View {
        let layout =
            textSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.xs))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 0))
        layout {
            ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                stepView(index: index, title: step)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText)
    }

    @ViewBuilder private func stepView(index: Int, title: String) -> some View {
        let done = index < current
        let isCurrent = index == current
        let mark = ZStack {
            Circle()
                .fill(done ? CubbyTokens.cta : CubbyTokens.surface)
            Circle()
                .strokeBorder(
                    done || isCurrent ? CubbyTokens.cta : CubbyTokens.hairlineStrong,
                    lineWidth: isCurrent ? 2 : 1)
            if done {
                Image(systemName: "checkmark").font(.system(size: 8, weight: .bold))
                    .foregroundStyle(CubbyTokens.onAccent)
            }
        }
        .frame(width: 16, height: 16)
        if textSize.isAccessibilitySize {
            HStack(spacing: CubbyTokens.Space.sm) {
                mark
                Text(title).font(.footnote.weight(isCurrent ? .semibold : .regular))
            }
        } else {
            VStack(spacing: CubbyTokens.Space.xs) {
                HStack(spacing: 0) {
                    connector(visible: index > 0, done: done || isCurrent)
                    mark
                    connector(visible: index < steps.count - 1, done: done)
                }
                Text(title)
                    .font(.caption2.weight(isCurrent ? .semibold : .regular))
                    .foregroundStyle(
                        done || isCurrent ? CubbyTokens.foreground : CubbyTokens.graphiteSecondary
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

    private var accessibilityText: String {
        guard current < steps.count else { return "Lifecycle complete: \(steps.joined(separator: ", "))" }
        return "Step \(current + 1) of \(steps.count), \(steps[current])"
    }
}

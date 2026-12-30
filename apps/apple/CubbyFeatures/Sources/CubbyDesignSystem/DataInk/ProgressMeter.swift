import CubbyKitCore
import SwiftUI

/// How far work has come, drawn from a `ProgressValue`'s counts alone: a total of 12 or fewer as
/// one segment per unit, a larger one as a proportional bar, and an unknown total as a dashed
/// indeterminate track. `row` is a 40×5 track beside its label; `block` a full-width track over
/// it. Hollow always means queued.
///
/// `init(fraction:)` draws the same track for a plain share (a walk's position, an import's
/// coverage) that has no unit counts, so every determinate bar in the app reads alike instead
/// of mixing system `ProgressView` bars and hand-drawn rectangles.
package struct ProgressMeter: View {
    package enum Variant { case row, block }

    private enum Source {
        case value(ProgressValue)
        case fraction(Double, label: String?)
    }

    private let source: Source
    private let note: String?
    private let variant: Variant
    /// Draws completed work in the paused colour.
    private let paused: Bool
    private let showsLabel: Bool

    package init(
        value: ProgressValue, note: String? = nil, variant: Variant = .block, paused: Bool = false,
        showsLabel: Bool = true
    ) {
        source = .value(value)
        self.note = note
        self.variant = variant
        self.paused = paused
        self.showsLabel = showsLabel
    }

    /// A determinate share, clamped to 0…1; `label` is drawn beside or under the track and spoken.
    package init(fraction: Double, label: String? = nil, variant: Variant = .block) {
        source = .fraction(fraction.isFinite ? min(max(fraction, 0), 1) : 0, label: label)
        note = nil
        self.variant = variant
        paused = false
        showsLabel = label != nil
    }

    private var title: String {
        switch source {
        case .value(let value):
            [
                value.label, value.failed > 0 ? "\(value.failed) failed" : nil,
                value.stalled > 0 ? "\(value.stalled) stalled" : nil, note,
            ].compactMap { $0 }.joined(separator: " · ")
        case .fraction(_, let label):
            label ?? "Progress"
        }
    }

    private var spokenTitle: String {
        switch source {
        case .value(let value) where value.total == nil: return "\(title), total unknown"
        default: return title
        }
    }

    package var body: some View {
        let layout =
            variant == .row
            ? AnyLayout(HStackLayout(spacing: CubbyTokens.Space.sm))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.xs))
        layout {
            track
                .frame(width: variant == .row ? 40 : nil, height: variant == .row ? 5 : 6)
                .frame(maxWidth: variant == .row ? nil : .infinity)
            if showsLabel {
                Text(title)
                    .font(variant == .row ? .caption : .subheadline)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
                    .lineLimit(variant == .row ? 1 : nil)
                    .fixedSize(horizontal: false, vertical: variant == .block)
                    .truncationMode(.tail)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spokenTitle)
        .accessibilityValue(accessibilityPercent)
    }

    private var accessibilityPercent: String {
        guard case .fraction(let fraction, _) = source else { return "" }
        return "\(Int((fraction * 100).rounded())) percent"
    }

    @ViewBuilder private var track: some View {
        switch source {
        case .value(let value): unitTrack(value.track)
        case .fraction(let fraction, _): fractionTrack(fraction)
        }
    }

    /// One done run over the hairline track, full width at 1 (no trailing run gap).
    private func fractionTrack(_ fraction: Double) -> some View {
        let done = CubbyTokens.Work.progressDone
        let hairline = CubbyTokens.hairline
        return Canvas { context, size in
            context.fill(
                // token-ok: micro-geometry corner radius smaller than chip token
                Path(roundedRect: CGRect(origin: .zero, size: size), cornerRadius: 1.5),
                with: .color(hairline))
            context.fill(
                Path(
                    roundedRect: CGRect(x: 0, y: 0, width: size.width * fraction, height: size.height),
                    // token-ok: micro-geometry corner radius smaller than chip token
                    cornerRadius: 1.5),
                with: .color(done))
        }
    }

    private func unitTrack(_ track: ProgressValue.Track) -> some View {
        let done = paused ? CubbyTokens.Work.paused : CubbyTokens.Work.progressDone
        let colors: [ProgressValue.UnitState: Color] = [
            .done: done, .active: CubbyTokens.Work.running, .failed: CubbyTokens.Work.failed,
            .stalled: CubbyTokens.Work.stalledMark, .queued: CubbyTokens.Work.queued,
        ]
        let hairline = CubbyTokens.hairline
        return Canvas { context, size in
            let gap: CGFloat = 2
            switch track {
            case .indeterminate:
                var x: CGFloat = 0
                while x < size.width {
                    context.fill(
                        // token-ok: micro-geometry corner radius smaller than chip token
                        Path(roundedRect: CGRect(x: x, y: 0, width: 4, height: size.height), cornerRadius: 1),
                        with: .color(colors[.active]!))
                    x += 8
                }
            case .segments(let units):
                guard !units.isEmpty else { return }
                let width = max(1, (size.width - gap * CGFloat(units.count - 1)) / CGFloat(units.count))
                for (index, unit) in units.enumerated() {
                    let rect = CGRect(
                        x: CGFloat(index) * (width + gap), y: 0, width: width, height: size.height)
                    // token-ok: micro-geometry corner radius smaller than chip token
                    let path = Path(roundedRect: rect, cornerRadius: 1.5)
                    if unit.state == .queued {
                        context.stroke(path.strokedPath(.init(lineWidth: 1)), with: .color(colors[.queued]!))
                    } else {
                        context.fill(path, with: .color(colors[unit.state]!))
                    }
                }
            case .bar(let runs):
                context.fill(
                    // token-ok: micro-geometry corner radius smaller than chip token
                    Path(roundedRect: CGRect(origin: .zero, size: size), cornerRadius: 1.5),
                    with: .color(hairline))
                var x: CGFloat = 0
                for (index, run) in runs.enumerated() {
                    let span = size.width * run.fraction
                    if run.state != .queued {
                        let inset = index == runs.count - 1 ? 0 : min(gap, span / 2)
                        context.fill(
                            Path(CGRect(x: x, y: 0, width: max(0, span - inset), height: size.height)),
                            with: .color(colors[run.state]!))
                    }
                    x += span
                }
            }
        }
    }
}

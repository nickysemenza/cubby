import CubbyKitCore
import SwiftUI

/// One check's or grouped run's share of a record's score. Diagnostics are excluded.
package struct ScoreSegment: Identifiable, Hashable, Sendable {
    package enum State: Hashable, Sendable {
        case pass, gap, essentialGap, defect, exempt

        package var label: String {
            switch self {
            case .pass: SharedCopy.QualityCheck.passed
            case .gap: SharedCopy.QualityCheck.missing
            case .essentialGap: SharedCopy.QualityCheck.missingEssential
            case .defect: SharedCopy.QualityCheck.problem
            case .exempt: SharedCopy.QualityCheck.exempt
            }
        }
    }

    package let id: String
    package let label: String
    package let state: State
    /// Relative width; an essential check can weigh more than another check.
    package let weight: Double
    package let checkCount: Int

    package nonisolated init(
        id: String, label: String, state: State, weight: Double = 1, checkCount: Int = 1
    ) {
        self.id = id
        self.label = label
        self.state = state
        self.weight = weight
        self.checkCount = checkCount
    }

    package var title: String { "\(label) · \(state.label)" }
}

package extension ScoreSegment.State {
    var fill: Color {
        switch self {
        case .pass: CubbyTokens.positive
        case .gap: CubbyTokens.warning
        case .essentialGap: CubbyTokens.urgency
        case .defect: CubbyTokens.destructive
        case .exempt: CubbyTokens.graphiteSecondary
        }
    }

    /// The same state as text ink, which the mark's fill is too light for.
    var ink: Color {
        switch self {
        case .gap: CubbyTokens.warningInk
        default: fill
        }
    }

    var symbol: CubbyIcon {
        switch self {
        case .pass: .check
        case .gap, .essentialGap, .defect: .warning
        case .exempt: .excluded
        }
    }
}

/// A check's contribution out of 100, based on its share of the counted weight.
/// Exempt checks and diagnostics are outside the denominator.
package enum ScorePoints {
    package nonisolated static func share(weight: Double, totalWeight: Double) -> Double {
        totalWeight > 0 && weight > 0 ? (100 * weight) / totalWeight : 0
    }

    /// `25`, `14.3`, `8.3`: at most one decimal (golden vector `score-points.json`).
    package nonisolated static func text(_ points: Double) -> String {
        ValueFormat.count(points, maxFractionDigits: 1)
    }

    package nonisolated static func contribution(
        _ state: ScoreSegment.State?, weight: Double, totalWeight: Double
    ) -> String {
        let points = text(share(weight: weight, totalWeight: totalWeight))
        switch state {
        case .pass: return "+\(points)"
        case .gap, .essentialGap: return "0/\(points)"
        case .defect: return weight > 0 ? "0/\(points)" : SharedCopy.QualityCheck.problem
        case .exempt: return SharedCopy.QualityCheck.exempt
        case nil: return weight == 0 ? SharedCopy.QualityCheck.clean : "—"
        }
    }

    package nonisolated static func spoken(
        _ state: ScoreSegment.State?, weight: Double, totalWeight: Double
    ) -> String {
        let points = text(share(weight: weight, totalWeight: totalWeight))
        switch state {
        case .pass: return SharedCopy.QualityCheck.earns(points: points)
        case .gap, .essentialGap: return SharedCopy.QualityCheck.holdsBack(points: points)
        case .defect: return SharedCopy.QualityCheck.forcesProblem
        case .exempt: return SharedCopy.QualityCheck.exemptFromScore
        case nil: return SharedCopy.QualityCheck.outsideScore
        }
    }
}

/// A record's checks as one proportional strip. Exempt checks are hatched and a gap is hollow, so
/// state never rests on colour. Bound to a selection it reads check by check; without one it is
/// a passive, labelled picture for a list row.
package struct SegmentedScoreBar: View {
    private let segments: [ScoreSegment]
    private let label: String
    private let selection: Binding<MarkSelection>?
    @ScaledMetric(relativeTo: .caption) private var height: CGFloat = 8
    private static let gap: CGFloat = 2

    package init(segments: [ScoreSegment], label: String, selection: Binding<MarkSelection>? = nil) {
        self.segments = segments
        self.label = label
        self.selection = selection
    }

    package var body: some View {
        if let selection {
            strip
                .frame(height: height)
                // A touch or click target around a thin mark, without a taller mark.
                .frame(minHeight: CubbyTokens.hitTarget)
                .markReading(
                    selection, ids: segments.map(\.id), label: label,
                    spoken: { id in
                        segments.first { $0.id == id }?.title ?? summary
                    },
                    locate: { point, size in
                        MarkGeometry.index(
                            at: point.x,
                            in: MarkGeometry.frames(
                                weights: segments.map(\.weight), width: size.width, gap: Self.gap)
                        ).map { segments[$0].id }
                    })
        } else {
            strip
                .frame(height: height * 0.75)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(label)
                .accessibilityValue(summary)
                .help(summary)
        }
    }

    private var strip: some View {
        Canvas { context, size in
            guard !segments.isEmpty else {
                context.fill(
                    // token-ok: micro-geometry corner radius smaller than chip token
                    Path(roundedRect: CGRect(origin: .zero, size: size), cornerRadius: 1.5),
                    with: .color(CubbyTokens.hairline))
                return
            }
            let active = selection?.wrappedValue.active
            let frames = MarkGeometry.frames(
                weights: segments.map(\.weight), width: size.width, gap: Self.gap)
            for (segment, frame) in zip(segments, frames) {
                let rect = CGRect(
                    x: frame.lowerBound, y: 0, width: frame.upperBound - frame.lowerBound,
                    height: size.height)
                var layer = context
                layer.opacity = active == nil || active == segment.id ? 1 : 0.35
                draw(segment.state, in: rect, context: &layer)
            }
        }
    }

    private func draw(_ state: ScoreSegment.State, in rect: CGRect, context: inout GraphicsContext) {
        // token-ok: micro-geometry corner radius smaller than chip token
        let shape = Path(roundedRect: rect, cornerRadius: 1.5)
        switch state {
        case .pass, .defect, .essentialGap:
            context.fill(shape, with: .color(state.fill))
        case .gap:
            // Hollow always means something is still owed (`ProgressMeter`).
            context.fill(shape, with: .color(state.fill.opacity(0.22)))
            context.stroke(
                // token-ok: micro-geometry corner radius smaller than chip token
                Path(roundedRect: rect.insetBy(dx: 0.75, dy: 0.75), cornerRadius: 1),
                with: .color(state.fill), lineWidth: 1.5)
        case .exempt:
            context.fill(shape, with: .color(CubbyTokens.hairline))
            context.clip(to: shape)
            var hatch = Path()
            var x = rect.minX - rect.height
            while x < rect.maxX {
                hatch.move(to: CGPoint(x: x, y: rect.maxY))
                hatch.addLine(to: CGPoint(x: x + rect.height, y: rect.minY))
                x += 4
            }
            context.stroke(hatch, with: .color(state.fill), lineWidth: 1)
        }
    }

    /// Exceptions first: what is missing by name, then how much passed.
    private var summary: String {
        guard !segments.isEmpty else { return SharedCopy.QualityCheck.noCountedChecks }
        let open = segments.filter {
            $0.state == .gap || $0.state == .essentialGap || $0.state == .defect
        }
        let rest: [ScoreSegment.State] = [.pass, .exempt]
        let counts = rest.compactMap { state -> String? in
            let count = segments.filter { $0.state == state }.reduce(0) { $0 + $1.checkCount }
            return count > 0 ? "\(ValueFormat.count(count)) \(state.label.lowercased())" : nil
        }
        return (open.map(\.title) + counts).joined(separator: ", ")
    }
}

import SwiftUI

/// Which mark of a chart, spark or segmented bar is being read. A pointer or drag only previews; a
/// tap, click or Return locks, so the reading survives the pointer leaving and its source can be
/// opened. Marks are named by their own id (a month bucket, a check), never by position, so two
/// rows bound to one selection read the same bucket and a live update keeps the locked one.
package struct MarkSelection: Hashable, Sendable {
    package private(set) var preview: String?
    package private(set) var locked: String?

    package nonisolated init(locked: String? = nil) {
        self.locked = locked
    }

    package nonisolated var active: String? { locked ?? preview }
    package nonisolated var isLocked: Bool { locked != nil }

    /// A locked reading ignores the pointer.
    package nonisolated mutating func preview(_ id: String?) {
        preview = isLocked ? nil : id
    }

    /// Locks `id`, or releases it when it is the one already locked.
    package nonisolated mutating func toggle(_ id: String) {
        locked = locked == id ? nil : id
        preview = nil
    }

    package nonisolated mutating func release() {
        locked = nil
        preview = nil
    }

    /// Moves the lock by `offset` marks, stopping at either end. With nothing active the first
    /// step lands on the newest (last) mark.
    package nonisolated mutating func step(_ offset: Int, in ids: [String]) {
        guard !ids.isEmpty else { return }
        let next: Int
        if let current = active.flatMap(ids.firstIndex(of:)) {
            next = min(max(current + offset, 0), ids.count - 1)
        } else {
            next = ids.count - 1
        }
        locked = ids[next]
        preview = nil
    }

    package nonisolated mutating func lock(_ id: String) {
        locked = id
        preview = nil
    }

    /// Drops a reading whose mark is gone (a shorter range, a removed check).
    package nonisolated mutating func prune(to ids: [String]) {
        if let locked, !ids.contains(locked) { self.locked = nil }
        if let preview, !ids.contains(preview) { self.preview = nil }
    }
}

/// Horizontal geometry shared by drawing and hit testing, so the mark under the pointer is always
/// the one that is drawn there.
package enum MarkGeometry {
    /// Weighted runs across `width` with `gap` between them. Nonpositive weights draw nothing.
    package nonisolated static func frames(weights: [Double], width: Double, gap: Double)
        -> [ClosedRange<Double>]
    {
        let positive = weights.map { $0.isFinite ? max($0, 0) : 0 }
        let total = positive.reduce(0, +)
        let drawn = positive.filter { $0 > 0 }.count
        let usable = max(width - gap * Double(max(drawn - 1, 0)), 0)
        var x = 0.0
        return positive.map { weight in
            guard weight > 0, total > 0 else { return x...x }
            let end = x + usable * weight / total
            defer { x = end + gap }
            return x...end
        }
    }

    /// The run nearest `x`, so a sliver and the gap beside it stay reachable.
    package nonisolated static func index(at x: Double, in frames: [ClosedRange<Double>]) -> Int? {
        frames.indices.filter { frames[$0].upperBound > frames[$0].lowerBound }.min {
            distance(x, frames[$0]) < distance(x, frames[$1])
        }
    }

    /// Evenly spaced buckets: the one whose band holds `x`.
    package nonisolated static func bucket(at x: Double, count: Int, width: Double) -> Int? {
        guard count > 0, width > 0 else { return nil }
        return min(max(Int(x / width * Double(count)), 0), count - 1)
    }

    private nonisolated static func distance(_ x: Double, _ frame: ClosedRange<Double>) -> Double {
        x < frame.lowerBound ? frame.lowerBound - x : max(x - frame.upperBound, 0)
    }
}

/// The one interaction every readable mark shares. Pointer previews and leaving restores; a tap or
/// click locks; a horizontal drag reads without stopping a vertical scroll (on iPhone and iPad each
/// mark it crosses ticks a selection haptic, which a hovering pointer never does); arrows, Home and
/// End step, Return locks, Escape releases (and otherwise stays free to close the surface). The
/// whole chart is one focus and VoiceOver stop that adjusts through its marks.
private struct MarkReading: ViewModifier {
    @Binding var selection: MarkSelection
    let ids: [String]
    let label: String
    let spoken: (String?) -> String
    let locate: (CGPoint, CGSize) -> String?

    @State private var size = CGSize.zero
    @State private var dragIsHorizontal: Bool?

    func body(content: Content) -> some View {
        content
            .contentShape(Rectangle())
            .onGeometryChange(for: CGSize.self, of: \.size) { size = $0 }
            .onContinuousHover { phase in
                switch phase {
                case .active(let point): preview(locate(point, size))
                case .ended: preview(nil)
                }
            }
            .gesture(
                SpatialTapGesture().onEnded { tap in
                    if let id = locate(tap.location, size) { selection.toggle(id) }
                }
            )
            .simultaneousGesture(drag)
            #if os(iOS)
                .sensoryFeedback(.selection, trigger: selection.preview) { _, next in
                    MarkScrub.ticks(dragging: dragIsHorizontal == true, to: next)
                }
            #endif
            .focusable()
            .onKeyPress(keys: [.leftArrow, .rightArrow, .home, .end, .return, .escape]) { press in
                handle(press.key)
            }
            .onChange(of: ids) { _, next in selection.prune(to: next) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
            .accessibilityValue(spoken(selection.active))
            .accessibilityAdjustableAction { direction in
                switch direction {
                case .increment: selection.step(1, in: ids)
                case .decrement: selection.step(-1, in: ids)
                @unknown default: break
                }
            }
            .accessibilityAction(named: "Release reading") { selection.release() }
    }

    /// Writes only when the mark changes, so a pointer crossing one bar is one update.
    private func preview(_ id: String?) {
        guard !selection.isLocked, selection.preview != id else { return }
        selection.preview(id)
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: 10)
            .onChanged { value in
                let horizontal =
                    dragIsHorizontal
                    ?? (abs(value.translation.width) > abs(value.translation.height))
                if dragIsHorizontal == nil { dragIsHorizontal = horizontal }
                if horizontal { preview(locate(value.location, size)) }
            }
            .onEnded { _ in
                dragIsHorizontal = nil
                preview(nil)
            }
    }

    private func handle(_ key: KeyEquivalent) -> KeyPress.Result {
        switch key {
        case .leftArrow: selection.step(-1, in: ids)
        case .rightArrow: selection.step(1, in: ids)
        case .home: if let first = ids.first { selection.lock(first) }
        case .end: if let last = ids.last { selection.lock(last) }
        case .return:
            guard let id = selection.active ?? ids.last else { return .ignored }
            selection.toggle(id)
        case .escape:
            guard selection.active != nil else { return .ignored }
            selection.release()
        default: return .ignored
        }
        return .handled
    }
}

/// When reading a mark earns a haptic tick.
package enum MarkScrub {
    /// Only a finger dragging across marks ticks, and only onto a mark: hover, a lock, and lifting
    /// the finger (which clears the preview) stay silent.
    package nonisolated static func ticks(dragging: Bool, to next: String?) -> Bool {
        dragging && next != nil
    }
}

package extension View {
    /// Makes a drawn chart or bar readable mark by mark; see `MarkReading`. `spoken` words the
    /// given mark, or the whole chart when nothing is active.
    func markReading(
        _ selection: Binding<MarkSelection>, ids: [String], label: String,
        spoken: @escaping (String?) -> String,
        locate: @escaping (CGPoint, CGSize) -> String?
    ) -> some View {
        modifier(
            MarkReading(selection: selection, ids: ids, label: label, spoken: spoken, locate: locate))
    }
}

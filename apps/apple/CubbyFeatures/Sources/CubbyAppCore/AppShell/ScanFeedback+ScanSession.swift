import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

package extension ScanFeedbackKind {
    /// `.added`/`.confirmed` count the row as-is → success. `.queued` (found in another bin;
    /// needs a decision before the walk can finish) → warning. `.failed` (the scanner or
    /// manual-entry field rejected the value outright) → error. `.pending` (submitted, still
    /// awaiting the server) has no feedback yet — it isn't a resolved outcome.
    init?(chipStatus: ScanSession.ChipStatus) {
        switch chipStatus {
        case .added, .confirmed: self = .success
        case .queued: self = .warning
        case .failed: self = .error
        case .pending: return nil
        }
    }
}

package extension ScanFeedbackEvent {
    /// Returns the newly settled chip outcome between `old` and `new`, matched by chip ID so an
    /// older chip settling behind a newer `.pending` chip still fires its own feedback and never
    /// replays a previously settled chip.
    static func settled(
        from old: [ScanSession.Chip], to new: [ScanSession.Chip]
    ) -> ScanFeedbackEvent? {
        var previous: [UUID: ScanFeedbackKind] = [:]
        previous.reserveCapacity(old.count)
        for chip in old {
            if let kind = ScanFeedbackKind(chipStatus: chip.status) {
                previous[chip.id] = kind
            }
        }
        for chip in new {
            if let kind = ScanFeedbackKind(chipStatus: chip.status), previous[chip.id] != kind {
                return ScanFeedbackEvent(id: chip.id, kind: kind)
            }
        }
        return nil
    }
}

package extension View {
    func scanFeedback(for chips: [ScanSession.Chip]) -> some View {
        modifier(ScanChipFeedbackModifier(chips: chips))
    }
}

private struct ScanChipFeedbackModifier: ViewModifier {
    let chips: [ScanSession.Chip]
    @State private var latestEvent: ScanFeedbackEvent?

    func body(content: Content) -> some View {
        content
            .onChange(of: chips) { oldValue, newValue in
                if let settled = ScanFeedbackEvent.settled(from: oldValue, to: newValue) {
                    latestEvent = settled
                }
            }
            .scanFeedback(latestEvent)
    }
}

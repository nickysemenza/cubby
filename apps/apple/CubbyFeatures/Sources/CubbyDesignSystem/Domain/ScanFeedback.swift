import Foundation
import SwiftUI

#if os(iOS)
    import AudioToolbox
#endif

/// A scan chip's status (`ScanSession.ChipStatus` — shared by `ScanSession` and
/// `RecountSession`, which reuses the same type) reduced to the three feedback buckets
/// `BinView`/`CameraView` drive haptics and sound from.
public enum ScanFeedbackKind: Sendable, Hashable {
    case success, warning, error
}

/// One settled scan outcome keyed by chip ID and feedback kind, so haptic and sound triggers
/// correspond to the actual chip that settled rather than whichever chip happens to sit first.
public struct ScanFeedbackEvent: Sendable, Hashable {
    public let id: UUID
    public let kind: ScanFeedbackKind

    public init(id: UUID, kind: ScanFeedbackKind) {
        self.id = id
        self.kind = kind
    }
}

package extension View {
    /// Fires a distinct haptic — and, on iOS, a distinct short system sound for success vs.
    /// warning — whenever `event` changes to a new settled `(id, kind)` pair.
    func scanFeedback(_ event: ScanFeedbackEvent?) -> some View {
        self
            .sensoryFeedback(trigger: event) { _, newValue in
                switch newValue?.kind {
                case .success: .success
                case .warning: .warning
                case .error: .error
                case nil: nil
                }
            }
            #if os(iOS)
                .onChange(of: event) { _, newValue in
                    switch newValue?.kind {
                    // 1057 "Tink" and 1053 "SIMToolkitNegativeACK" are both real, short, and
                    // audibly distinct system sound effect IDs. `.error` plays no extra sound —
                    // a rejected scan is already narrated by the chip's error text and color, and
                    // three overlapping tones during a fast walk is noise, not signal.
                    case .success: AudioServicesPlaySystemSound(1057)
                    case .warning: AudioServicesPlaySystemSound(1053)
                    case .error, nil: break
                    }
                }
            #endif
    }
}

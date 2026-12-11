import CubbyDesignSystem
import CubbyKit

package extension ScanFeedbackKind {
    /// `.added`/`.confirmed` count the row as-is → success. `.queued` (found in another bin;
    /// needs a decision before the walk can finish) → warning. `.failed` (the scanner or
    /// manual-entry field rejected the value outright) → error. `.pending` (submitted, still
    /// awaiting the server) has no feedback yet — it isn't a resolved outcome.
    public init?(chipStatus: ScanSession.ChipStatus) {
        switch chipStatus {
        case .added, .confirmed: self = .success
        case .queued: self = .warning
        case .failed: self = .error
        case .pending: return nil
        }
    }
}

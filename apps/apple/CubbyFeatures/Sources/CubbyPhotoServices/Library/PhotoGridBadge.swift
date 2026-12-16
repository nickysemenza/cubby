import CubbyKit
import Foundation
import Observation

/// The quiet corner state a Photos grid tile draws, plus the ownership label helpers wider
/// surfaces use.
///
/// Every case is visually distinct so the grid never has to guess:
/// - `.none`: checked, no Cubby match. Draw nothing.
/// - `.unchecked`: not checked yet (or the check could not finish). A small neutral dot.
/// - `.imported(ownerCount:)`: strong match. Dim the tile and draw a checkmark; show the count
///   only when it is greater than one.
/// - `.suggested(hint:)`: possible match. A hairline proposal border and a `?` badge; never the
///   same mark as `.unchecked`. `hint` is a human-readable owner summary when one is known.
/// - `.uploading(progress:)`: this photo is being staged or uploaded right now.
/// - `.possibleOnTarget`: attach mode only; a visual candidate is linked to this record.
///
/// Selection order is rendered by the cell on top of this. Ownership is display-only: it never
/// changes the selected photo or the importer destination.
package enum PhotoGridBadge: Equatable, Sendable {
    case none
    case unchecked
    case imported(ownerCount: Int)
    case suggested(hint: String?)
    case uploading(progress: Double?)
    case possibleOnTarget

    package static func owners(for directOwnerShortcodes: [String]) -> [String] {
        Set(directOwnerShortcodes.filter { !$0.isEmpty }).sorted()
    }

    /// Human-readable entity name for an owner shortcode (never exposes raw codes).
    package static func ownerName(for shortcode: String) -> String {
        EntityCatalog.descriptor(forShortcode: shortcode)?.singular ?? "Record"
    }

    /// Compact count badge for the ~100pt grid tile instead of raw shortcode prefixes.
    package static func text(for directOwnerShortcodes: [String]) -> String? {
        let owners = owners(for: directOwnerShortcodes)
        guard !owners.isEmpty else { return nil }
        return "\(owners.count)"
    }

    /// Named owner summary for wider surfaces (import duplicate picker, inspector rows).
    package static func ownerSummary(for directOwnerShortcodes: [String]) -> String? {
        let owners = owners(for: directOwnerShortcodes)
        guard let primary = owners.first.map(ownerName) else { return nil }
        return owners.count == 1 ? primary : "\(primary) +\(owners.count - 1)"
    }

    package static func ownerCountLabel(for directOwnerShortcodes: [String]) -> String? {
        let owners = owners(for: directOwnerShortcodes)
        guard !owners.isEmpty else { return nil }
        if owners.count == 1 {
            return "Linked to \(ownerName(for: owners[0]))"
        }
        return "Linked to \(owners.count) records"
    }

    package static func accessibilityDescription(for directOwnerShortcodes: [String]) -> String? {
        let owners = owners(for: directOwnerShortcodes)
        guard !owners.isEmpty else { return nil }
        let names = owners.map(ownerName)
        if names.count == 1 {
            return "Linked to \(names[0])"
        }
        return "Linked to \(names.count) records (\(names.joined(separator: ", ")))"
    }

    package static func possibleAccessibilityDescription(for directOwnerShortcodes: [String]) -> String {
        let owners = owners(for: directOwnerShortcodes)
        guard !owners.isEmpty else { return "Possible Cubby match" }
        let names = owners.map(ownerName)
        if names.count == 1 {
            return "Possible Cubby match with \(names[0])"
        }
        return "Possible Cubby match with \(names.count) records (\(names.joined(separator: ", ")))"
    }

    package static func possibleText(for directOwnerShortcodes: [String]) -> String? {
        text(for: directOwnerShortcodes).map { "\($0)?" }
    }

    /// The corner state for one tile. Upload/staging wins (it is the user's live action), then
    /// a possible match on this record in attach mode, then the match result. A failed or in-flight check
    /// reads as `.unchecked`, never as `.none`: only a completed no-match draws nothing.
    package static func resolve(
        matchState: PhotoGridMatchState,
        strongOwnerShortcodes: [String],
        suggestionHint: String?,
        possibleOwnerShortcodes: [String] = [],
        targetShortcode: String? = nil,
        isUploading: Bool = false,
        uploadProgress: Double? = nil
    ) -> PhotoGridBadge {
        if isUploading { return .uploading(progress: uploadProgress) }
        let strongOwners = owners(for: strongOwnerShortcodes)
        if let targetShortcode {
            if strongOwners.contains(targetShortcode) || possibleOwnerShortcodes.contains(targetShortcode) {
                return .possibleOnTarget
            }
            if matchState == .strong { return .suggested(hint: suggestionHint) }
        }
        switch matchState {
        case .unchecked, .checking, .unavailable: return .unchecked
        case .unmatched: return .none
        case .strong: return .imported(ownerCount: strongOwners.count)
        case .possible: return .suggested(hint: suggestionHint)
        }
    }
}

/// The match result for one grid photo. Ownership is intentionally separate: a match can exist
/// without a direct owner, and a possible match's owner remains a review hint rather than proof.
package enum PhotoGridMatchState: String, Equatable, Sendable {
    case unchecked
    case checking
    case strong
    case possible
    case unmatched
    case unavailable
}

/// Everything a grid cell needs to render its badge and accessibility status, derived once
/// store-side per `localIdentifier` instead of read live from `PhotoMatchStore`'s dictionaries.
/// Observation tracks whole-property access on an `@Observable` class, not dictionary keys, so a
/// cell reading `photoMatches.candidates`/`directOwnersByImageID` directly re-renders on every
/// scan batch touching *any* asset, not just its own. `PhotoMatchStore` publishes this into a
/// per-id `PhotoGridCellStateBox` instead, so a cell observing only its own box's `state`
/// re-renders solely when its own status changes.
package struct PhotoGridCellState: Equatable, Sendable {
    package var matchState: PhotoGridMatchState
    package var ownerBadgeText: String?
    package var accessibilityStatus: String
    /// A partial server index must not be presented as a complete negative result in diagnostics.
    package var indexIsComplete: Bool
    /// The server failure is retained for inspector context even when cached positive candidates
    /// still give the grid a useful strong/possible state.
    package var serverError: String? = nil
    /// On-device classification status: drives the grid badge's category tint.
    package var analysis: PhotoAnalysisStatus = .pending
    /// Developer overlays: how long the on-device classifier took, and its top label —
    /// published per-id from the same store box as `analysis`, never a new whole-store read.
    package var classifyMs: Double?
    package var topLabel: String?
    /// Direct owners of visual candidates, used to describe where a possible match was found.
    package var strongOwnerShortcodes: [String] = []
    package var possibleOwnerShortcodes: [String] = []
    /// Human-readable owner summary for a possible match ("Meal", "Task +1"), or `nil`.
    package var suggestionHint: String?

    package init(
        matchState: PhotoGridMatchState,
        ownerBadgeText: String? = nil,
        accessibilityStatus: String,
        indexIsComplete: Bool,
        serverError: String? = nil,
        analysis: PhotoAnalysisStatus = .pending,
        classifyMs: Double? = nil,
        topLabel: String? = nil,
        strongOwnerShortcodes: [String] = [],
        possibleOwnerShortcodes: [String] = [],
        suggestionHint: String? = nil
    ) {
        self.strongOwnerShortcodes = strongOwnerShortcodes
        self.possibleOwnerShortcodes = possibleOwnerShortcodes
        self.suggestionHint = suggestionHint
        self.matchState = matchState
        self.ownerBadgeText = ownerBadgeText
        self.accessibilityStatus = accessibilityStatus
        self.indexIsComplete = indexIsComplete
        self.serverError = serverError
        self.analysis = analysis
        self.classifyMs = classifyMs
        self.topLabel = topLabel
    }

    // Compatibility projections for the grid while its root view adopts `matchState`.
    package var badgeText: String? { ownerBadgeText }
    package var represented: Bool { matchState == .strong }
    package var possibleMatch: Bool { matchState == .possible }
    package var known: Bool { [.strong, .possible, .unmatched].contains(matchState) }

    /// The tile's corner state outside attach mode and with no upload in flight.
    package var badge: PhotoGridBadge { badge() }

    /// The tile's corner state in context: `targetShortcode` is the attach-mode record, and
    /// `isUploading`/`uploadProgress` come from the picker's staging state.
    package func badge(
        targetShortcode: String? = nil, isUploading: Bool = false, uploadProgress: Double? = nil
    ) -> PhotoGridBadge {
        PhotoGridBadge.resolve(
            matchState: matchState, strongOwnerShortcodes: strongOwnerShortcodes,
            suggestionHint: suggestionHint, possibleOwnerShortcodes: possibleOwnerShortcodes,
            targetShortcode: targetShortcode,
            isUploading: isUploading, uploadProgress: uploadProgress)
    }

    /// Pending registration distinguishes "still checking" from a completed empty result. A
    /// server failure preserves cached positive evidence but makes a stale negative unavailable.
    package static func derive(
        storedCandidates: [DedupCandidate],
        strongDirectOwnerShortcodes: [String],
        possibleDirectOwnerShortcodes: [String] = [],
        hasKnownResult: Bool,
        isPending: Bool,
        indexIsComplete: Bool,
        serverError: String?,
        analysis: PhotoAnalysisStatus = .pending,
        classifyMs: Double? = nil,
        topLabel: String? = nil,
        possibleOwnerHint: String? = nil
    ) -> PhotoGridCellState {
        let matchState: PhotoGridMatchState
        if storedCandidates.contains(where: { $0.confidence == .strong }) {
            matchState = .strong
        } else if !storedCandidates.isEmpty {
            matchState = .possible
        } else if serverError != nil {
            matchState = .unavailable
        } else if hasKnownResult {
            matchState = .unmatched
        } else if isPending {
            matchState = .checking
        } else {
            matchState = .unchecked
        }
        let ownerBadgeText: String?
        switch matchState {
        case .strong:
            ownerBadgeText = PhotoGridBadge.text(for: strongDirectOwnerShortcodes)
        case .possible:
            ownerBadgeText = PhotoGridBadge.possibleText(for: possibleDirectOwnerShortcodes)
        case .unchecked, .checking, .unmatched, .unavailable:
            ownerBadgeText = nil
        }
        let status: String
        switch matchState {
        case .unchecked: status = "Not checked"
        case .checking: status = "Checking Cubby match"
        case .strong:
            status = PhotoGridBadge.accessibilityDescription(for: strongDirectOwnerShortcodes) ?? "In Cubby"
        case .possible:
            let base = PhotoGridBadge.possibleAccessibilityDescription(for: possibleDirectOwnerShortcodes)
            status = serverError.map { "\(base). Match refresh failed: \($0)" } ?? base
        case .unmatched:
            status = indexIsComplete ? "No match found" : "No match found; Cubby index is incomplete"
        case .unavailable:
            status =
                serverError.map { "Match unavailable. \($0)" }
                ?? "Match unavailable"
        }
        return PhotoGridCellState(
            matchState: matchState, ownerBadgeText: ownerBadgeText, accessibilityStatus: status,
            indexIsComplete: indexIsComplete, serverError: serverError, analysis: analysis,
            classifyMs: classifyMs, topLabel: topLabel,
            strongOwnerShortcodes: matchState == .strong
                ? PhotoGridBadge.owners(for: strongDirectOwnerShortcodes) : [],
            possibleOwnerShortcodes: PhotoGridBadge.owners(for: possibleDirectOwnerShortcodes),
            suggestionHint: matchState == .possible
                ? (possibleOwnerHint ?? PhotoGridBadge.ownerSummary(for: possibleDirectOwnerShortcodes))
                : nil)
    }
}

/// A per-id reference so a grid cell can observe one asset's state in isolation. Kept out of
/// `PhotoMatchStore`'s own `@Observable` storage (which is `@ObservationIgnored` there) so
/// mutating one box never invalidates a view that merely looked up a *different* id.
@Observable
package final class PhotoGridCellStateBox {
    package var state: PhotoGridCellState
    package init(state: PhotoGridCellState) { self.state = state }
}

import CubbyDesignSystem
import CubbyKit
import Foundation
import Observation
import SwiftUI

/// The small ownership label shown in the Photos grid.
///
/// Selection order is rendered by the cell before this label. Ownership is
/// deliberately a display-only concern: it never changes the selected photo
/// or the importer destination.
package enum PhotoGridBadge {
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

    package init(
        matchState: PhotoGridMatchState,
        ownerBadgeText: String? = nil,
        accessibilityStatus: String,
        indexIsComplete: Bool,
        serverError: String? = nil,
        analysis: PhotoAnalysisStatus = .pending,
        classifyMs: Double? = nil,
        topLabel: String? = nil
    ) {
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
        topLabel: String? = nil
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
            classifyMs: classifyMs, topLabel: topLabel)
    }
}

/// The grid badge's category tint: the first `PhotoImportCatalog.categories` entry a photo's hits contain,
/// colored by its *index* into the category ramp — never by category key, so no category name is a
/// Swift literal here.
package enum PhotoCategoryTint {
    package static func color(for categories: [String]) -> Color? {
        guard
            let index = PhotoImportCatalog.categories.firstIndex(where: { categories.contains($0.key) })
        else { return nil }
        return FieldGuideTokens.categoryRamp[index % FieldGuideTokens.categoryRamp.count]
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

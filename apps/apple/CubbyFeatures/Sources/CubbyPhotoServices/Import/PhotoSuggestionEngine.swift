import CubbyKit
import Foundation

/// One destination the batch could go to, ranked across every type by the same evidence.
package struct RankedPhotoSuggestion: Sendable, Identifiable {
    package let candidate: PhotoImportManifest.Candidate
    /// The batch score: the strongest photo's own score plus how many photos support it.
    package let score: PhotoEvidenceScorer.Score
    /// Each analyzed photo's own score for this destination.
    package let photoScores: [String: PhotoEvidenceScorer.Score]

    package var id: String { candidate.routing.id }
    package var source: EntityKey { candidate.option.route.source }
    package var option: PhotoDestinationOption { candidate.option }
    package var row: EntityRow { candidate.row }

    /// Why this ranks where it does ("Barcode match", "Label text · 3 photos").
    package var reasonLabel: String? {
        guard let reason = score.reason else { return nil }
        return score.supportingPhotos > 1
            ? "\(reason.label) · \(score.supportingPhotos) photos" : reason.label
    }
}

/// Pure scoring for photo-import suggestions. The manifest gathers candidates and per-photo
/// signals; this ranks them per photo (noisy-OR across evidence families), aggregates per batch,
/// and turns each photo's ranking into a deterministic winner plus an ambiguous allowlist.
package enum PhotoSuggestionEngine {
    package static let initialCount = 5

    static func isSuggestion(_ score: PhotoEvidenceScorer.Score) -> Bool {
        score.isIdentityTier || score.combined > 0.05
    }

    /// Everything known about one photo besides its candidates.
    package struct PhotoEvidence: Sendable {
        package var analysis: PhotoLocalAnalysis
        package var strongOwners: Set<String> = []
        package var possibleOwners: Set<String> = []
        /// candidate id → the server hit one of this photo's own queries found.
        package var serverHits: [String: PhotoEvidenceScorer.ServerTextHit] = [:]
        /// candidate id → continuous visual similarity.
        package var visual: [String: Double] = [:]
        package var visualWinner: String?
        /// candidate id → burst proximity to a photo already assigned there.
        package var batch: [String: Double] = [:]

        package init(analysis: PhotoLocalAnalysis) {
            self.analysis = analysis
        }
    }

    /// Candidates the allowlist may name: identity-tier, or at least this combined score.
    static let allowlistFloor = 0.3

    /// photo id → candidate id → score.
    package static func scores(
        photos: [String: PhotoEvidence], candidates: [PhotoImportManifest.Candidate],
        context: PhotoEvidenceScorer.Context, bias: (PhotoImportManifest.Candidate) -> Double = { _ in 0 }
    ) -> [String: [String: PhotoEvidenceScorer.Score]] {
        let biases = Dictionary(
            candidates.map { ($0.routing.id, bias($0)) }, uniquingKeysWith: max)
        return photos.mapValues { photo in
            Dictionary(
                candidates.map { candidate in
                    let id = candidate.routing.id
                    let source = candidate.option.route.source
                    let signals = PhotoEvidenceScorer.Signals(
                        strongHashOwner: photo.strongOwners.contains(candidate.row.id),
                        possibleHashOwner: photo.possibleOwners.contains(candidate.row.id),
                        visualSimilarity: photo.visual[id] ?? 0,
                        strongVisualMatch: photo.visualWinner == id,
                        server: photo.serverHits[id],
                        batch: photo.batch[id] ?? 0,
                        related: min(1, max(candidate.related, (biases[id] ?? 0) * 2)))
                    return (
                        id,
                        PhotoEvidenceScorer.score(
                            analysis: photo.analysis, row: candidate.row, entity: source,
                            policy: PhotoImportCatalog.routingPolicies[source], signals: signals,
                            context: context)
                    )
                }, uniquingKeysWith: { first, _ in first })
        }
    }

    /// Every candidate with any evidence, best first across types.
    package static func rank(
        _ scores: [String: [String: PhotoEvidenceScorer.Score]], candidates: [PhotoImportManifest.Candidate]
    ) -> [RankedPhotoSuggestion] {
        candidates.compactMap { candidate -> RankedPhotoSuggestion? in
            let id = candidate.routing.id
            let photoScores = scores.compactMapValues { $0[id] }
            let aggregate = PhotoEvidenceScorer.aggregate(Array(photoScores.values))
            guard isSuggestion(aggregate) else { return nil }
            return RankedPhotoSuggestion(candidate: candidate, score: aggregate, photoScores: photoScores)
        }
        .sorted { precedes($0.score, $0.candidate, $1.score, $1.candidate) }
    }

    /// One photo's candidates best first.
    package static func ordered(
        _ scores: [String: PhotoEvidenceScorer.Score], candidates: [String: PhotoImportManifest.Candidate]
    ) -> [(candidate: PhotoImportManifest.Candidate, score: PhotoEvidenceScorer.Score)] {
        scores.compactMap { id, score in candidates[id].map { ($0, score) } }
            .sorted { precedes($0.1, $0.0, $1.1, $1.0) }
    }

    /// The photo's deterministic winner (when one clearly wins) and its top-5 allowlist.
    package static func routing(
        photoID: String, summary: String, scores: [String: PhotoEvidenceScorer.Score],
        candidates: [String: PhotoImportManifest.Candidate]
    ) -> PhotoRoutingEvidence {
        let ranked = ordered(scores, candidates: candidates)
        let allowed = ranked.filter { $0.score.isIdentityTier || $0.score.combined >= allowlistFloor }
        return PhotoRoutingEvidence(
            photoID: photoID, summary: summary,
            deterministicCandidateID: winner(ranked)?.routing.id,
            allowedCandidateIDs: allowed.prefix(PhotoRoutingEvidence.maximumAllowedCandidates).map(
                \.candidate.routing.id),
            recordConfidence: ranked.first?.score.combined)
    }

    /// The top candidate when it wins outright: the only identity-tier candidate, or above its
    /// policy's minimum score by at least its minimum margin over the runner-up.
    static func winner(
        _ ranked: [(candidate: PhotoImportManifest.Candidate, score: PhotoEvidenceScorer.Score)]
    ) -> PhotoImportManifest.Candidate? {
        guard let first = ranked.first else { return nil }
        let second = ranked.dropFirst().first?.score
        if first.score.isIdentityTier { return second?.isIdentityTier == true ? nil : first.candidate }
        guard let policy = PhotoImportCatalog.routingPolicies[first.candidate.option.route.source],
            first.score.combined >= policy.minimumScore,
            first.score.combined - (second?.combined ?? 0) >= policy.minimumMargin
        else { return nil }
        return first.candidate
    }

    static func precedes(
        _ lhsScore: PhotoEvidenceScorer.Score, _ lhs: PhotoImportManifest.Candidate,
        _ rhsScore: PhotoEvidenceScorer.Score, _ rhs: PhotoImportManifest.Candidate
    ) -> Bool {
        PhotoSuggestionRankKey.precedes(rankKey(lhsScore, lhs), rankKey(rhsScore, rhs))
    }

    static func rankKey(
        _ score: PhotoEvidenceScorer.Score, _ candidate: PhotoImportManifest.Candidate
    ) -> PhotoSuggestionRankKey {
        PhotoSuggestionRankKey(
            score: score, recentAttachmentAt: nil, serverTier: candidate.serverText?.tier,
            updatedAt: updatedAt(candidate.row), shortcode: candidate.row.id)
    }

    package static func updatedAt(_ row: EntityRow) -> Date? {
        guard let raw = row.raw["updatedAt"]?.stringValue else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: raw) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: raw)
    }

    /// Burst proximity: a capture within two hours of a photo already assigned to the same
    /// destination, decaying linearly.
    package static func burstProximity(_ lhs: Date?, _ rhs: Date?) -> Double {
        guard let lhs, let rhs else { return 0 }
        let hours = abs(lhs.timeIntervalSince(rhs)) / 3_600
        return max(0, 1 - hours / 2) * 0.6
    }

    /// The days around a capture date worth listing for `entity` when gathering date-window
    /// candidates: `(before, after)` in days.
    package static func captureWindow(for entity: EntityKey) -> (before: Int, after: Int) {
        switch entity {
        case .meal: (0, 0)
        case .gardenEntry, .expense: (3, 3)
        case .purchase: (7, 0)
        default: (1, 1)
        }
    }
}

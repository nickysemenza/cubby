import CubbyKit
import Foundation

/// Records what `PhotoSuggestionEngine` already ranked, for the image's detail to show later.
/// It copies scores and positions and never scores or orders anything itself.
struct PhotoSuggestionSnapshotCapture {
    typealias Ranking = [(candidate: PhotoImportManifest.Candidate, score: PhotoEvidenceScorer.Score)]

    /// Candidates kept per photo. Also keep the visible batch rows and the chosen record.
    static let maximumRanked = 20
    /// The contract's title bound, counted the way the server counts it.
    static let maximumTitleLength = 300

    private let photoCount: Int
    private let capturedAt: Date
    private let batchPositions: [String: (rank: Int, score: PhotoEvidenceScorer.Score)]

    /// - Parameter batch: the shared ranking shown for every pending photo, best first.
    init(batch: [RankedPhotoSuggestion], photoCount: Int, capturedAt: Date) {
        self.photoCount = max(1, photoCount)
        self.capturedAt = capturedAt
        batchPositions =
            photoCount > 1
            ? Dictionary(
                batch.enumerated().map { ($1.id, ($0 + 1, $1.score)) },
                uniquingKeysWith: { first, _ in first })
            : [:]
    }

    /// - Parameters:
    ///   - ranking: the photo's own ranking, best first; `nil` when no pass has published yet.
    ///   - assigned: the record the photo was assigned through.
    func snapshot(ranking: Ranking?, assigned: EntityRef?) -> ImageSuggestionSnapshot {
        let candidates = (ranking ?? []).enumerated().compactMap {
            index, entry -> ImageSuggestionCandidate? in
            let (candidate, score) = entry
            let source = candidate.option.route.source
            let isAssigned = assigned?.entity == source && assigned?.id == candidate.row.id
            let shownInBatch =
                batchPositions[candidate.routing.id].map {
                    $0.rank <= PhotoSuggestionEngine.initialCount
                } ?? false
            guard
                isAssigned || shownInBatch
                    || (index < Self.maximumRanked && PhotoSuggestionEngine.isSuggestion(score))
            else { return nil }
            return ImageSuggestionCandidate(
                rank: index + 1, entity: source.rawValue, id: candidate.row.id,
                title: String(
                    decoding: candidate.row.title.utf16.prefix(Self.maximumTitleLength), as: UTF16.self),
                combined: Self.unit(score.combined), reason: score.reason?.rawValue,
                identityTier: score.isIdentityTier, components: Self.components(score),
                dayDistance: score.dayDistance, assigned: isAssigned,
                batch: batchPositions[candidate.routing.id].map { rank, score in
                    ImageSuggestionCandidateBatch(
                        rank: rank, combined: Self.unit(score.combined), reason: score.reason?.rawValue,
                        identityTier: score.isIdentityTier, components: Self.components(score),
                        supportingPhotos: score.supportingPhotos)
                })
        }
        let state: ImageSuggestionSnapshotState =
            switch ranking {
            case .none: .notRanked
            case .some(let ranking): ranking.isEmpty ? .noCandidates : .ranked
            }
        return ImageSuggestionSnapshot(
            capturedAt: capturedAt, state: state, scope: photoCount > 1 ? .batch : .single,
            photoCount: photoCount, candidateCount: ranking?.count ?? 0, candidates: candidates)
    }

    private static func components(_ score: PhotoEvidenceScorer.Score) -> ImageSuggestionComponents {
        ImageSuggestionComponents(
            identity: finite(score.identity), text: finite(score.text), date: finite(score.date),
            batch: finite(score.batch), classifier: finite(score.classifier))
    }

    /// A non-finite number cannot be encoded, and a debugging record must never fail the import.
    private static func finite(_ value: Double) -> Double { value.isFinite ? value : 0 }
    private static func unit(_ value: Double) -> Double { min(1, max(0, finite(value))) }
}

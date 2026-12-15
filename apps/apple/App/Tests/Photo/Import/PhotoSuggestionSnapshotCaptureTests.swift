import CubbyKit
import Foundation
import Testing

@testable import CubbyPhotoServices

@MainActor
@Suite("Photo suggestion snapshot")
struct PhotoSuggestionSnapshotCaptureTests {
    private typealias Score = PhotoEvidenceScorer.Score

    private func candidate(_ index: Int) throws -> PhotoImportManifest.Candidate {
        let route = try #require(PhotoImportCatalog.ingressRoutes.first { $0.id == "product-self" })
        let option = PhotoDestinationOption(route: route, descriptor: EntityCatalog[route.target])
        let id = String(format: "PRD-%04d", index)
        let row = EntityRow(
            id: id, title: "Sample \(index)", subtitle: nil, imageURL: nil, raw: ["id": .string(id)])
        return PhotoImportManifest.Candidate(
            option: option, row: row,
            routing: PhotoRoutingCandidate(
                id: "\(option.id):\(id)", routeID: option.id, description: row.title,
                sourceEntity: option.route.source, sourceID: id))
    }

    private func score(_ text: Double) -> Score {
        Score(text: text, classifier: 0, date: 0, identity: 0, reason: .labelText)
    }

    /// Past the cut, only the record the member chose is kept, at its true rank.
    @Test func keepsTwentyPlusTheAssignedRecordWithBothRankings() throws {
        let ranking = try (1...30).map { (candidate: try candidate($0), score: score(1 - Double($0) / 40)) }
        let shared = [ranking[2], ranking[0]].map {
            RankedPhotoSuggestion(candidate: $0.candidate, score: $0.score, photoScores: [:])
        }
        let snapshot = PhotoSuggestionSnapshotCapture(batch: shared, photoCount: 3, capturedAt: .now)
            .snapshot(ranking: ranking, assigned: EntityRef(entity: .product, id: "PRD-0027"))

        #expect(snapshot.state == .ranked)
        #expect(snapshot.scope == .batch)
        #expect(snapshot.candidateCount == 30)
        #expect(snapshot.candidates.map(\.rank) == Array(1...20) + [27])
        #expect(snapshot.candidates.filter(\.assigned).map(\.id) == ["PRD-0027"])
        #expect(snapshot.candidates[0].combined == ranking[0].score.combined)
        #expect(snapshot.candidates.prefix(3).map { $0.batch?.rank } == [2, nil, 1])
    }

    @Test func keepsVisibleBatchMatchesOutsideThePhotoCut() throws {
        let ranking = try (1...30).map { (candidate: try candidate($0), score: score($0 > 20 ? 0 : 0.8)) }
        let shared = RankedPhotoSuggestion(
            candidate: ranking[29].candidate, score: score(1), photoScores: [:])
        let snapshot = PhotoSuggestionSnapshotCapture(batch: [shared], photoCount: 2, capturedAt: .now)
            .snapshot(ranking: ranking, assigned: nil)
        #expect(snapshot.candidates.last?.rank == 30)
        #expect(snapshot.candidates.last?.batch?.rank == 1)
    }

    @Test func separatesNotRankedFromNoCandidates() {
        let capture = PhotoSuggestionSnapshotCapture(batch: [], photoCount: 1, capturedAt: .now)
        #expect(capture.snapshot(ranking: nil, assigned: nil).state == .notRanked)
        #expect(capture.snapshot(ranking: [], assigned: nil).state == .noCandidates)
        #expect(capture.snapshot(ranking: [], assigned: nil).scope == .single)
    }
}

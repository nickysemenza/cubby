import CoreGraphics
import CubbyKit
import Foundation
import Testing

@testable import Cubby
@testable import CubbyAppCore
@testable import CubbyPhotoServices

@MainActor
@Suite("Photo suggestion engine")
struct PhotoSuggestionEngineTests {
    private static let utc: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar
    }()

    private static let context = PhotoEvidenceScorer.Context(
        calendar: utc, now: Date(timeIntervalSince1970: 1_789_603_200))  // 2026-09-17

    private func analysis(_ id: String, capturedAt: Date?, text: [String] = []) -> PhotoLocalAnalysis {
        PhotoLocalAnalysis(
            id: id, analyzedAt: .now, sha256: "sha-\(id)", capturedAt: capturedAt,
            contentType: "image/jpeg", width: 4, height: 3, classifications: [],
            recognizedText: text.map { PhotoRecognizedText(text: $0, confidence: 0.95) },
            featurePrint: PhotoFeaturePrint(revision: "test", data: Data()),
            provenance: PhotoAnalysisProvenance(source: .files, filename: "\(id).jpg"))
    }

    private func option(_ routeID: String) throws -> PhotoDestinationOption {
        let route = try #require(PhotoImportCatalog.ingressRoutes.first { $0.id == routeID })
        return PhotoDestinationOption(route: route, descriptor: EntityCatalog[route.target])
    }

    private func candidate(_ routeID: String, _ row: EntityRow) throws -> PhotoImportManifest.Candidate {
        let option = try option(routeID)
        return PhotoImportManifest.Candidate(
            option: option, row: row,
            routing: PhotoRoutingCandidate(
                id: "\(option.id):\(row.id)", routeID: option.id, description: row.title,
                sourceEntity: option.route.source, sourceID: row.id))
    }

    private func row(_ id: String, _ title: String, _ raw: [String: JSONValue] = [:]) -> EntityRow {
        var fields = raw
        fields["id"] = .string(id)
        fields["name"] = .string(title)
        return EntityRow(id: id, title: title, subtitle: nil, imageURL: nil, raw: .object(fields))
    }

    /// A photo with no recognized text still gets ranked candidates from the lanes that never
    /// depend on OCR: its image-hash owner wins outright, and a dated record near the capture day
    /// still ranks with time evidence.
    @Test func aPhotoWithoutTextStillRanksHashOwnersAndDatedRecords() throws {
        let captured = Date(timeIntervalSince1970: 1_789_063_200)  // 2026-09-10T18:00Z
        let owner = try candidate("product-self", row("PRD-0001", "Sample Jar"))
        let dated = try candidate(
            "expense-purchase", row("EXPENSE-1", "Sample Market", ["date": "2026-09-10"]))
        var photo = PhotoSuggestionEngine.PhotoEvidence(analysis: analysis("p1", capturedAt: captured))
        photo.strongOwners = ["PRD-0001"]
        #expect(PhotoRecordSearch.queries(for: photo.analysis).isEmpty)

        let scores = PhotoSuggestionEngine.scores(
            photos: ["p1": photo], candidates: [dated, owner], context: Self.context)
        let ranked = PhotoSuggestionEngine.rank(scores, candidates: [dated, owner])

        #expect(ranked.map(\.id) == [owner.routing.id, dated.routing.id])
        #expect(ranked[0].score.isIdentityTier)
        #expect(ranked[0].reasonLabel == "Already attached")
        #expect(ranked[1].score.date > 0)
        let byID = [owner.routing.id: owner, dated.routing.id: dated]
        let routing = PhotoSuggestionEngine.routing(
            photoID: "p1", summary: "", scores: try #require(scores["p1"]), candidates: byID)
        #expect(routing.deterministicCandidateID == owner.routing.id)
        #expect(!routing.isAmbiguous)
    }

    /// Indistinguishable text matches never produce a winner; the photo goes to the reranker
    /// with at most five allowed candidates.
    @Test func tiedTextMatchesStayAmbiguousWithACappedAllowlist() throws {
        let candidates = try (1...7).map { index in
            try candidate("product-self", row(String(format: "PRD-%04d", index), "Sample Oat Bar"))
        }
        let photo = PhotoSuggestionEngine.PhotoEvidence(
            analysis: analysis("p1", capturedAt: nil, text: ["Sample Oat Bar"]))
        let scores = PhotoSuggestionEngine.scores(
            photos: ["p1": photo], candidates: candidates,
            context: PhotoEvidenceScorer.Context(
                calendar: Self.utc, now: Self.context.now,
                corpus: PhotoTextCorpus(
                    rows: candidates.map { ($0.row, PhotoImportCatalog.routingPolicies[.product]) })))

        let routing = PhotoSuggestionEngine.routing(
            photoID: "p1", summary: "", scores: try #require(scores["p1"]),
            candidates: Dictionary(uniqueKeysWithValues: candidates.map { ($0.routing.id, $0) }))

        #expect(routing.deterministicCandidateID == nil)
        #expect(routing.isAmbiguous)
        #expect(routing.allowedCandidateIDs.count == PhotoRoutingEvidence.maximumAllowedCandidates)
        // Ties fall back to shortcode order, never dictionary order.
        #expect(routing.allowedCandidateIDs.first == "product-self:PRD-0001")
    }

    @Test func ingressRequirementsAreReportedBeforeCommit() throws {
        let dated = try selection("dated.jpg", capturedAt: Date(timeIntervalSince1970: 1_789_063_200))
        let undated = try selection("undated.jpg", capturedAt: nil)
        let manifest = makeManifest(items: [dated, undated])

        let ingredient = try #require(manifest.sourceTypeOptions.first { $0.source == .ingredient })
        #expect(manifest.ingressRequirements(for: ingredient).contains(.relatedOnly))
        let product = try #require(manifest.sourceTypeOptions.first { $0.source == .product })
        #expect(manifest.ingressRequirements(for: product).isEmpty)

        let cover = try option("cookbook-cover")
        let covered = EntityRow(
            id: "CBK-0001", title: "Sample Cookbook", subtitle: nil,
            imageURL: URL(string: "https://images.example.invalid/cover.jpg"), raw: ["id": "CBK-0001"])
        let coverRequirements = manifest.ingressRequirements(for: cover, row: covered)
        #expect(coverRequirements.contains(.singleImageOnly(selected: 2)))
        #expect(coverRequirements.contains(.confirmReplacement))
        #expect(
            manifest.ingressRequirements(for: cover, row: covered, photoIDs: [dated.id]) == [
                .confirmReplacement
            ])

        let gardenEntry = try option("planting-new-garden-entry")
        #expect(
            manifest.ingressRequirements(for: gardenEntry, row: nil)
                .contains(.captureDate(photoIDs: [undated.id])))
    }

    /// A group the server confirmed is locked: later batch edits skip it and only the remaining
    /// photos are still pending.
    @Test func committedPhotosAreLockedFromLaterBatchEdits() throws {
        let first = try selection("first.jpg", capturedAt: nil)
        let second = try selection("second.jpg", capturedAt: nil)
        let manifest = makeManifest(items: [first, second])
        let product = try option("product-self")
        manifest.moveSelected(to: product, row: row("PRD-0001", "First choice"))

        manifest.markCommitted(PhotoImportCommitResult(committedClientIDs: [first.id]))
        #expect(manifest.isLocked(first.id))
        #expect(manifest.pendingPhotoIDs == [second.id])
        #expect(manifest.committedDestinations.map(\.title) == ["First choice"])

        manifest.selectedIDs = [first.id, second.id]
        manifest.moveSelected(to: product, row: row("PRD-0002", "Second choice"))
        let titles = Dictionary(
            manifest.groups.flatMap { group in group.photoIDs.map { ($0, group.title) } },
            uniquingKeysWith: { first, _ in first })
        #expect(titles[first.id] == "First choice")
        #expect(titles[second.id] == "Second choice")
        #expect(manifest.canCommit)
    }

    /// An undated photo staged alongside dated ones never inherits their day for a capture-date
    /// binding: the prefill came from the dated photo, so the undated draft stays "date needed".
    /// A date the member entered with only undated photos in scope is kept.
    @Test func undatedPhotosNeverBorrowADatedGroupsCaptureDay() throws {
        let capturedAt = Date(timeIntervalSince1970: 1_789_063_200)  // 2026-09-10T18:00Z
        let dated = try selection("dated.jpg", capturedAt: capturedAt)
        let undated = try selection("undated.jpg", capturedAt: nil)
        let manifest = makeManifest(items: [dated, undated])
        let gardenEntry = try option("planting-new-garden-entry")
        let dateField = try #require(gardenEntry.route.bindings.first { $0.source == .captureDate }?.field)
        let planting = row("PLT-0001", "Sample Planting")

        manifest.selectedIDs = [dated.id, undated.id]
        manifest.stageCreate(
            option: gardenEntry, source: planting,
            body: PhotoCreateForm.createPrefill(
                option: gardenEntry, source: planting, captureDate: manifest.scopedCaptureDate))

        #expect(
            manifest.createDraftBody(for: dated.id)?[dateField] == .string(PlainDate(capturedAt).rawValue))
        #expect(manifest.createDraftBody(for: undated.id)?[dateField] == nil)
        #expect(manifest.groups.count == 2)

        manifest.selectedIDs = [undated.id]
        manifest.stageCreate(option: gardenEntry, source: planting, body: [dateField: "2026-08-01"])
        #expect(manifest.createDraftBody(for: undated.id)?[dateField] == "2026-08-01")
    }

    private func selection(_ filename: String, capturedAt: Date?) throws -> PhotoSelectionItem {
        let image = try #require(
            CGContext(
                data: nil, width: 2, height: 2, bitsPerComponent: 8,
                bytesPerRow: 8, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?.makeImage())
        let file = try PhotoFile(
            url: URL(fileURLWithPath: "/unused-\(filename)"), filename: filename,
            contentType: "image/jpeg", size: 1, width: 2, height: 2, capturedAt: capturedAt)
        return PhotoSelectionItem(file: file, preview: image)
    }
}

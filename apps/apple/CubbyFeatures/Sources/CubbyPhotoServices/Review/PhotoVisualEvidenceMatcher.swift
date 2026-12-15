import CubbyAppServices
import CubbyKit
import Foundation
import Vision

struct PhotoVisualEvidenceCandidate: Sendable {
    let id: String
    let source: EntityKey
    let sourceID: String
    /// The source row when the caller already hydrated it, so the matcher never fetches it again.
    var row: EntityRow? = nil
}

struct PhotoVisualEvidenceMatch: Sendable, Equatable {
    let candidateID: String
    let distance: Double
}

/// Every photo's continuous similarity to every compared candidate, plus the clear winners that
/// count as strong (identity-tier) visual evidence.
struct PhotoVisualEvidenceResult: Sendable {
    var winners: [String: PhotoVisualEvidenceMatch] = [:]
    /// photo id → candidate id → similarity in `0...1`.
    var similarities: [String: [String: Double]] = [:]
}

/// Evidence feature prints per source row, kept for the process lifetime so re-ranking a chooser
/// or re-running analysis never downloads and re-prints the same gallery images.
actor PhotoVisualEvidenceCache {
    static let shared = PhotoVisualEvidenceCache()
    private var prints: [String: [FeaturePrintObservation]] = [:]

    func prints(for key: String) -> [FeaturePrintObservation]? { prints[key] }
    func store(_ value: [FeaturePrintObservation], for key: String) { prints[key] = value }
}

/// Compares a selected photo with imagery reached only through manifest-declared evidence paths.
/// Display fallbacks are never read here, so a Product image borrowed for Planting presentation
/// cannot become Planting identity evidence.
struct PhotoVisualEvidenceMatcher: Sendable {
    // Visual history is a refinement, not permission to fan out across the library. The dozen
    // best-scored records with two recent direct images apiece keeps this bounded on cellular and
    // lets manual assignment remain immediately usable while comparison continues.
    static let maximumCandidates = 12
    static let maximumConcurrentCandidates = 4
    static let maximumEvidenceImagesPerCandidate = 2

    private let loader: CoverImageLoader
    private let cache: PhotoVisualEvidenceCache

    init(loader: CoverImageLoader = CoverImageLoader(), cache: PhotoVisualEvidenceCache = .shared) {
        self.loader = loader
        self.cache = cache
    }

    /// Compatibility: the clear winners only.
    func matches(
        analyses: [String: PhotoLocalAnalysis],
        candidates: [PhotoVisualEvidenceCandidate],
        client: CubbyClient
    ) async -> [String: PhotoVisualEvidenceMatch] {
        await evaluate(analyses: analyses, candidates: candidates, client: client).winners
    }

    /// Compares the first `maximumCandidates` of `candidates`, which the caller orders best-first
    /// by its own evidence score — never arbitrary insertion order.
    func evaluate(
        analyses: [String: PhotoLocalAnalysis],
        candidates: [PhotoVisualEvidenceCandidate],
        client: CubbyClient
    ) async -> PhotoVisualEvidenceResult {
        var seen = Set<String>()
        let candidates = Array(
            candidates.filter { seen.insert($0.id).inserted }.prefix(Self.maximumCandidates))
        let queryPrints = analyses.compactMapValues { analysis -> FeaturePrintObservation? in
            guard analysis.featurePrint.revision == "vision-feature-print-2" else { return nil }
            return try? JSONDecoder().decode(FeaturePrintObservation.self, from: analysis.featurePrint.data)
        }
        guard !queryPrints.isEmpty, !candidates.isEmpty else { return PhotoVisualEvidenceResult() }

        let distances = await withTaskGroup(
            of: (String, [String: Double]).self,
            returning: [String: [String: Double]].self
        ) { group in
            var iterator = candidates.makeIterator()
            var result: [String: [String: Double]] = [:]

            func enqueue(_ candidate: PhotoVisualEvidenceCandidate) {
                group.addTask { [loader, cache] in
                    let prints = await Self.evidencePrints(
                        for: candidate, client: client, loader: loader, cache: cache)
                    var values: [String: Double] = [:]
                    for evidence in prints {
                        for (photoID, query) in queryPrints {
                            guard let distance = try? query.distance(to: evidence) else { continue }
                            values[photoID] = min(values[photoID] ?? .infinity, Double(distance))
                        }
                    }
                    return (candidate.id, values)
                }
            }

            for _ in 0..<min(Self.maximumConcurrentCandidates, candidates.count) {
                if let candidate = iterator.next() { enqueue(candidate) }
            }
            for await (candidateID, values) in group {
                result[candidateID] = values
                if let candidate = iterator.next() { enqueue(candidate) }
            }
            return result
        }

        var result = PhotoVisualEvidenceResult()
        for photoID in analyses.keys {
            let ranked = distances.compactMap { candidateID, values in
                values[photoID].map { (candidateID, $0) }
            }
            result.similarities[photoID] = Dictionary(
                ranked.map { ($0.0, Self.similarity(distance: $0.1)) }, uniquingKeysWith: max)
            if let winner = Self.clearWinner(ranked) {
                result.winners[photoID] = PhotoVisualEvidenceMatch(candidateID: winner.0, distance: winner.1)
            }
        }
        return result
    }

    /// Feature-print distance → similarity: 0.4 or closer is 1, 1.0 or farther is 0, linear between.
    static func similarity(distance: Double) -> Double {
        guard distance.isFinite else { return 0 }
        return min(1, max(0, (1.0 - distance) / 0.6))
    }

    static func clearWinner(_ distances: [(String, Double)]) -> (String, Double)? {
        let ranked = distances.sorted { $0.1 == $1.1 ? $0.0 < $1.0 : $0.1 < $1.1 }
        guard let first = ranked.first else { return nil }
        if let second = ranked.dropFirst().first {
            guard first.1 <= 0.75, second.1 - first.1 >= 0.12 else { return nil }
        } else {
            guard first.1 <= 0.55 else { return nil }
        }
        return first
    }

    private static func evidencePrints(
        for candidate: PhotoVisualEvidenceCandidate, client: CubbyClient, loader: CoverImageLoader,
        cache: PhotoVisualEvidenceCache
    ) async -> [FeaturePrintObservation] {
        let key = "\(candidate.source.rawValue):\(candidate.sourceID)"
        if let cached = await cache.prints(for: key) { return cached }
        let urls = await evidenceURLs(for: candidate, client: client)
        guard !Task.isCancelled else { return [] }
        var prints: [FeaturePrintObservation] = []
        for url in urls.prefix(maximumEvidenceImagesPerCandidate) {
            guard !Task.isCancelled, let image = try? await loader.load(url),
                let print = try? await FeaturePrintIndex.featurePrint(of: image)
            else { continue }
            prints.append(print)
        }
        if !Task.isCancelled { await cache.store(prints, for: key) }
        return prints
    }

    /// Evidence image URLs for one candidate, by binding priority, each binding's images in its
    /// declared `ordering` (newest first by default), deduplicated.
    private static func evidenceURLs(
        for candidate: PhotoVisualEvidenceCandidate, client: CubbyClient
    ) async -> [URL] {
        let evidence = PhotoImportCatalog.visualEvidence
            .filter { $0.source == candidate.source }
            .sorted { $0.priority < $1.priority }
        var urls: [URL] = []
        for binding in evidence {
            if binding.relationPath.isEmpty {
                do {
                    let row: EntityRow?
                    if let hydrated = candidate.row, hydrated.raw["attachments"] != nil {
                        row = hydrated
                    } else {
                        row = try await client.row(EntityCatalog[candidate.source], id: candidate.sourceID)
                    }
                    if let row { urls += ordered(ownImageAttachments(in: row), by: binding.ordering) }
                } catch is CancellationError {
                    return []
                } catch {
                    Diagnostics.report(error, context: "photos.manifest.visual-evidence")
                }
                continue
            }
            guard let relationshipKey = binding.relationPath.first else { continue }
            do {
                let root = EntityRef(entity: candidate.source, id: candidate.sourceID)
                let page = try await client.relationshipPage(
                    root: root, relationshipKey: relationshipKey, offset: 0, limit: 3)
                let branch = page.branches.first {
                    $0.root == root && $0.relationshipKey == relationshipKey
                }
                var attachments: [JSONValue] = []
                for reference in branch?.items ?? [] {
                    guard reference.entity == binding.target,
                        let detail = try await client.row(EntityCatalog[binding.target], id: reference.id)
                    else { continue }
                    // Graph nodes expose display imagery, which can be borrowed from another
                    // entity (for example a Meal falling back to its Recipe). Only a directly
                    // attached, uploaded gallery image is identity evidence here. `role` is the
                    // server's attachment contract; cover and logo media are never comparable.
                    attachments += directGalleryAttachments(in: detail)
                }
                urls += ordered(attachments, by: binding.ordering)
            } catch is CancellationError {
                return []
            } catch {
                Diagnostics.report(error, context: "photos.manifest.visual-evidence")
            }
        }
        var seen = Set<URL>()
        return urls.filter { seen.insert($0).inserted }
    }

    /// Attachment URLs in `ordering`: `newest`/`oldest` sort by the attachment's own timestamp when
    /// it carries one (`createdAt`, `uploadedAt`, `capturedAt`), keeping declared order otherwise.
    static func ordered(_ attachments: [JSONValue], by ordering: PhotoDisplayOrdering) -> [URL] {
        let entries = attachments.enumerated().compactMap { index, attachment -> (Int, String?, URL)? in
            guard let url = attachmentURL(attachment) else { return nil }
            let stamp = ["createdAt", "uploadedAt", "capturedAt"].lazy.compactMap {
                attachment[$0]?.stringValue ?? attachment.recordValue($0)?.stringValue
            }.first
            return (index, stamp, url)
        }
        let sorted: [(Int, String?, URL)]
        switch ordering {
        case .declared:
            sorted = entries
        case .newest, .oldest:
            let newest = ordering == .newest
            sorted = entries.sorted { lhs, rhs in
                switch (lhs.1, rhs.1) {
                case (let left?, let right?) where left != right: newest ? left > right : left < right
                case (_?, nil): true
                case (nil, _?): false
                default: lhs.0 < rhs.0
                }
            }
        }
        return sorted.map(\.2)
    }

    private static func attachmentURL(_ attachment: JSONValue) -> URL? {
        guard let rawURL = attachment.recordValue("url")?.stringValue else { return nil }
        return URL(string: rawURL)
    }

    static func ownImageAttachments(in row: EntityRow) -> [JSONValue] {
        (row.raw["attachments"]?.arrayValue ?? []).filter { attachment in
            ["attachment", "cover"].contains(attachment["role"]?.stringValue)
                && attachment["purpose"]?.stringValue != "label"
                && attachment["status"]?.stringValue?.uppercased() == "UPLOADED"
                && attachmentURL(attachment) != nil
        }
    }

    static func directGalleryAttachments(in row: EntityRow) -> [JSONValue] {
        (row.raw["attachments"]?.arrayValue ?? []).filter { attachment in
            attachment["role"]?.stringValue == "attachment"
                && attachment["status"]?.stringValue?.uppercased() == "UPLOADED"
                && attachmentURL(attachment) != nil
        }
    }

    /// The candidate's own uploaded images (empty `relationPath`): gallery and cover media both
    /// show what the record looks like, but a `label` photo shows packaging text, not the item.
    static func ownImageURLs(in row: EntityRow) -> [URL] {
        ownImageAttachments(in: row).compactMap(attachmentURL)
    }

    static func directGalleryURLs(in row: EntityRow) -> [URL] {
        directGalleryAttachments(in: row).compactMap(attachmentURL)
    }
}

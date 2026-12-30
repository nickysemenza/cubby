import CubbyKit
import Foundation
import Photos

/// Compares one explicitly chosen photo with the target's current attachments and the existing
/// Cubby hash index. A perceptual hash, including distance zero, only yields a possible match.
nonisolated package struct PhotoAttachMatch: Equatable, Sendable {
    package enum Evidence: Int, Equatable, Sendable {
        case possible
        case likely
        case samePhotosAsset
        case sameBytes
    }

    package struct Identity: Sendable {
        package let sha256: String?
        package let importedCloudKeys: Set<String>

        package init(sha256: String? = nil, importedCloudKeys: Set<String> = []) {
            self.sha256 = sha256
            self.importedCloudKeys = importedCloudKeys
        }
    }

    package let onTarget: Evidence?
    package let elsewhere: Evidence?
    /// The matching image has no known record link.
    package let withoutOwner: Evidence?

    package var isAlreadyAttached: Bool { onTarget == .sameBytes }

    package static func resolve(
        sha256: String?, cloudKey: String?, candidates: [DedupCandidate],
        attachments: [ImageCode: Identity]?, indexedOwners: [String: [String]], target: String,
        details: [ImageCode: Identity]
    ) -> Self {
        var evidenceByID: [ImageCode: Evidence] = [:]
        for candidate in candidates where !candidate.id.rawValue.hasPrefix("draft:") {
            let evidence: Evidence = candidate.confidence == .strong ? .likely : .possible
            keepStrongest(evidence, in: &evidenceByID[candidate.id])
        }

        let attachmentIDs = Set(attachments?.keys.map { $0 } ?? [])
        for id in attachmentIDs.union(details.keys) {
            let detail = details[id]
            if let sha256, !sha256.isEmpty,
                sha256 == (attachments?[id]?.sha256 ?? detail?.sha256)
            {
                evidenceByID[id] = .sameBytes
            } else if let cloudKey, !cloudKey.isEmpty, detail?.importedCloudKeys.contains(cloudKey) == true {
                evidenceByID[id] = .samePhotosAsset
            }
        }

        var onTarget: Evidence?
        var elsewhere: Evidence?
        var withoutOwner: Evidence?
        for (id, evidence) in evidenceByID {
            let owners = indexedOwners[id.rawValue] ?? []
            if attachmentIDs.contains(id) {
                keepStrongest(evidence, in: &onTarget)
            } else if attachments == nil, owners.contains(target) {
                // Without the live attachment list, index ownership is a review hint.
                keepStrongest(
                    evidence.rawValue > Evidence.likely.rawValue ? .likely : evidence, in: &onTarget)
            }
            if owners.contains(where: { $0 != target }) {
                keepStrongest(evidence, in: &elsewhere)
            } else if !attachmentIDs.contains(id), attachments != nil || !owners.contains(target) {
                keepStrongest(evidence, in: &withoutOwner)
            }
        }
        return Self(onTarget: onTarget, elsewhere: elsewhere, withoutOwner: withoutOwner)
    }

    private static func keepStrongest(_ evidence: Evidence, in value: inout Evidence?) {
        if value.map({ evidence.rawValue > $0.rawValue }) ?? true { value = evidence }
    }
}

@MainActor
package enum PhotoAttachMatchCheck {
    package struct Selection: Sendable {
        package let item: PhotoSelectionItem
        package let match: PhotoAttachMatch
    }

    package static func check(
        _ items: [PhotoSelectionItem], target: EntityRef, client: CubbyClient, matches: PhotoMatchStore
    ) async throws -> [Selection] {
        if !matches.hasIndex { await matches.refresh(client: client, scheduleRepair: false) }
        try Task.checkCancellation()
        let owners = matches.directOwnersByImageID
        let entries = matches.indexSnapshot.entries
        let libraryIDs: [String] = items.compactMap { item in
            if case .library = item.source { return item.id }
            return nil
        }
        async let cloudKeys = PhotoLibraryIO.cloudIdentifiers(forLocalIdentifiers: libraryIDs)
        let row = try? await client.row(EntityCatalog[target.entity], id: target.id)
        let attachments = row?.raw["attachments"]?.arrayValue.map(attachmentIdentities)
        var prepared: [PreparedSelection] = []
        for original in items {
            try Task.checkCancellation()
            var item = original
            let file = try? await item.materialize()
            item.cachedFile = file
            let fingerprint = await fingerprint(for: item, file: file)
            prepared.append(
                PreparedSelection(item: item, sha256: fingerprint.sha256, query: fingerprint.query))
        }
        let cloudKeysByID = await cloudKeys
        let hasCloudKey = !cloudKeysByID.isEmpty
        let candidatesByID = await candidates(for: prepared, entries: entries)
        let ranked = HashIndex.ranked(candidatesByID.values.joined()).map(\.id)
        let targetIDs = attachments?.keys.sorted { $0.rawValue < $1.rawValue } ?? []
        let ordered = ranked.filter { attachments?[$0] != nil } + ranked + (hasCloudKey ? targetIDs : [])
        var details: [ImageCode: PhotoAttachMatch.Identity] = [:]
        var inspected: Set<ImageCode> = []
        // Attachment rows provide SHA-256 where available. Read a bounded set of image detail
        // rows for missing exact evidence, including import sightings for Photos assets.
        for id in ordered where inspected.count < 16 {
            guard hasCloudKey || attachments?[id]?.sha256 == nil, inspected.insert(id).inserted else {
                continue
            }
            try Task.checkCancellation()
            guard let detail = try? await client.imageDetail(id: id.rawValue), detail.status == .uploaded
            else { continue }
            let sightings = FieldEnvelope(detail.fields.sightings)?.result.value
            let rows = (try? sightings?.decoded([ImageSightingOut].self)) ?? []
            // Scan sightings can come from visual similarity. An import sighting ties the asset
            // to an import of this image, which may have reused an existing image.
            let cloudKeys = rows.filter { $0.matchKind == .import }.map(\.assetKey)
            details[id] = .init(sha256: detail.sha256, importedCloudKeys: Set(cloudKeys))
        }
        try Task.checkCancellation()
        return prepared.map { selection in
            let match = PhotoAttachMatch.resolve(
                sha256: selection.sha256, cloudKey: cloudKeysByID[selection.item.id],
                candidates: candidatesByID[selection.item.id] ?? [], attachments: attachments,
                indexedOwners: owners, target: target.id, details: details)
            return Selection(item: selection.item, match: match)
        }
    }

    private struct PreparedSelection: Sendable {
        let item: PhotoSelectionItem
        let sha256: String?
        let query: HashQuery?
    }

    @concurrent
    private static func candidates(for selections: [PreparedSelection], entries: [ImageHashEntry]) async
        -> [String: [DedupCandidate]]
    {
        let queries = selections.compactMap { selection in selection.query.map { (selection.item.id, $0) } }
        guard !queries.isEmpty else { return [:] }
        let index = HashIndex(entries: entries)
        return Dictionary(
            zip(queries.map(\.0), index.candidatesBatch(for: queries.map(\.1))),
            uniquingKeysWith: { first, _ in first })
    }

    private static func attachmentIdentities(_ rows: [JSONValue]) -> [ImageCode: PhotoAttachMatch.Identity] {
        rows.reduce(into: [:]) { identities, attachment in
            guard let id = attachment["id"]?.stringValue,
                let status = attachment["status"]?.stringValue,
                ImageStatus(rawValue: status) == .uploaded
            else { return }
            identities[ImageCode(id)] = .init(sha256: attachment.recordValue("sha256")?.stringValue)
        }
    }

    @concurrent
    private static func fingerprint(for item: PhotoSelectionItem, file: PhotoFile?) async -> (
        sha256: String?, query: HashQuery?
    ) {
        let sha256 = file.flatMap { try? $0.sha256() }
        switch item.source {
        case .file:
            return (sha256, try? await item.query())
        case .library(let asset):
            let sourceHash = try? PerceptualHash64.compute(item.preview)
            let fileHash = file.flatMap { try? PerceptualHash64.compute(fileURL: $0.url) }
            guard let hash = fileHash ?? sourceHash else { return (sha256, nil) }
            let sourceRatio = HashIndex.ratio(width: asset.pixelWidth, height: asset.pixelHeight) ?? 0
            return (
                sha256,
                HashQuery(
                    perceptualHash: hash, aspectRatio: file?.aspectRatio ?? sourceRatio,
                    sourceFingerprint: sourceHash.map {
                        SourceFingerprint(hash: $0, aspectRatio: sourceRatio)
                    })
            )
        }
    }
}

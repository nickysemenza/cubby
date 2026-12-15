import CubbyAppServices
import CubbyKit
import Foundation

/// What assigning every photo in a manifest to one known record still needs from the member.
package enum PhotoAttachResolution {
    /// Every photo is assigned; hand the manifest to the commit queue.
    case ready
    /// A policy decision the member must make (route, related record, replacement, create form).
    case needsDecision(PhotoSourceRecordResolution, type: PhotoSourceTypeOption, row: EntityRow)
    /// The record holds one image (a cover, a logo) and more than one photo was chosen.
    case singleImageOnly(title: String)
    /// The record's type cannot receive photos at all, or the record could not be read.
    case unavailable(String)
    /// The caller went away (or a newer resolution replaced this one); hand nothing off.
    case cancelled
}

extension PhotoImportManifest {
    /// Assigns every pending photo to `target` through the same routing policy the Assign sheet
    /// uses (`chooseSourceRecord`), so a record that routes elsewhere (a raised-bed Location to
    /// its Garden entry, a single-image cover) is never bypassed. Reads the record first so
    /// `primaryWhen` predicates and replacement checks see its real fields.
    package func resolveAttach(
        to target: EntityRef, title: String, client: CubbyClient
    ) async -> PhotoAttachResolution {
        guard let type = sourceTypeOptions.first(where: { $0.source == target.entity }) else {
            return .unavailable("\(EntityCatalog[target.entity].plural) can't hold photos.")
        }
        // The record's fields decide its photo policy (a raised bed routes to a Garden entry, a
        // cover asks before replacing), so never guess them: without the record, stop here.
        let row: EntityRow
        do {
            guard let fetched = try await client.row(EntityCatalog[target.entity], id: target.id) else {
                return .unavailable("\(title) is no longer in Cubby.")
            }
            row = fetched
        } catch is CancellationError {
            return .cancelled
        } catch {
            if error.isCancellation { return .cancelled }
            Diagnostics.report(error, context: "photos.attach.row")
            return .unavailable("Couldn't load \(title) to check where its photos go. \(error.userMessage)")
        }
        guard !Task.isCancelled else { return .cancelled }
        selectPhotos(pendingPhotoIDs)
        if let primary = type.options.first(where: { $0.route.choice == .primary }) ?? type.options.first,
            ingressRequirements(for: primary, row: row, photoIDs: Set(pendingPhotoIDs)).contains(where: {
                if case .singleImageOnly = $0 { true } else { false }
            })
        {
            return .singleImageOnly(title: row.title)
        }
        let resolution = await chooseSourceRecord(type, row: row, client: client)
        guard !Task.isCancelled else { return .cancelled }
        switch resolution {
        case .resolved where needsDestination.isEmpty: return .ready
        case .resolved: return .needsDecision(.routePicker, type: type, row: row)
        case .busy, .stale: return .cancelled
        default: return .needsDecision(resolution, type: type, row: row)
        }
    }

    /// Photos the member's last action assigned: pending, inside `scope`, with a destination.
    package func assignedPendingIDs(in scope: Set<String>) -> Set<String> {
        let unassigned = Set(needsDestination)
        return Set(pendingPhotoIDs).intersection(scope).subtracting(unassigned)
    }

    /// The entity kinds a commit of `photoIDs` touches, for refreshing the screens that show them.
    package static func affectedKeys(of payload: PhotoImportCommitPayload) -> Set<EntityKey> {
        var keys: Set<EntityKey> = [.image]
        for item in payload.items {
            if let source = item.sourceEntity { keys.insert(source) }
            if let routeID = item.routeID,
                let route = PhotoImportCatalog.ingressRoutes.first(where: { $0.id == routeID })
            {
                keys.insert(route.target)
            }
        }
        return keys
    }
}

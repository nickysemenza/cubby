import CubbyKit
import Foundation

package struct PhotoImportGroup: Identifiable, Equatable {
    package let id: String
    package let title: String
    package let evidence: String?
    package let photoIDs: [String]
    /// `nil` for a `createSelf` draft: there is no source record to reroute from.
    package let source: EntityKey?
    package let sourceRow: EntityRow?
    /// Developer overlays: the reason this group's photos landed here.
    package let decision: PhotoRouteDecision
    /// The type the photos land on; `nil` for an unattached upload.
    package let target: EntityKey?
    /// Saving creates this record.
    package let isNew: Bool
    /// The day a new record would be dated, as `yyyy-MM-dd`.
    package let newDay: String?
    /// False for a cover or logo, which holds exactly one photo.
    package let holdsMany: Bool
}

/// What the member said a photo is.
package enum PhotoTypeScope: Hashable, Sendable {
    /// Only records of this type may match.
    case type(EntityKey)
    /// Every type, even when Cubby has a guess.
    case any
}

/// The recorded meals around the selection's capture days.
package enum PhotoMealWindow: Equatable {
    case idle
    case loading
    case loaded([EntityRow])
    case failed
}

package enum PhotoDuplicateDecision: Equatable {
    case reuse(ImageCode)
    case keepBoth
}

/// Why a photo landed on its destination (developer overlays' group-header reason and
/// per-assignment breakdown). Set at every `PhotoDestinationAssignment` construction site in
/// `PhotoImportManifest`: `chooseSourceRecord`'s automatic branches, the background analyzer's
/// `apply`, the route picker, and every manual chooser/editor pick.
package enum PhotoRouteDecision: Equatable {
    /// The type's unconditional `.primary` route, taken without asking.
    case automaticPrimary
    /// A route's `primaryWhen` predicate matched the picked record's field.
    case automaticConditional(field: String, value: String)
    /// `chooseSourceRecord` auto-resolved a same-day existing/create pair to exactly one match.
    case existingSameDay(count: Int)
    /// The source type declared a `.prompt` route; the route picker's own pick was taken.
    case prompted
    /// Any other manual pick: a chooser row tap, a related-record pick, or an editor submission.
    case user
    /// Explicitly saved as a standalone unattached Image record.
    case unattached

    package var reasonLabel: String {
        switch self {
        case .automaticPrimary: "auto · primary"
        case .automaticConditional(let field, let value): "auto · primaryWhen \(field)=\(value)"
        case .existingSameDay(let count): "existing (\(count) same-day)"
        case .prompted: "prompt"
        case .user: "user"
        case .unattached: "unattached"
        }
    }
}

package enum PhotoImportAnalysisState: Equatable {
    case idle
    case running(String)
    case complete
    case failed(String)

    package var isRunning: Bool {
        if case .running = self { return true }
        return false
    }
}

package enum PhotoSourceRecordResolution {
    case replaceConfirmation(option: PhotoDestinationOption)
    case routePicker
    case resolved
    /// Another routing lookup or commit is running; nothing was assigned.
    case busy
    /// The scope or assignments changed (or the lookup was cancelled) while this one ran;
    /// nothing was assigned.
    case stale
    case relatedChooser(option: PhotoDestinationOption, page: ListPage<EntityRow>?)
    case createEditor(option: PhotoDestinationOption)
}

package struct PhotoDestinationOption: Identifiable, Sendable {
    package let route: PhotoIngressRoute
    package let descriptor: EntityDescriptor
    package var id: String { route.id }
    package var title: String { descriptor.plural }
    package var menuTitle: String {
        switch route.kind {
        case .createRelated:
            "New \(descriptor.singular) from \(EntityCatalog[route.source].singular)"
        case .existingRelated:
            "Existing \(descriptor.singular) for \(EntityCatalog[route.source].singular)"
        case .`self`:
            title
        case .createSelf:
            "New \(descriptor.singular)"
        }
    }
}

package struct PhotoSourceTypeOption: Identifiable, Sendable {
    package let source: EntityKey
    package let options: [PhotoDestinationOption]
    package var id: String { source.rawValue }
    package var title: String { EntityCatalog[source].plural }
    package var defaultOption: PhotoDestinationOption? {
        options.first(where: { $0.route.choice == .primary })
            ?? options.sorted(by: { $0.id < $1.id }).first
    }

    package func primaryOption(for row: EntityRow, fallbackToFirst: Bool) -> PhotoDestinationOption? {
        if let conditional = options.first(where: { option in
            guard let predicate = option.route.primaryWhen,
                let value = row.raw.recordValue(predicate.field)?.stringValue
            else { return false }
            return predicate.values.contains(value)
        }) {
            return conditional
        }
        return fallbackToFirst ? defaultOption : options.first(where: { $0.route.choice == .primary })
    }

    package var outcomeDescription: String {
        let hasRelatedChoices =
            options.contains { $0.route.kind == .existingRelated }
            && options.contains { $0.route.kind == .createRelated }
        if hasRelatedChoices, let related = options.first(where: { $0.route.kind == .createRelated }) {
            return "Choose an existing or new \(related.descriptor.singular)"
        }
        guard let primary = defaultOption else { return "Choose an existing record" }
        switch primary.route.kind {
        case .createRelated:
            return "Creates a new \(primary.descriptor.singular)"
        case .existingRelated:
            return "Uses a related \(primary.descriptor.singular)"
        case .`self`:
            return "Attaches to an existing \(EntityCatalog[source].singular)"
        case .createSelf:
            // Unreachable: `options` is `destinationOptions`-derived, which excludes `createSelf`.
            return "Creates a new \(EntityCatalog[source].singular)"
        }
    }
}

package struct PhotoSuggestedSource: Sendable {
    package let type: PhotoSourceTypeOption
    package let row: EntityRow
}

/// What tapping `PhotoEntityChooser`'s leading "New <entity>" row should open: the type's own
/// `createSelf` route, or — when the type is also the target of other sources' `createRelated`
/// routes (Garden entry ← Location/Planting, Meal ← Recipe) — a chooser among those plus the
/// type's own enabled route as a fallback.
package enum PhotoNewRecordAffordance {
    case createSelf(PhotoDestinationOption)
    case createTarget(candidates: [PhotoDestinationOption], fallback: PhotoDestinationOption?)
}

package struct PhotoRelatedContext: Identifiable {
    package let option: PhotoDestinationOption
    package let source: EntityRow
    /// A page `chooseSourceRecord`'s auto-resolve already fetched (≥2 same-day matches), so the
    /// chooser can seed its list instead of re-querying. `nil` for the manual "Choose existing"
    /// entry point, which still loads its own first page.
    package var preloaded: ListPage<EntityRow>? = nil

    package init(option: PhotoDestinationOption, source: EntityRow, preloaded: ListPage<EntityRow>? = nil) {
        self.option = option
        self.source = source
        self.preloaded = preloaded
    }
    package var id: String { "\(option.id):\(source.id)" }
}

package struct PhotoCreateDraft: Sendable {
    package let id: String
    package let route: PhotoIngressRoute
    /// `nil` for a `createSelf` draft — there is no source record.
    package let source: EntityRef?
    package let body: [String: JSONValue]
    package let title: String
    package let captureDate: Date?
}

package struct PhotoDestinationAssignment: Identifiable {
    /// `nil` when `isUnattached` is true (saved directly as an unattached `Image`).
    package let route: PhotoIngressRoute?
    /// `nil` for a `createSelf` draft or an unattached upload — there is no source record.
    package let source: EntityRef?
    /// The full source record, kept alongside the lightweight `source` ref so a "Change
    /// destination…" reroute can rebuild the route-picker screen without re-fetching it. `nil`
    /// alongside `source` for a `createSelf` draft or unattached upload.
    package let sourceRow: EntityRow?
    package let recordID: String?
    package let title: String
    package let replaceConfirmed: Bool
    package let evidence: String
    package let createDraft: PhotoCreateDraft?
    /// Developer overlays: why this assignment happened. Defaults to `.user` since most
    /// construction sites are manual picks; the few automatic ones pass their own reason.
    package let decision: PhotoRouteDecision
    package let isUnattached: Bool
    package var id: String {
        if isUnattached { return "unattached" }
        return "\(route?.id ?? "none"):\(createDraft?.id ?? recordID ?? "unassigned")"
    }

    package init(
        route: PhotoIngressRoute?,
        source: EntityRef?,
        sourceRow: EntityRow?,
        recordID: String?,
        title: String,
        replaceConfirmed: Bool,
        evidence: String,
        createDraft: PhotoCreateDraft? = nil,
        decision: PhotoRouteDecision = .user,
        isUnattached: Bool = false
    ) {
        self.route = route
        self.source = source
        self.sourceRow = sourceRow
        self.recordID = recordID
        self.title = title
        self.replaceConfirmed = replaceConfirmed
        self.evidence = evidence
        self.createDraft = createDraft
        self.decision = decision
        self.isUnattached = isUnattached
    }
}

package struct PhotoUndoAssignment {
    package let photoID: String
    package let assignment: PhotoDestinationAssignment?
}

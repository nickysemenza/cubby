// Native conveniences on the generated manifest descriptors. Stored properties and Codable
// shapes come from packages/schemas/src/manifest-wire.ts; data stays a bundled JSON resource.
import CubbyAPISupport
import Foundation

extension CollectionActionID {
    public var scope: CollectionActionScope {
        NativeCoverageManifest.shared.collectionActionScope[rawValue] ?? .section
    }
}

extension FilterWire {
    public var names: [String] {
        switch self {
        case .param(let name): [name]
        case .range(let from, let to, let presence): [from, to] + (presence.map { [$0] } ?? [])
        }
    }
}

extension ListView {
    public var id: String {
        switch self {
        case .table: "table"
        case .shelf: "shelf"
        case .timeline: "timeline"
        case .board(let spec): spec.id
        case .slot(let id, _, _): id
        }
    }
    public var label: String {
        switch self {
        case .table: ListPresentationChoice.list.label
        case .shelf: ListPresentationChoice.cards.label
        case .timeline: "Timeline"
        case .board(let spec): spec.label
        case .slot(_, let label, _): label
        }
    }
}

extension ConnectedViewSpec {
    public var id: String { key }
}

public enum MoneySummaryKind: String, Sendable, Equatable {
    case sum
    case avg
    case none
}

extension FieldDescriptor {
    /// A table header's short form: the declared `columnLabel`, else the label. The full label
    /// stays the header's accessible name, as on web.
    public var columnHeader: String { columnLabel ?? label }

    /// Whether a relation table scoped to one host record may sum this field across rows.
    /// Absent in JSON means `true` (`ABSENT_MEANS`); only relation-derived fields emit `false`.
    public var isAdditiveForRecord: Bool { additiveForRecord ?? true }

    /// How tables and relation headings summarize this money field across rows (`sum`, `avg`, or
    /// `none`), matching web's `moneySummaryForField`.
    public var resolvedMoneySummary: MoneySummaryKind {
        moneySummary.flatMap(MoneySummaryKind.init(rawValue:)) ?? (isAdditiveForRecord ? .sum : .none)
    }

    /// Whether this field represents a money column, matching web's `isMoneyField`.
    public var isMoney: Bool {
        format == "currency" || format == "signedCurrency" || controlRenderer == .money
    }
}

extension EntityDescriptor {
    public func field(_ key: String) -> FieldDescriptor? { fields.first { $0.key == key } }
    public func filter(_ columnId: String) -> FilterDescriptor? { filters.first { $0.columnId == columnId } }
    public func relation(_ key: String) -> RelationDescriptor? { relations.first { $0.key == key } }

    public func sortLabel(_ key: String) -> String {
        sortPresentation[key]?.label ?? field(key)?.label ?? key
    }

    public func sortIcon(_ key: String) -> CubbyIcon {
        sortPresentation[key]?.icon ?? field(key)?.icon ?? .text
    }

    public func groupMenuKey(_ key: String) -> String {
        groupChoice(key)?.menuKey ?? key
    }

    public func visibleGroupChoices(activeKeys: [String]) -> [GroupChoice] {
        let active = Set(activeKeys)
        return grouping.filter { choice in
            choice.listed || (active.contains(choice.id) && groupMenuKey(choice.id) == choice.id)
        }
    }
}

extension EntityKey {
    /// The wire name `EntityFilterState` takes for the parameter filter this entity declares as
    /// `columnId` (product `primaryGtin` → `upcFilter`).
    public func filterParameter(_ columnId: String) -> String {
        guard case .param(let name) = EntityCatalog[self].filter(columnId)?.wire else {
            assertionFailure("\(rawValue) declares no parameter filter \(columnId)")
            return columnId
        }
        return name
    }
}

/// A saved view the manifest pins to a surface (`pin.surface`), with the entity that owns it.
public struct PinnedSavedView: Sendable, Hashable, Identifiable {
    public let entity: EntityKey
    public let savedView: SavedView
    public var id: String { "\(entity.rawValue)/\(savedView.id)" }
}

extension EntityCatalog {
    /// Every saved view pinned to `surface` across all entities, by `pin.order` (ties keep
    /// declaration order).
    public static func pinnedSavedViews(surface: String) -> [PinnedSavedView] {
        all.flatMap { descriptor in
            descriptor.presentation.savedViews.compactMap {
                savedView -> (order: Int, view: PinnedSavedView)? in
                guard let pin = savedView.pin, pin.surface == surface else { return nil }
                return (pin.order, PinnedSavedView(entity: descriptor.key, savedView: savedView))
            }
        }
        .enumerated()
        .sorted { ($0.element.order, $0.offset) < ($1.element.order, $1.offset) }
        .map(\.element.view)
    }
}

public enum EntityCatalog {
    /// One `entity-manifest.json` entry: the descriptor and, under `kernel`, what native can do
    /// with the entity.
    private struct Entry: Decodable {
        let descriptor: EntityDescriptor
        let kernel: EntityKernelCapabilities?

        private enum CodingKeys: String, CodingKey { case kernel }

        init(from decoder: any Decoder) throws {
            descriptor = try EntityDescriptor(from: decoder)
            kernel = try decoder.container(keyedBy: CodingKeys.self)
                .decodeIfPresent(EntityKernelCapabilities.self, forKey: .kernel)
        }
    }

    /// Decoded from the bundled manifest on first use; a manifest that does not decode is a build
    /// defect (`EntityManifestTests` fails CI).
    private static let manifest: (all: [EntityDescriptor], kernels: [EntityKey: EntityKernelCapabilities]) = {
        let entries: [Entry] = bundledJSON("entity-manifest")
        return (
            entries.map(\.descriptor),
            Dictionary(
                uniqueKeysWithValues: entries.compactMap { entry in
                    entry.kernel.map { (entry.descriptor.key, $0) }
                })
        )
    }()

    /// Every declared entity, in declaration order.
    public static var all: [EntityDescriptor] { manifest.all }

    /// Each entity's kernel capabilities (`EntityKernel.swift`); absent when native cannot act on it.
    static var kernels: [EntityKey: EntityKernelCapabilities] { manifest.kernels }

    private static let byKey: [EntityKey: EntityDescriptor] = Dictionary(
        uniqueKeysWithValues: all.map { ($0.key, $0) }
    )

    /// Decodes the bundled entity manifest on a background thread, so the first screen that reads
    /// `EntityCatalog` finds it built instead of decoding a large JSON file on the main thread.
    /// Static initialisation is once-only and thread-safe; a reader that arrives first simply
    /// waits for the one decode.
    public static func warm() {
        Task.detached(priority: .userInitiated) {
            _ = byKey.count
        }
    }

    // Total by construction: the manifest has one entry per `EntityKey` case because both are
    // generated from the same declared entity roster.
    public static subscript(key: EntityKey) -> EntityDescriptor {
        byKey[key]!
    }

    /// The entities native Browse and the sidebar list, in declaration order. A declared
    /// `nativeBrowse: false` root (operator plumbing) stays reachable through record links.
    public static var browsable: [EntityDescriptor] { all.filter(\.nativeBrowse) }

    /// The descriptor whose canonical shortcode prefix a code carries (`PRD-…` → product).
    /// Prefix match only: the server resolves legacy `P-`/`L-` labels and validates the body.
    public static func descriptor(forShortcode code: String) -> EntityDescriptor? {
        let normalized = code.trimmingCharacters(in: .whitespaces).uppercased()
        return all.first { descriptor in
            descriptor.shortcodePrefix.map { normalized.hasPrefix($0) } ?? false
        }
    }
}

// Quick actions are omitted from the wire when none are declared.
extension EntityPresentation {
    /// The declared `detail.quickActions`: the record's leading buttons, at most four.
    public var detailQuickActionIDs: [EntityHeroActionID] { detailQuickActions ?? [] }

    /// The declared `list.quickActions` that are hero verbs, the only ones a row can run.
    public var listQuickActionIDs: [EntityHeroActionID] {
        (listQuickActions ?? []).compactMap(EntityHeroActionID.init(rawValue:))
    }

    /// True when the entity declares `inventoryPresentation` on its saved views (enabling the
    /// manifest-configured inventory shelf experience on iOS).
    public var usesInventoryShelfPresentation: Bool {
        savedViews.contains { $0.inventoryPresentation != nil }
    }

    /// True when the entity opts into a top-level segmented view switcher between List and its
    /// declared slot views (`list.viewSwitcher` in the entity definition).
    public func usesListViewSwitcher(for key: EntityKey) -> Bool {
        key == .product || key == .recipe
    }
}

extension SavedView {
    /// True when this saved view declares garment/wardrobe presentation features.
    public var opensWardrobe: Bool {
        inventoryPresentation?.features.contains("garment") == true
    }
}

extension ListGroupDimension {
    /// Wire representation for `entity.list` `groupBy` without a `JSONEncoder` round-trip.
    public var json: JSONValue {
        var object: [String: JSONValue] = ["key": .string(key)]
        if let level { object["level"] = .number(Double(level)) }
        if let bucket { object["bucket"] = .string(bucket) }
        return .object(object)
    }
}

// Summary fields also seed the inspector/header when a preview has no list subtitle.
extension EntityPresentation {
    public var summaryFieldKeys: [String] {
        var seen = Set<String>()
        return page.sections.flatMap { section -> [String] in
            guard case .figures(let figures) = section.body else { return [] }
            return figures.flatMap { figure -> [String] in
                guard case .fields(let keys) = figure.kind else { return [] }
                return keys.filter { seen.insert($0).inserted }
            }
        }
    }
}

import AppIntents
import CubbyAppCore
import CubbyKit
import CubbyRecords
import Foundation

// Intent structs keep the app's MainActor default because `@Parameter` expands to stored `var`s,
// which cannot be nonisolated; `perform()` is async, so an isolated witness satisfies the
// nonisolated requirement, and the sync statics AppIntents reads off-main are marked
// nonisolated one by one.

/// "Find <kind> matching <text>" — the one search intent every catalog entity shares.
struct FindEntityIntent: AppIntent {
    static let title: LocalizedStringResource = "Find in Cubby"
    static let description = IntentDescription(
        "Searches products, locations, recipes, and everything else in Cubby.")
    static let supportedModes: IntentModes = .background

    @Parameter(title: "Search for")
    var query: String

    @Parameter(title: "Kind")
    var kind: CubbyKind?

    nonisolated static var parameterSummary: some ParameterSummary {
        Summary("Find \(\.$query) in Cubby") {
            \.$kind
        }
    }

    func perform() async throws -> some ReturnsValue<[CubbyEntity]> & ProvidesDialog {
        let client = try await IntentContext.client()
        let kinds = kind?.key.map { [$0] }
        let hits = try await client.search(query, kinds: kinds, limit: 10).compactMap(CubbyEntity.init(hit:))
        if let first = hits.first { RecentEntities.record(first.id) }
        let dialog: IntentDialog =
            hits.isEmpty
            ? "Nothing in Cubby matches \(query)."
            : "Found \(hits.count) — first is \(hits[0].title)."
        return .result(value: hits, dialog: dialog)
    }
}

/// An entity query constrained to one kind, for typed matches and saved Shortcuts parameters alike.
nonisolated protocol KindIntentQuery: EntityStringQuery where Entity == CubbyEntity {
    static var kind: EntityKey { get }
}

nonisolated extension KindIntentQuery {
    func entities(for identifiers: [String]) async throws -> [CubbyEntity] {
        let matching = identifiers.filter { EntityCatalog.descriptor(forShortcode: $0)?.key == Self.kind }
        return try await CubbyEntityQuery().entities(for: matching)
    }

    func entities(matching string: String) async throws -> [CubbyEntity] {
        let client = try await IntentContext.client()
        return try await client.search(string, kinds: [Self.kind], limit: 10).compactMap(
            CubbyEntity.init(hit:))
    }

    func suggestedEntities() async throws -> [CubbyEntity] {
        try await entities(for: RecentEntities.ids())
    }
}

nonisolated struct ProductIntentQuery: KindIntentQuery {
    static let kind = EntityKey.product
}

nonisolated struct RecipeIntentQuery: KindIntentQuery {
    static let kind = EntityKey.recipe
}

nonisolated struct PlantingIntentQuery: KindIntentQuery {
    static let kind = EntityKey.planting
}

/// Any Location, including ones without stock; ambiguous matches stay for Shortcuts to ask about.
nonisolated struct LocationIntentQuery: KindIntentQuery {
    static let kind = EntityKey.location
}

/// Answers from the selected Product's current, server-projected placement.
struct WhereIsProductIntent: AppIntent {
    static let title: LocalizedStringResource = "Where Is a Product"
    static let description = IntentDescription("Says which location a product is stocked in.")
    static let supportedModes: IntentModes = .background

    @Parameter(title: "Product", query: ProductIntentQuery())
    var product: CubbyEntity

    nonisolated static var parameterSummary: some ParameterSummary {
        Summary("Where is \(\.$product)")
    }

    func perform() async throws -> some ProvidesDialog {
        guard product.kind == .product else { throw IntentContext.Failure.notFound("product") }
        let client = try await IntentContext.client()
        guard let row = try await client.row(EntityCatalog[.product], id: product.id) else {
            throw IntentContext.Failure.notFound("product called \(product.title)")
        }
        RecentEntities.record(row.id)
        return .result(dialog: "\(Self.placementDescription(for: row))")
    }

    static func placementDescription(for row: EntityRow) -> String {
        guard let value = row.raw["fields"]?["primaryPlacement"], let envelope = FieldEnvelope(value) else {
            return "Location for \(row.title) is unavailable."
        }
        switch envelope.result {
        case .missing, .unsupported:
            return "Location for \(row.title) is unavailable."
        case .live(let decision), .cached(let decision, _, _):
            switch decision.outcome {
            case .empty(.unsupported):
                return "Location for \(row.title) is unavailable."
            case .empty:
                return "\(row.title) isn't stocked anywhere."
            case .value:
                guard let path = row.raw.pathValue("primaryPlacement.path")?.stringValue else {
                    return "Location for \(row.title) is unavailable."
                }
                return "\(row.title) is in \(path)."
            case .unsupported:
                return "Location for \(row.title) is unavailable."
            }
        }
    }
}

/// Opens any entity in the app.
struct OpenEntityIntent: AppIntent {
    static let title: LocalizedStringResource = "Open in Cubby"
    static let description = IntentDescription(
        "Opens a product, location, recipe, or anything else in Cubby.")
    static let supportedModes: IntentModes = .foreground(.immediate)

    @Parameter(title: "Item")
    var entity: CubbyEntity

    nonisolated static var parameterSummary: some ParameterSummary {
        Summary("Open \(\.$entity)")
    }

    func perform() async throws -> some IntentResult {
        RecentEntities.record(entity.id)
        await IntentContext.open(entity.link)
        return .result()
    }
}

/// Scans one code at a location without opening the app: the same server call as Capture.
struct ScanCodeIntent: AppIntent {
    static let title: LocalizedStringResource = "Scan Into Location"
    static let description = IntentDescription("Records a barcode, ISBN, or product label at a location.")
    static let supportedModes: IntentModes = .background

    @Parameter(title: "Code")
    var code: String

    @Parameter(title: "Location", query: LocationIntentQuery())
    var location: CubbyEntity

    nonisolated static var parameterSummary: some ParameterSummary {
        Summary("Scan \(\.$code) into \(\.$location)")
    }

    func perform() async throws -> some ProvidesDialog {
        guard location.kind == .location else {
            return .result(dialog: "\(location.title) is not a location.")
        }
        let client = try await IntentContext.client()
        // The server classifies the code; its validation message is the dialog for a bad one.
        let result: ScanAtLocationOut
        do {
            result = try await client.scan(raw: code, at: LocationCode(location.id))
        } catch let error as CubbyAPIError where error.status == 400 {
            return .result(dialog: "\(error.detail?.message ?? "That code could not be read.")")
        }
        RecentEntities.record(location.id)
        let dialog: IntentDialog
        switch result.outcome {
        case .added: dialog = "Added \(result.product.name) to \(location.title)."
        case .confirmed: dialog = "\(result.product.name) is already in \(location.title)."
        case .queued: dialog = "\(result.product.name) is stocked elsewhere; open Cubby to move it."
        case .unrecognized(let raw):
            throw UnsupportedNativeResponse(context: "Scan outcome", raw: .string(raw))
        }
        return .result(dialog: dialog)
    }
}

/// Resolves a scanned or spoken code the same way Search's field does: a Cubby label or barcode
/// opens directly, several matches or an unrecognized code fall through to Search with the code
/// prefilled rather than guessing.
struct LookUpCodeIntent: AppIntent {
    static let title: LocalizedStringResource = "Look Up a Code"
    static let description = IntentDescription(
        "Resolves a barcode, ISBN, or Cubby label and opens what it finds.")
    static let supportedModes: IntentModes = .foreground(.immediate)

    @Parameter(title: "Code")
    var code: String

    nonisolated static var parameterSummary: some ParameterSummary {
        Summary("Look up \(\.$code)")
    }

    func perform() async throws -> some IntentResult {
        let client = try await IntentContext.client()
        let outcome = try await CodeLookup(service: client).resolve(code)
        switch outcome {
        case .link(let link):
            await IntentContext.open(link)
        case .products(let rows, _) where rows.count == 1:
            let row = rows[0]
            RecentEntities.record(row.id)
            await IntentContext.open(.entity(.product, id: row.id))
        case .products, .unknownCode, .text:
            await IntentContext.openSearch(prefilling: code)
        }
        return .result()
    }
}

struct CookRecipeIntent: AppIntent {
    static let title: LocalizedStringResource = "Cook a Recipe"
    static let description = IntentDescription(
        "Opens a recipe's cooking steps at the last position on this device.")
    static let supportedModes: IntentModes = .foreground(.immediate)

    @Parameter(title: "Recipe", query: RecipeIntentQuery())
    var recipe: CubbyEntity

    nonisolated static var parameterSummary: some ParameterSummary {
        Summary("Cook \(\.$recipe)")
    }

    func perform() async throws -> some IntentResult {
        guard recipe.kind == .recipe else { throw IntentContext.Failure.notFound("recipe") }
        let recipeID = recipe.id
        try await MainActor.run {
            guard let model = AppModel.active else { throw IntentContext.Failure.signedOut }
            model.navigator.open(.entity(.recipe, id: recipeID))
            model.recipeCooking.pending = .init(recipeID: recipeID)
        }
        RecentEntities.record(recipeID)
        return .result()
    }
}

#if os(iOS)
    struct OpenWardrobeIntent: AppIntent {
        static let title: LocalizedStringResource = "Open Wardrobe"
        static let description = IntentDescription("Opens your Wardrobe in Cubby.")
        static let supportedModes: IntentModes = .foreground(.immediate)

        func perform() async throws -> some IntentResult {
            try await MainActor.run {
                guard let model = AppModel.active else { throw IntentContext.Failure.signedOut }
                model.navigator.open(.wardrobe)
            }
            return .result()
        }
    }
#endif

nonisolated struct CubbyShortcuts: AppShortcutsProvider {
    static let shortcutTileColor: ShortcutTileColor = .navy

    /// Phrases Siri must not route here: "where is my phone" is Find My, not a product lookup.
    static var negativePhrases: NegativeAppShortcutPhrases {
        NegativeAppShortcutPhrases(phrases: [
            "Where is my phone", "Where is my iPhone", "Find my iPhone", "Find my phone",
        ])
    }

    // `systemImageName` is `_const String` (App Intents extracts shortcuts at build time), so these
    // stay SF Symbol literals: the one place outside `CubbyIcon` (the icon lint skips the label).
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: WhereIsProductIntent(),
            // A phrase may only embed AppEntity/AppEnum parameters, so the product name is asked for.
            phrases: [
                "Where is something in \(.applicationName)",
                "Ask \(.applicationName) where something is",
            ],
            shortTitle: "Where is",
            systemImageName: "location.magnifyingglass"
        )
        AppShortcut(
            intent: FindEntityIntent(),
            phrases: ["Find something in \(.applicationName)", "Search \(.applicationName)"],
            shortTitle: "Find",
            systemImageName: "magnifyingglass"
        )
        AppShortcut(
            intent: CountIntent(),
            phrases: [
                "Count here in \(.applicationName)", "Walk the shelf in \(.applicationName)",
                "Start a recount in \(.applicationName)",
            ],
            shortTitle: "Count here",
            systemImageName: "checklist"
        )
        AppShortcut(
            intent: LogMealIntent(),
            phrases: ["Log a meal in \(.applicationName)", "Log \(\.$recipe) in \(.applicationName)"],
            shortTitle: "Log meal",
            systemImageName: "fork.knife"
        )
        AppShortcut(
            intent: AddTaskIntent(),
            phrases: ["Add a task in \(.applicationName)"],
            shortTitle: "Add task",
            systemImageName: "checklist.unchecked"
        )
        AppShortcut(
            intent: LogHarvestIntent(),
            phrases: [
                "Record a harvest in \(.applicationName)",
                "Record a harvest from \(\.$planting) in \(.applicationName)",
            ],
            shortTitle: "Harvest",
            systemImageName: "basket"
        )
        AppShortcut(
            intent: ScanCodeIntent(),
            phrases: ["Scan into \(.applicationName)"],
            shortTitle: "Scan",
            systemImageName: "barcode.viewfinder"
        )
        AppShortcut(
            intent: LookUpCodeIntent(),
            phrases: ["Look up a code in \(.applicationName)"],
            shortTitle: "Look up",
            systemImageName: "number.square"
        )
        AppShortcut(
            intent: CookRecipeIntent(),
            phrases: ["Cook a recipe in \(.applicationName)"],
            shortTitle: "Cook",
            systemImageName: "frying.pan"
        )
        #if os(iOS)
            AppShortcut(
                intent: OpenWardrobeIntent(),
                phrases: ["Open my wardrobe in \(.applicationName)"],
                shortTitle: "Wardrobe",
                systemImageName: "tshirt.fill"
            )
        #endif
    }
}

/// Reads the same assessment as the detail checklist. Opening a shortcut never grants write access.
struct RecordQualityIntent: AppIntent {
    static let title: LocalizedStringResource = "Check Record Quality"
    static let description = IntentDescription("Read a Cubby record’s completeness and outstanding checks.")
    static let supportedModes: IntentModes = .background
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Record")
    var record: CubbyEntity

    func perform() async throws -> some ProvidesDialog {
        let client = try await IntentContext.client()
        let explanation = try await client.fieldExplanation(
            subject: EntityRef(entity: record.kind, id: record.id), field: "dataQuality")
        guard let quality = explanation.qualityBreakdown else {
            return .result(dialog: "No assessment for \(record.title).")
        }
        let gaps = quality.checks.filter { $0.state == .gap }
        var parts = [record.title]
        if let score = quality.score {
            parts.append("\(score)/100 · \(quality.passed) of \(quality.passed + quality.missing)")
        } else {
            parts.append(quality.exempt > 0 ? "All exempt" : "Not assessed")
        }
        if quality.exempt > 0 { parts.append("\(quality.exempt) exempt") }
        if quality.status == .defect { parts.append("Problem") }
        parts.append(contentsOf: gaps.prefix(3).map(\.label))
        if gaps.count > 3 { parts.append("\(gaps.count - 3) more checks") }
        return .result(dialog: "\(parts.joined(separator: ". "))")
    }
}

/// Hand off to the signed-in review surface before starting any model turn.
struct OpenRecordPiIntent: AppIntent {
    static let title: LocalizedStringResource = "Open a Record in Cubby Pi"
    static let description = IntentDescription("Choose a record and open Work to ask Pi about it.")
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Record")
    var record: CubbyEntity

    func perform() async throws -> some OpensIntent {
        let client = try await IntentContext.client()
        let url = await client.baseURL.appending(path: "work").appending(
            queryItems: [URLQueryItem(name: "piRecord", value: record.id)])
        return .result(opensIntent: OpenURLIntent(url))
    }
}

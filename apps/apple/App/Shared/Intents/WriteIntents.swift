import AppIntents
import CubbyAppCore
import CubbyKit
import Foundation

// Write intents run through the same generic `entity.mutate` create the app's editors call, so the
// server's create schema is the validation. Each asks for confirmation before it writes; Count
// never writes and only opens the guarded recount. Send Message to Cubby is the exception: it runs
// unattended from a Messages automation, so it never asks and never speaks.

/// Planting parameters stay constrained even when a saved Shortcut is edited.
nonisolated struct PlantingIntentQuery: EntityStringQuery {
    func entities(for identifiers: [String]) async throws -> [CubbyEntity] {
        let plantings = identifiers.filter { EntityCatalog.descriptor(forShortcode: $0)?.key == .planting }
        return try await CubbyEntityQuery().entities(for: plantings)
    }

    func entities(matching string: String) async throws -> [CubbyEntity] {
        let client = try await IntentContext.client()
        return try await client.search(string, kinds: [.planting], limit: 10).compactMap(
            CubbyEntity.init(hit:))
    }

    func suggestedEntities() async throws -> [CubbyEntity] {
        try await entities(for: RecentEntities.ids())
    }
}

/// Logs today's meal: a recipe at its written scale, a name, or both.
struct LogMealIntent: AppIntent {
    static let title: LocalizedStringResource = "Log a Meal"
    static let description = IntentDescription("Logs a meal for today, from a recipe or a name.")
    static let supportedModes: IntentModes = .background

    @Parameter(title: "Recipe", query: RecipeIntentQuery())
    var recipe: CubbyEntity?

    @Parameter(title: "Name")
    var name: String?

    nonisolated static var parameterSummary: some ParameterSummary {
        Summary("Log \(\.$recipe) as a meal") {
            \.$name
        }
    }

    func perform() async throws -> some ProvidesDialog {
        if let recipe, recipe.kind != .recipe {
            throw $recipe.needsValueError("Choose a recipe instead of \(recipe.title).")
        }
        let trimmed = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        let mealName = trimmed?.isEmpty == false ? trimmed : nil
        guard recipe != nil || mealName != nil else {
            throw $recipe.needsValueError("Which recipe did you eat?")
        }
        let client = try await IntentContext.client()
        let label = mealName ?? recipe?.title ?? ""
        try await requestConfirmation(actionName: .log, dialog: "Log \(label) as today's meal?")
        let body = Self.body(recipeID: recipe?.id, name: mealName, day: HouseholdDay.string(for: .now))
        _ = try await client.create(EntityCatalog[.meal], body: body)
        if let recipe { RecentEntities.record(recipe.id) }
        return .result(dialog: "Logged \(label) for today.")
    }

    static func body(recipeID: String?, name: String?, day: String) -> [String: JSONValue] {
        var body: [String: JSONValue] = ["date": .string(day)]
        if let name { body["name"] = .string(name) }
        if let recipeID {
            body["recipes"] = [["recipeId": .string(recipeID), "scale": 1]]
        }
        return body
    }
}

/// Adds a task, optionally due on a day.
struct AddTaskIntent: AppIntent {
    static let title: LocalizedStringResource = "Add a Task"
    static let description = IntentDescription("Adds a task to Cubby, optionally with a due date.")
    static let supportedModes: IntentModes = .background

    @Parameter(title: "Task")
    var name: String

    @Parameter(title: "Due", kind: .date)
    var due: Date?

    nonisolated static var parameterSummary: some ParameterSummary {
        Summary("Add \(\.$name) to Cubby") {
            \.$due
        }
    }

    func perform() async throws -> some ProvidesDialog {
        let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { throw $name.needsValueError("What's the task?") }
        let client = try await IntentContext.client()
        try await requestConfirmation(actionName: .add, dialog: "Add the task \(title)?")
        let body = Self.body(name: title, dueDay: due.map { HouseholdDay.string(for: $0) })
        _ = try await client.create(EntityCatalog[.task], body: body)
        return .result(dialog: "Added \(title).")
    }

    static func body(name: String, dueDay: String?) -> [String: JSONValue] {
        var body: [String: JSONValue] = ["name": .string(name)]
        if let dueDay { body["due"] = ["start": .string(dueDay), "end": .null] }
        return body
    }
}

/// Records a harvest from one planting as today's garden entry at the planting's location.
struct LogHarvestIntent: AppIntent {
    static let title: LocalizedStringResource = "Record a Harvest"
    static let description = IntentDescription("Records what you picked from a planting today.")
    static let supportedModes: IntentModes = .background

    @Parameter(title: "Planting", query: PlantingIntentQuery())
    var planting: CubbyEntity

    @Parameter(title: "Amount")
    var amount: String

    nonisolated static var parameterSummary: some ParameterSummary {
        Summary("Record \(\.$amount) harvested from \(\.$planting)")
    }

    func perform() async throws -> some ProvidesDialog {
        guard planting.kind == .planting else {
            throw $planting.needsValueError("Choose a planting instead of \(planting.title).")
        }
        let harvested = amount.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !harvested.isEmpty else { throw $amount.needsValueError("How much did you harvest?") }
        let client = try await IntentContext.client()
        guard let row = try await client.row(EntityCatalog[.planting], id: planting.id) else {
            throw IntentContext.Failure.notFound("planting called \(planting.title)")
        }
        guard
            let body = Self.body(
                planting: row, amount: harvested, day: HouseholdDay.string(for: .now))
        else {
            return .result(dialog: "\(row.title) has no location; open Cubby to place it first.")
        }
        try await requestConfirmation(
            actionName: .log, dialog: "Record \(harvested) harvested from \(row.title)?")
        _ = try await client.create(EntityCatalog[.gardenEntry], body: body)
        RecentEntities.record(row.id)
        return .result(dialog: "Recorded \(harvested) from \(row.title).")
    }

    /// `nil` when the planting has no location: a garden entry requires one.
    static func body(planting row: EntityRow, amount: String, day: String) -> [String: JSONValue]? {
        guard let location = row.raw["locationId"]?.stringValue, !location.isEmpty else { return nil }
        return [
            "kind": "harvest",
            "locationId": .string(location),
            "plantingIds": [.string(row.id)],
            "observedOn": .string(day),
            "harvestAmount": .string(amount),
        ]
    }
}

/// Resolves any Location, including ones without stock, while preserving ambiguous matches
/// for Shortcuts to disambiguate. Saved parameters are constrained by kind too.
nonisolated struct LocationIntentQuery: EntityStringQuery {
    func entities(for identifiers: [String]) async throws -> [CubbyEntity] {
        let locations = identifiers.filter { EntityCatalog.descriptor(forShortcode: $0)?.key == .location }
        return try await CubbyEntityQuery().entities(for: locations)
    }

    func entities(matching string: String) async throws -> [CubbyEntity] {
        let client = try await IntentContext.client()
        return try await client.search(string, kinds: [.location], limit: 10).compactMap(
            CubbyEntity.init(hit:))
    }

    func suggestedEntities() async throws -> [CubbyEntity] {
        try await entities(for: RecentEntities.ids())
    }
}

/// Opens Camera's Count mode on the guarded recount, optionally scoped to a location. It never
/// writes: every count is staged and committed by the member in the app.
struct CountIntent: AppIntent {
    static let title: LocalizedStringResource = "Count Here"
    static let description = IntentDescription("Opens a recount of every stocked bin under a location.")
    static let supportedModes: IntentModes = .foreground(.immediate)

    @Parameter(
        title: "Location", requestDisambiguationDialog: "Which location would you like to count?",
        query: LocationIntentQuery())
    var location: CubbyEntity?

    nonisolated static var parameterSummary: some ParameterSummary {
        Summary("Count \(\.$location)")
    }

    func perform() async throws -> some IntentResult {
        // A connected Shortcut can still supply another kind despite the location-only query.
        // Only an omitted value may select the household-wide scope.
        if let location, location.kind != .location {
            throw $location.needsValueError("Choose a location to count instead of \(location.title).")
        }
        if let location { RecentEntities.record(location.id) }
        await IntentContext.open(link)
        return .result()
    }

    /// Camera's guarded recount: it resumes that location's saved walk and writes nothing until a
    /// bin is finished.
    var link: CubbyLink { .camera(mode: .count, locationId: location.map { LocationCode($0.id) }) }
}

/// Forwards one received text from a Shortcuts "When I get a message" automation. The filter runs
/// on this iPhone first: verification codes, texts that match no cue, and texts from people without
/// a tracking number or receipt link never leave it. Deliberately absent from `CubbyShortcuts`.
struct IngestMessageIntent: AppIntent {
    static let title: LocalizedStringResource = "Send Message to Cubby"
    static let description = IntentDescription(
        "Sends a delivery text or Toast receipt link to Cubby. Verification codes and texts from people stay on this iPhone."
    )
    static let supportedModes: IntentModes = .background

    @Parameter(title: "Sender")
    var sender: String?

    @Parameter(title: "Message")
    var message: String

    nonisolated static var parameterSummary: some ParameterSummary {
        Summary("Send \(\.$message) to Cubby") {
            \.$sender
        }
    }

    /// The outcome as one word (`recorded`, `ignored`, `queued`, `skipped:<reason>`…) so an
    /// automation can branch on it without a dialog.
    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        // Stamped once: a queued retry sends the same instant, so the server dedupes it.
        let receivedAt = Date.now
        let senderValue = sender ?? ""
        if case .drop(let reason) = MessageIntakeRulesStore.filter().evaluate(
            sender: senderValue, content: message)
        {
            return .result(value: "skipped:\(reason.rawValue)")
        }
        do {
            let client = try await IntentContext.client()
            let outcome = try await client.forwardMessage(
                sender: senderValue, content: message, receivedAt: receivedAt)
            return .result(value: outcome.status.rawValue)
        } catch {
            // Offline, server trouble or signed out: keep it for the app to send later.
            // A 400 or 401 is final; sending it again cannot succeed.
            guard PendingMessageIntakeStore.disposition(for: error) == .retryLater else {
                return .result(value: "rejected")
            }
            try await PendingMessageIntakeStore.shared?.enqueue(
                PendingMessageIntake(
                    sender: senderValue, content: message, receivedAt: receivedAt, enqueuedAt: receivedAt))
            return .result(value: "queued")
        }
    }
}

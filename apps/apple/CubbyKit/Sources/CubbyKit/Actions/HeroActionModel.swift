import Foundation
import Observation

/// Screen state for one hero action: the form values, the server's preview of what the action
/// will do, and the confirm-then-run step. The runner owns what each verb means and the server
/// owns the defaults and warnings; this only renders the server's answer and decides when it is
/// safe to submit.
@MainActor @Observable
public final class HeroActionModel: Identifiable {
    public let id = UUID()
    public let plan: HeroActionPlan
    public let entity: EntityKey
    public let row: EntityRow
    /// The tapped collection row a row-scoped action acts on (`$item.id`); nil for a hero verb.
    public let itemID: String?
    private let runner: HeroActionRunner

    public private(set) var values: [String: JSONValue]
    public private(set) var preview: HeroActionPreview?
    public private(set) var previewError: String?
    public private(set) var isRunning = false
    public private(set) var errorMessage: String?
    /// The running submission (tests await it).
    @ObservationIgnored private(set) var submission: Task<Void, Never>?
    /// The (normalized) values the current `preview` was computed for. A preview is only the
    /// answer to the form as it stood then; it never vouches for later edits.
    private var previewValues: [String: JSONValue]?
    @ObservationIgnored private var previewGeneration = 0
    /// Keys the person has set. A server default only fills a key that is not in here.
    private var edited: Set<String> = []

    public init(
        plan: HeroActionPlan, entity: EntityKey, row: EntityRow, itemID: String? = nil,
        runner: HeroActionRunner, now: Date = Date()
    ) {
        self.plan = plan
        self.entity = entity
        self.row = row
        self.itemID = itemID
        self.runner = runner
        var seed = HeroActionRunner.defaults(for: plan.fields, now: now)
        // A field picker or editor starts on the row's current value; a preset value seeds nothing.
        switch plan.kind {
        case .setField(let field, nil), .editField(let field):
            if let current = row.raw[field] { seed[field] = current }
        default: break
        }
        values = seed
    }

    /// The one way the form changes: marks the key as the person's own, so a later server default
    /// never overwrites it (and an edit back to the seed value still counts as an edit).
    public func setValue(_ key: String, _ value: JSONValue) {
        edited.insert(key)
        values[key] = value
    }

    /// Whether the person has set any field; server defaults and seeds do not count.
    public var hasEdits: Bool { !edited.isEmpty }

    /// Show a shelf picker only when the preview supplies choices.
    public var visibleFields: [HeroActionField] {
        plan.fields.filter { field in
            if field.kind == .shelf && shelfOptions.isEmpty { return false }
            guard let gate = field.showWhen else { return true }
            return values[gate]?.boolValue == true
        }
    }

    private var normalizedValues: [String: JSONValue] {
        HeroActionRunner.normalizedValues(plan.fields, values: values)
    }

    /// The preview, only while it still describes the form as it stands.
    private var currentPreview: HeroActionPreview? {
        previewValues == normalizedValues ? preview : nil
    }

    /// Choices for a `shelf` field come from the server's preview, never a guess.
    public var shelfOptions: [LabeledOption] {
        guard case .discard(let preview)? = preview else { return [] }
        return preview.shelves.map { shelf in
            LabeledOption(
                value: shelf.id.rawValue,
                label:
                    "\(shelf.location.name) — \(ValueFormat.amount(unit: shelf.amount.unit, value: shelf.amount.value))"
            )
        }
    }

    /// The server's advisory line (a warning or a blocked delete), if any, for the current form.
    public var advisory: (message: String, isDestructive: Bool)? {
        switch currentPreview {
        case .discard(let preview)?:
            return preview.warning.map { ($0.message, $0.tone == .destructive) }
        case .addToInventory(let preview)?:
            guard let kit = preview.kitWarning else { return nil }
            return (
                "Its parts hold \(ValueFormat.count(kit.accounted, maxFractionDigits: 6)) of the \(ValueFormat.count(kit.expected, maxFractionDigits: 6)) you bought. "
                    + "Adding one here counts a unit you don't own unless you have another still assembled or sealed.",
                true
            )
        case .deleteImpact(let impact)?:
            let blocked = impact.groups.contains {
                $0.direction == .incoming && $0.disposition?.effect == .block
            }
            return blocked ? ("Delete is blocked by connected records.", true) : nil
        case nil:
            return nil
        }
    }

    /// Stock already at the chosen location: the add sums into that row.
    public var existingStock: String? {
        guard case .addToInventory(let preview)? = currentPreview,
            let existing = preview.existingAtLocationLabel
        else { return nil }
        return "already \(existing) here — adds to that row"
    }

    /// Whether Submit is enabled: required fields filled, and the preview (if the verb has one)
    /// answers the form exactly as it stands with no unanswered server question (several shelves,
    /// none chosen). A stale, failed, or missing preview keeps Submit off.
    public var canSubmit: Bool {
        guard !isRunning else { return false }
        if case .editField(let field) = plan.kind { return Self.isFilled(values[field]) }
        if case .setField(let field, nil) = plan.kind { return Self.isFilled(values[field]) }
        guard case .operation(let operation) = plan.kind else { return true }
        if operation.preview != nil {
            guard let current = currentPreview else { return false }
            if case .discard(let discard) = current, discard.needsShelfChoice { return false }
        }
        return (try? HeroActionRunner.resolvedValues(operation.fields, values: values)) != nil
    }

    /// A single-field edit has something to send: an amount needs a positive value and a unit.
    private static func isFilled(_ value: JSONValue?) -> Bool {
        switch value {
        case nil, .null?: return false
        case .string(let text)?: return !text.trimmingCharacters(in: .whitespaces).isEmpty
        case .object(let fields)? where fields["value"] != nil:
            return (fields["value"]?.doubleValue ?? 0) > 0
                && !(fields["unit"]?.stringValue ?? "").trimmingCharacters(in: .whitespaces).isEmpty
        default: return true
        }
    }

    public func refreshPreview() async {
        previewGeneration += 1
        let generation = previewGeneration
        let requested = normalizedValues
        do {
            let answer = try await runner.preview(
                plan, on: entity, rowID: row.id, itemID: itemID, values: requested)
            guard generation == previewGeneration, !Task.isCancelled, requested == normalizedValues else {
                return
            }
            preview = answer
            previewValues = requested
            previewError = nil
            if let answer { applyServerDefaults(from: answer) }
        } catch {
            guard generation == previewGeneration, !Task.isCancelled, requested == normalizedValues else {
                return
            }
            // Never leave a previous answer standing for a form it was not computed for.
            preview = nil
            previewValues = nil
            previewError = error.userMessage
        }
    }

    /// The server owns the defaults: seed the shelf and the proposed quantity/amount the first
    /// time they are known, but only where the person has not already chosen something.
    private func applyServerDefaults(from preview: HeroActionPreview) {
        func untouched(_ key: String) -> Bool { !edited.contains(key) }
        switch preview {
        case .discard(let discard):
            if let shelf = discard.selectedShelf, untouched("inventoryEntryId") {
                values["inventoryEntryId"] = .string(shelf.id.rawValue)
            }
            if untouched("quantity") { values["quantity"] = .number(discard.defaultQuantity) }
        case .addToInventory(let add):
            if untouched("amount") {
                values["amount"] = [
                    "value": .number(add.defaultAmount.value), "unit": .string(add.defaultAmount.unit),
                ]
            }
        case .deleteImpact:
            break
        }
    }

    /// Starts the action. `isRunning` flips synchronously, before the work is scheduled, so a
    /// second tap in the same run-loop turn cannot start a second request. `confirmed` must come
    /// from the person tapping the confirmation button.
    public func submit(
        confirmed: Bool, onFinished: @escaping @MainActor (HeroActionOutcome) -> Void
    ) {
        guard canSubmit else { return }
        isRunning = true
        errorMessage = nil
        submission = Task {
            defer { isRunning = false }
            do {
                let outcome = try await runner.perform(
                    plan, on: entity, row: row, itemID: itemID, values: values, confirmed: confirmed)
                onFinished(outcome)
            } catch {
                errorMessage = error.userMessage
            }
        }
    }
}

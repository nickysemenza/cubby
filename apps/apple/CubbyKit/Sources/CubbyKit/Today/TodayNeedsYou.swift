import Foundation

/// One row of the server-owned Today report (`today.needsYou`): its order, wording, effect lines
/// and offered actions are the server's.
public typealias TodayRow = OutputTodayNeedsYouPageRowsItem
/// A Today row kind; the filter menu's values.
public typealias TodayKind = SharedTodayKind

extension TodayKind {
    public var label: String {
        switch self {
        case .overdueTask: "Overdue tasks"
        case .agingEvidence: "Waiting"
        case .booking: "Booking"
        case .statementMatch: "Statement match"
        case .transferPair: "Transfers"
        case .productMerge: "Same product?"
        case .duplicateClaim: "Duplicates"
        case .suggestion: "Suggestions"
        case .memberHold: "Your call"
        case .shelfTriage: "Shelf triage"
        case .unrecognized(let raw): raw
        }
    }

    public var symbol: String {
        switch self {
        case .overdueTask: "checklist"
        case .agingEvidence: "hourglass"
        case .booking: "receipt"
        case .statementMatch: "building.columns"
        case .transferPair: "arrow.left.arrow.right"
        case .productMerge: "arrow.triangle.merge"
        case .duplicateClaim: "doc.on.doc"
        case .suggestion: "sparkles"
        case .memberHold: "hand.raised"
        case .shelfTriage: "shippingbox"
        case .unrecognized: "questionmark.circle"
        }
    }

    /// Money and identity reviews: the member confirms a validated draft in the kind's own
    /// editor, so these never take a one-tap write whatever a row lists.
    var opensEditorOnly: Bool {
        switch self {
        case .booking, .statementMatch, .transferPair, .productMerge, .duplicateClaim: true
        case .overdueTask, .agingEvidence, .suggestion, .memberHold, .shelfTriage, .unrecognized: false
        }
    }

    /// Kinds whose review surface exists only on web; their rows hand off to `open`.
    var reviewsOnWeb: Bool {
        switch self {
        case .booking, .statementMatch, .transferPair, .productMerge, .duplicateClaim, .shelfTriage: true
        case .overdueTask, .agingEvidence, .suggestion, .memberHold, .unrecognized: false
        }
    }
}

/// An existing write a Today row runs in one tap.
public enum TodayRowWrite: Hashable, Sendable {
    /// `suggestion.review`, applying the record's pending field Suggestion.
    case acceptSuggestion(id: String, fingerprint: String, entity: EntityKey, recordID: String)
    /// `suggestion.review`, recording the miss without changing the record.
    case dismissSuggestion(id: String)
    /// The declared task `complete` action.
    case completeTask(id: String)
}

/// Where a Today row opens.
public enum TodayRowDestination: Hashable, Sendable {
    case record(EntityKey, id: String)
    /// The server's `open` route on web: path, search parameters and fragment.
    case web(path: String, query: [String: String], fragment: String?)
}

/// What one Today row offers natively, read from the server's `actions`, `source` and `open`.
/// An unrecognized kind, action or source offers no write.
public struct TodayRowPlan: Hashable, Sendable {
    public let kind: TodayKind
    public let accept: TodayRowWrite?
    public let dismiss: TodayRowWrite?
    public let destination: TodayRowDestination?
    /// The server offered `edit`: the destination is an editor, not only the record.
    public let edits: Bool

    public init(_ row: TodayRow) {
        let kind = TodayKind(rawValue: row.kind.rawValue)
        let subject = row.subject.flatMap { subject in
            EntityKey(rawValue: subject.entity).map { (key: $0, id: subject.id) }
        }
        var accept: TodayRowWrite?
        var dismiss: TodayRowWrite?
        if !kind.opensEditorOnly {
            switch row.source {
            case .value1(let source):
                if row.actions.contains(.accept), let subject {
                    accept = .acceptSuggestion(
                        id: source.suggestionId, fingerprint: source.fingerprint,
                        entity: subject.key, recordID: subject.id)
                }
                if row.actions.contains(.reject) { dismiss = .dismissSuggestion(id: source.suggestionId) }
            case .value2(let source):
                if row.actions.contains(.accept) { accept = .completeTask(id: source.taskId) }
            default:
                break
            }
        }
        self.kind = kind
        self.accept = accept
        self.dismiss = dismiss
        edits = row.actions.contains(.edit)
        let web = row.open.map { open in
            TodayRowDestination.web(
                path: open.to, query: (open.search ?? [:]).mapValues(Self.searchValue), fragment: open.hash)
        }
        if kind.reviewsOnWeb {
            destination = web
        } else if let subject {
            destination = .record(subject.key, id: subject.id)
        } else {
            destination = web
        }
    }

    /// The accept control's wording: the task action's declared label, else Accept.
    public var acceptLabel: String {
        if case .completeTask = accept, let plan = HeroActionRunner.plan(for: .complete, on: .task) {
            return plan.label
        }
        return "Accept"
    }

    /// One web search value as the router writes it: a plain string, quoted when it would
    /// otherwise read back as another JSON type, and JSON for everything else.
    static func searchValue(_ value: JSONValue) -> String {
        let json = { (value: JSONValue) -> String in
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            return (try? encoder.encode(value)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
        }
        guard let string = value.stringValue else { return json(value) }
        let readsAsJSON =
            (try? JSONSerialization.jsonObject(with: Data(string.utf8), options: [.fragmentsAllowed])) != nil
        return readsAsJSON ? json(value) : string
    }
}

/// A Today accept whose Suggestion is no longer pending as listed; the report is stale.
public struct TodaySuggestionUnavailable: Error, LocalizedError, Sendable {
    public var errorDescription: String? {
        "This Suggestion is no longer pending. Today has been refreshed; open the record to review it."
    }
}

extension CubbyClient {
    /// One page of the Today report, optionally narrowed to one kind.
    public func todayNeedsYou(
        kind: TodayKind? = nil, cursor: String? = nil, limit: Int? = nil
    ) async throws -> OutputTodayNeedsYouPage {
        let kinds = kind.map { [InputSharedTodayKind(rawValue: $0.rawValue)] }
        return try await native_today_needsYou(body: .init(kind: kinds, cursor: cursor, limit: limit))
    }

    /// Runs a Today row's write through its existing operation and returns the entity kinds it
    /// changed. Accepting reads the record's pending Suggestion first and applies it only when
    /// its fingerprint is still the one the report listed, so the write is the effect the row
    /// showed.
    public func perform(_ write: TodayRowWrite) async throws -> Set<EntityKey> {
        switch write {
        case .acceptSuggestion(let id, let fingerprint, let entity, let recordID):
            let pending = try await pendingFieldSuggestions(entity: entity, id: recordID)
            guard let suggestion = pending.first(where: { $0.suggestionID == id }), suggestion.canAccept,
                suggestion.fingerprint == fingerprint
            else { throw TodaySuggestionUnavailable() }
            try await review(suggestion, accept: true)
            return [entity]
        case .dismissSuggestion(let id):
            _ = try await reviewSuggestion(
                SuggestionReviewInput(
                    operationId: UUID().uuidString, verdict: .wrong,
                    correction: .value1(SuggestionCorrectionFalse(present: .falseValue)),
                    reason: .value(nil), evidence: .value(nil), intent: .history, suggestionId: id))
            return []
        case .completeTask(let id):
            guard let plan = HeroActionRunner.plan(for: .complete, on: .task) else {
                throw HeroActionError.unsupported(EntityHeroActionID.complete.rawValue)
            }
            let row = EntityRow(id: id, title: "", subtitle: nil, imageURL: nil, raw: .object([:]))
            _ = try await HeroActionRunner(client: self).perform(
                plan, on: .task, row: row, values: [:], confirmed: false)
            return [.task]
        }
    }
}

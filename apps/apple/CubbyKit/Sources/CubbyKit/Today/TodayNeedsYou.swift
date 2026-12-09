import Foundation

extension CubbyClient {
    /// One representative open question per Needs you cluster, oldest first, with exact counts.
    public func todayNeedsYou() async throws -> NeedsYouListResponse {
        try await native_machinery_needsYou(body: .init(summary: .trueValue))
    }

    /// One cluster's open questions, oldest first, a page at a time.
    public func needsYouCluster(
        _ clusterKey: String, limit: Int = 50, offset: Int = 0
    ) async throws -> NeedsYouListResponse {
        try await native_machinery_needsYou(
            body: .init(limit: limit, offset: offset, clusterKey: clusterKey))
    }

    /// Answers one question with one of its offered actions.
    public func decideNeedsYou(questionId: String, actionId: String) async throws
        -> MachineryDecideOutput
    {
        try await native_machinery_decide(body: .init(questionId: questionId, actionId: actionId))
    }

    /// Answers a cluster's open questions (or the selected `questionIds`) with one action. With
    /// `saveAsStandingRule`, a `classify_kind` answer also saves an active StandingRule.
    public func decideNeedsYouCluster(
        clusterKey: String,
        actionId: String,
        questionIds: [String]? = nil,
        saveAsStandingRule: Bool = false,
        ruleLabel: String? = nil
    ) async throws -> MachineryDecideClusterOutput {
        let label = ruleLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        return try await native_machinery_decideCluster(
            body: .init(
                clusterKey: clusterKey,
                actionId: actionId,
                questionIds: questionIds?.isEmpty == false ? questionIds : nil,
                saveAsStandingRule: saveAsStandingRule ? true : nil,
                ruleLabel: saveAsStandingRule && label?.isEmpty == false ? label : nil))
    }
}

/// One answer a Needs you question offers. Mapped from the generated action element by its
/// stable property names, so a regenerated (renumbered) shared schema never breaks callers.
public struct NeedsYouAction: Identifiable, Hashable, Sendable {
    public enum Kind: Hashable, Sendable {
        case mapAccount, mergeSame, keepDistinct, setPurchaser, classifyKind, approveRule, dismiss
        case other(String)

        public init(wire: String) {
            switch wire {
            case "map_account": self = .mapAccount
            case "merge_same": self = .mergeSame
            case "keep_distinct": self = .keepDistinct
            case "set_purchaser": self = .setPurchaser
            case "classify_kind": self = .classifyKind
            case "approve_rule": self = .approveRule
            case "dismiss": self = .dismiss
            default: self = .other(wire)
            }
        }
    }

    public let id: String
    public let kind: Kind
    public let label: String
    /// True when answering also stands as a rule for future records.
    public let standing: Bool

    public init(id: String, kind: Kind, label: String, standing: Bool) {
        self.id = id
        self.kind = kind
        self.label = label
        self.standing = standing
    }
}

/// Uniform reads over the `NeedsYouQuestion` discriminated union (ADR 0036).
extension NeedsYouQuestionWire {
    private var common: Common? {
        switch self {
        case .unmappedAccount(let q):
            Common(
                id: q.id, prompt: q.prompt, clusterKey: q.clusterKey, clusterCount: q.clusterCount,
                primaryRef: q.primaryRef, aiSuggestion: q.aiSuggestion,
                actions: q.actions.map {
                    NeedsYouAction(
                        id: $0.id, kind: .init(wire: $0.kind.rawValue), label: $0.label,
                        standing: $0.standing)
                })
        case .duplicateOrConflict(let q):
            Common(
                id: q.id, prompt: q.prompt, clusterKey: q.clusterKey, clusterCount: q.clusterCount,
                primaryRef: q.primaryRef, aiSuggestion: q.aiSuggestion,
                actions: q.actions.map {
                    NeedsYouAction(
                        id: $0.id, kind: .init(wire: $0.kind.rawValue), label: $0.label,
                        standing: $0.standing)
                })
        case .ambiguousPurchaser(let q):
            Common(
                id: q.id, prompt: q.prompt, clusterKey: q.clusterKey, clusterCount: q.clusterCount,
                primaryRef: q.primaryRef, aiSuggestion: q.aiSuggestion,
                actions: q.actions.map {
                    NeedsYouAction(
                        id: $0.id, kind: .init(wire: $0.kind.rawValue), label: $0.label,
                        standing: $0.standing)
                })
        case .triageDecision(let q):
            Common(
                id: q.id, prompt: q.prompt, clusterKey: q.clusterKey, clusterCount: q.clusterCount,
                primaryRef: q.primaryRef, aiSuggestion: q.aiSuggestion,
                actions: q.actions.map {
                    NeedsYouAction(
                        id: $0.id, kind: .init(wire: $0.kind.rawValue), label: $0.label,
                        standing: $0.standing)
                })
        case .unrecognized: nil
        }
    }

    private struct Common {
        let id: String
        let prompt: String
        let clusterKey: String
        let clusterCount: Int
        let primaryRef: NeedsYouEntityRef
        let aiSuggestion: NeedsYouAiSuggestion?
        let actions: [NeedsYouAction]
    }

    /// The question id; nil only for a kind this build does not know.
    public var id: String? { common?.id }

    public var prompt: String? { common?.prompt }

    public var clusterKey: String? { common?.clusterKey }

    public var clusterCount: Int { common?.clusterCount ?? 0 }

    public var primaryRef: NeedsYouEntityRef? { common?.primaryRef }

    /// The second compared record; only a duplicate or conflict carries one.
    public var secondaryRef: NeedsYouEntityRef? {
        if case .duplicateOrConflict(let question) = self { return question.secondaryRef }
        return nil
    }

    /// Every record compared against the primary: the multi-candidate list when the server sent
    /// one, else the single secondary record.
    public var candidateRefs: [NeedsYouEntityRef] {
        guard case .duplicateOrConflict(let question) = self else { return [] }
        if let candidates = question.candidateRefs, !candidates.isEmpty { return candidates }
        return question.secondaryRef.map { [$0] } ?? []
    }

    public var aiSuggestion: NeedsYouAiSuggestion? { common?.aiSuggestion }

    public var actions: [NeedsYouAction] { common?.actions ?? [] }

    public var isDuplicateOrConflict: Bool {
        if case .duplicateOrConflict = self { return true }
        return false
    }

    /// A short human name for the question's kind.
    public var kindLabel: String {
        switch self {
        case .unmappedAccount: "Unmapped account"
        case .duplicateOrConflict: "Duplicate or conflict"
        case .ambiguousPurchaser: "Who bought this"
        case .triageDecision: "Triage"
        case .unrecognized: "Question"
        }
    }

    /// The actions one answer can apply across the whole cluster: every action on one-record
    /// questions, only the uniform `keep_distinct` / `dismiss` on duplicate cards (merges stay
    /// per card), matching the server's `resolveClusterAction`.
    public var clusterActions: [NeedsYouAction] {
        switch self {
        case .unrecognized: []
        case .duplicateOrConflict:
            actions.filter { $0.kind == .keepDistinct || $0.kind == .dismiss }
        default: actions
        }
    }
}

extension NeedsYouEntityRef {
    /// The record's display name, when the server sent one.
    public var displayLabel: String? {
        guard let label = label.valueIfPresent ?? nil, !label.isEmpty else { return nil }
        return label
    }

    /// A short fact about the record ("$42.10 · Jan 3"), when the server sent one.
    public var displayFact: String? {
        guard let fact = fact.valueIfPresent ?? nil, !fact.isEmpty else { return nil }
        return fact
    }
}

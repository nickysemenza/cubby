import CubbyKitCore
import Foundation

/// The record domains a Needs you read can narrow to. The server filters each question by its
/// primary record before it groups, counts and pages.
public enum NeedsYouDomainFilter: String, Hashable, Sendable {
    case finance
}

/// A group answer that names no question. The server never picks questions itself.
public struct NeedsYouEmptySelectionError: LocalizedError {
    public init() {}
    public var errorDescription: String? { "Select at least one question to answer." }
}

extension CubbyClient {
    /// One representative open question per Needs you cluster, oldest first, with exact counts.
    /// `urgency` narrows the digest to alerts or missing facts; the band counts stay whole.
    public func todayNeedsYou(urgency: NeedsYouUrgency? = nil) async throws -> NeedsYouListResponse {
        try await native_machinery_needsYou(body: .init(urgency: urgency, summary: true))
    }

    /// One page of Work groups, with priority groups first.
    public func needsYouGroups(
        limit: Int, offset: Int, domain: NeedsYouDomainFilter? = nil
    ) async throws -> NeedsYouListResponse {
        try await native_machinery_needsYou(
            body: .init(limit: limit, offset: offset, domain: domain?.rawValue))
    }

    /// One cluster's open questions, alerts first then oldest first, a page at a time.
    public func needsYouCluster(
        _ clusterKey: String, limit: Int = 50, offset: Int = 0, urgency: NeedsYouUrgency? = nil,
        domain: NeedsYouDomainFilter? = nil
    ) async throws -> NeedsYouListResponse {
        try await native_machinery_needsYou(
            body: .init(
                limit: limit, offset: offset, clusterKey: clusterKey, urgency: urgency,
                domain: domain?.rawValue))
    }

    /// One record's open Needs you questions (`workQueue.forRecord`).
    public func recordNeedsYou(id: String) async throws -> [NeedsYouQuestionWire] {
        try await native_workQueue_forRecord(body: WorkQueueRecordInput(id: id)).items
    }

    /// Answers one question with one of its offered actions.
    public func decideNeedsYou(questionId: String, actionId: String) async throws
        -> MachineryDecideOutput
    {
        try await native_machinery_decide(body: .init(questionId: questionId, actionId: actionId))
    }

    /// Answers exactly `questionIds`, which must be open in the cluster and `domain`, with an
    /// action each one offers. The server skips any that no longer qualify.
    public func decideNeedsYouCluster(
        clusterKey: String,
        actionId: String,
        questionIds: [String],
        domain: NeedsYouDomainFilter? = nil
    ) async throws -> MachineryDecideClusterOutput {
        guard !questionIds.isEmpty else { throw NeedsYouEmptySelectionError() }
        return try await native_machinery_decideCluster(
            body: .init(
                clusterKey: clusterKey,
                actionId: actionId,
                questionIds: questionIds,
                domain: domain?.rawValue))
    }
}

/// One answer a Needs you question offers. Mapped from the generated action element by its
/// stable property names, so a regenerated (renumbered) shared schema never breaks callers.
public struct NeedsYouAction: Identifiable, Hashable, Sendable {
    public enum Kind: Hashable, Sendable {
        case mapAccount, mergeSame, keepDistinct, setPurchaser, classifyKind
        case acknowledgeAlert, uploadEvidence, repairChoice, confirmVendorSender, dismiss
        case other(String)

        public init(wire: String) {
            switch wire {
            case "map_account": self = .mapAccount
            case "merge_same": self = .mergeSame
            case "keep_distinct": self = .keepDistinct
            case "set_purchaser": self = .setPurchaser
            case "classify_kind": self = .classifyKind
            case "acknowledge_alert": self = .acknowledgeAlert
            case "upload_evidence": self = .uploadEvidence
            case "repair_choice": self = .repairChoice
            case "confirm_vendor_sender": self = .confirmVendorSender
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
}

/// Uniform reads over the `NeedsYouQuestion` discriminated union (ADR 0036).
extension NeedsYouQuestionWire {
    private var common: Common? {
        switch self {
        case .unmappedAccount(let q):
            Common(
                id: q.id, prompt: q.prompt, reason: q.reason, clusterKey: q.clusterKey,
                clusterCount: q.clusterCount,
                primaryRef: q.primaryRef, aiSuggestion: q.aiSuggestion, urgency: q.urgency,
                missingFact: q.missingFact, anomaly: q.anomaly,
                actions: q.actions.map {
                    NeedsYouAction(
                        id: $0.id, kind: .init(wire: $0.kind.rawValue), label: $0.label,
                        standing: $0.standing)
                })
        case .duplicateOrConflict(let q):
            Common(
                id: q.id, prompt: q.prompt, reason: q.reason, clusterKey: q.clusterKey,
                clusterCount: q.clusterCount,
                primaryRef: q.primaryRef, aiSuggestion: q.aiSuggestion, urgency: q.urgency,
                missingFact: q.missingFact, anomaly: q.anomaly,
                actions: q.actions.map {
                    NeedsYouAction(
                        id: $0.id, kind: .init(wire: $0.kind.rawValue), label: $0.label,
                        standing: $0.standing)
                })
        case .ambiguousPurchaser(let q):
            Common(
                id: q.id, prompt: q.prompt, reason: q.reason, clusterKey: q.clusterKey,
                clusterCount: q.clusterCount,
                primaryRef: q.primaryRef, aiSuggestion: q.aiSuggestion, urgency: q.urgency,
                missingFact: q.missingFact, anomaly: q.anomaly,
                actions: q.actions.map {
                    NeedsYouAction(
                        id: $0.id, kind: .init(wire: $0.kind.rawValue), label: $0.label,
                        standing: $0.standing)
                })
        case .triageDecision(let q):
            Common(
                id: q.id, prompt: q.prompt, reason: q.reason, clusterKey: q.clusterKey,
                clusterCount: q.clusterCount,
                primaryRef: q.primaryRef, aiSuggestion: q.aiSuggestion, urgency: q.urgency,
                missingFact: q.missingFact, anomaly: q.anomaly,
                actions: q.actions.map {
                    NeedsYouAction(
                        id: $0.id, kind: .init(wire: $0.kind.rawValue), label: $0.label,
                        standing: $0.standing)
                })
        case .worldAnomaly(let q):
            Common(
                id: q.id, prompt: q.prompt, reason: q.reason, clusterKey: q.clusterKey,
                clusterCount: q.clusterCount,
                primaryRef: q.primaryRef, aiSuggestion: q.aiSuggestion, urgency: q.urgency,
                missingFact: q.missingFact, anomaly: q.anomaly,
                actions: q.actions.map {
                    NeedsYouAction(
                        id: $0.id, kind: .init(wire: $0.kind.rawValue), label: $0.label,
                        standing: $0.standing)
                })
        case .vendorSender(let q):
            Common(
                id: q.id, prompt: q.prompt, reason: q.reason, clusterKey: q.clusterKey,
                clusterCount: q.clusterCount,
                primaryRef: q.primaryRef, aiSuggestion: q.aiSuggestion, urgency: q.urgency,
                missingFact: q.missingFact, anomaly: q.anomaly,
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
        let reason: String?
        let clusterKey: String
        let clusterCount: Int
        let primaryRef: NeedsYouEntityRef
        let aiSuggestion: NeedsYouAiSuggestion?
        let urgency: NeedsYouUrgency
        let missingFact: NeedsYouMissingFact?
        let anomaly: NeedsYouAnomaly?
        let actions: [NeedsYouAction]
    }

    /// The question id; nil only for a kind this build does not know.
    public var id: String? { common?.id }

    public var prompt: String? { common?.prompt }

    public var reason: String? { common?.reason }

    public var clusterKey: String? { common?.clusterKey }

    public var clusterCount: Int { common?.clusterCount ?? 0 }

    public var primaryRef: NeedsYouEntityRef? { common?.primaryRef }

    /// The second record: the compared record on a duplicate or conflict, or the candidate Vendor
    /// on a sender-verification question.
    public var secondaryRef: NeedsYouEntityRef? {
        switch self {
        case .duplicateOrConflict(let question): question.secondaryRef
        case .vendorSender(let question): question.secondaryRef
        default: nil
        }
    }

    /// The normalized sender address on a `vendor_sender` confirmation card.
    public var senderAddress: String? {
        if case .vendorSender(let question) = self { return question.senderAddress }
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

    /// The question's band: an `alert` is a real-world anomaly that earns a badge; a
    /// `missing_fact` is a quiet, optional ask. Nil only for a kind this build does not know.
    public var urgency: NeedsYouUrgency? { common?.urgency }

    public var isAlert: Bool { urgency == .alert }

    /// The concrete fact automation could not find, when the server named one.
    public var missingFact: NeedsYouMissingFact? { common?.missingFact }

    /// What looked wrong in the world, on a `world_anomaly` alert.
    public var anomaly: NeedsYouAnomaly? { common?.anomaly }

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
        case .worldAnomaly: "Alert"
        case .vendorSender: "Confirm sender"
        case .unrecognized: "Question"
        }
    }

    /// The actions one answer can apply across the whole cluster, as the server accepts them
    /// (`isNeedsYouBulkAnswer`): only the uniform `keep_distinct` / `dismiss` on duplicate cards,
    /// and never a merge, a repair question, or a sender-to-vendor confirmation, which always
    /// stay per card. World anomalies offer only `acknowledge_alert` / `dismiss`.
    public var clusterActions: [NeedsYouAction] {
        switch self {
        case .unrecognized, .vendorSender: []
        case .duplicateOrConflict:
            actions.filter { $0.kind == .keepDistinct || $0.kind == .dismiss }
        case .worldAnomaly:
            actions.filter { $0.kind == .acknowledgeAlert || $0.kind == .dismiss }
        default:
            actions.contains { $0.kind == .repairChoice || $0.kind == .confirmVendorSender }
                ? [] : actions.filter { $0.kind != .mergeSame && $0.kind != .confirmVendorSender }
        }
    }

    /// Whether a later read still asks what this one did, so a selection made here still stands.
    /// Cluster counts move with every answer and don't count as a change.
    public func asksTheSame(as other: NeedsYouQuestionWire) -> Bool {
        prompt == other.prompt && actions == other.actions && primaryRef == other.primaryRef
            && secondaryRef == other.secondaryRef && senderAddress == other.senderAddress
            && candidateRefs == other.candidateRefs && missingFact == other.missingFact
            && anomaly == other.anomaly
    }
}

extension NeedsYouQuestionWire {
    /// An answer's label with each compared record's code replaced by the name `name` gives for
    /// it ("Matches PUR-0001" reads "Matches Corner Cafe"). The server writes the label with
    /// codes; a code stays while its name is unknown, and beside a name two records share.
    public func label(for action: NeedsYouAction, naming name: (NeedsYouEntityRef) -> String?) -> String {
        let named = ([primaryRef, secondaryRef].compactMap { $0 } + candidateRefs)
            .compactMap { ref in name(ref).map { (id: ref.id, name: $0) } }
        let replacements = named.map { ref in
            let shared = named.contains { $0.id != ref.id && $0.name == ref.name }
            return (ref.id, shared ? "\(ref.name) · \(ref.id)" : ref.name)
        }
        return replaceRecordTokens(in: action.label, with: replacements)
    }

    /// An answer's label for the whole cluster. The sample's label names its own compared record,
    /// but one tap answers every card against that card's own, so the code gives way to the kind
    /// of record: "Different from the compared purchase".
    public func clusterLabel(for action: NeedsYouAction) -> String {
        let replacements = candidateRefs.map { ref in
            let noun =
                EntityKey(rawValue: ref.entity.rawValue).map { EntityCatalog[$0].singular.lowercased() }
                ?? "record"
            return (ref.id, "the compared \(noun)")
        }
        return replaceRecordTokens(in: action.label, with: replacements)
    }

    private func replaceRecordTokens(in label: String, with replacements: [(String, String)]) -> String {
        let entries = replacements.filter { !$0.0.isEmpty }.sorted { $0.0.count > $1.0.count }
        guard !entries.isEmpty else { return label }
        let pattern =
            "(?<![\\p{L}\\p{N}_-])(?:"
            + entries.map {
                NSRegularExpression.escapedPattern(for: $0.0)
            }.joined(separator: "|") + ")(?![\\p{L}\\p{N}_-])"
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return label }
        let source = label as NSString
        let matches = regex.matches(in: label, range: NSRange(location: 0, length: source.length))
        let result = NSMutableString(string: label)
        for match in matches.reversed() {
            let token = source.substring(with: match.range)
            if let replacement = entries.first(where: { $0.0 == token })?.1 {
                result.replaceCharacters(in: match.range, with: replacement)
            }
        }
        return result as String
    }

}

extension NeedsYouListResponse {
    /// Open alerts: the only count a badge may show. Missing facts stay quiet.
    public var badgeCount: Int { alertCount }
}

extension NeedsYouListResponseGroupsItem {
    public var isAlert: Bool { urgency == .alert }
}

extension NeedsYouMissingFact {
    /// The bulk export that would clear many rows at once ("Venmo CSV for 2025"), when one exists.
    public var suggestedDropText: String? {
        guard let drop = suggestedDrop.valueIfPresent ?? nil, !drop.isEmpty else { return nil }
        return drop
    }

    /// Who can supply the fact, in words (`NEEDS_YOU_SUPPLIER_LABELS`).
    public var supplierLabel: String {
        SharedConstants.needsYouSupplierLabels[supplier.rawValue] ?? supplier.rawValue
    }
}

extension NeedsYouAnomaly {
    /// The amount at stake in minor units, when the server sent one.
    public var amountMinorValue: Int? { amountMinor.valueIfPresent ?? nil }

    /// A short human name for what looked wrong.
    public var codeLabel: String {
        SharedConstants.needsYouAnomalyLabels[code.rawValue] ?? "Anomaly"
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

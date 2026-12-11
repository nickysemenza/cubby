import CubbyKitCore
import Foundation

extension CubbyClient {
    /// The household's StandingRules, optionally narrowed to one domain and one status.
    public func standingRules(
        domain: StandingRuleDomain? = nil, status: StandingRuleStatus? = nil
    ) async throws -> StandingRuleListOutput {
        try await native_standingRules_list(body: .init(domain: domain, status: status))
    }

    /// Activates a proposed rule.
    public func approveStandingRule(id: String) async throws -> StandingRuleRecord {
        try await native_standingRules_approve(body: .init(id: id))
    }

    /// Moves a rule between `active` and `disabled` (or back to `proposed`).
    public func updateStandingRuleStatus(id: String, status: StandingRuleStatus) async throws
        -> StandingRuleRecord
    {
        try await native_standingRules_update(body: .init(id: id, status: status))
    }

    public func deleteStandingRule(id: String) async throws -> StandingRuleDeleteOutput {
        try await native_standingRules_delete(body: .init(id: id))
    }

    /// Open finance rows grouped by account and normalized descriptor, each with the rule that
    /// already matches it.
    public func previewStandingRuleClusters(
        accountId: String? = nil, limit: Int = 50
    ) async throws -> StandingRulePreviewClustersOutput {
        try await native_standingRules_previewClusters(
            body: .init(accountId: accountId, limit: limit))
    }
}

extension StandingRuleRecord {
    /// What the rule matches, in one line ("Descriptor contains “ACME” · outflow").
    public var matchSummary: String {
        var parts: [String] = []
        switch match {
        case .finance(let match):
            let field = match.field.rawValue.wireWords.capitalizedFirst
            let kind = match.patternKind.rawValue.wireWords
            parts.append("\(field) \(kind) “\(match.pattern)”")
            if match.direction != .either { parts.append(match.direction.rawValue.wireWords) }
            if let account = match.accountId.present { parts.append(account) }
        case .email(let match):
            let kind = match.patternKind.rawValue.wireWords
            if let sender = match.senderDomain.present { parts.append("From \(sender)") }
            if let subject = match.subjectPattern.present {
                parts.append("subject \(kind) “\(subject)”")
            }
            if let classification = match.classification.present {
                parts.append("classified \(classification.wireWords)")
            }
            if parts.isEmpty { return "Any email" }
        case .purchase(let match):
            let kind = match.patternKind.rawValue.wireWords
            if let vendor = match.vendorId.present { parts.append("Vendor \(vendor)") }
            if let merchant = match.merchantPattern.present {
                parts.append("merchant \(kind) “\(merchant)”")
            }
            if parts.isEmpty { return "Any purchase" }
        case .unrecognized: return "Unknown match"
        }
        return parts.joined(separator: " · ").capitalizedFirst
    }

    /// What the rule does to a matching record, in one line ("Kind transfer").
    public var outcomeSummary: String {
        var parts: [String] = []
        switch outcome {
        case .finance(let outcome):
            if let kind = outcome.kind.valueIfPresent ?? nil {
                parts.append("kind \(kind.rawValue.wireWords)")
            }
            if let disposition = outcome.disposition.valueIfPresent ?? nil {
                parts.append(disposition.rawValue.wireWords)
            }
            if let reason = outcome.dispositionReason.valueIfPresent ?? nil {
                parts.append(reason.rawValue.wireWords)
            }
            if let category = outcome.spendingCategoryId.present {
                parts.append("category \(category)")
            }
        case .email(let outcome):
            parts.append(outcome.action.rawValue.wireWords)
        case .purchase(let outcome):
            if let category = outcome.spendingCategoryId.present {
                parts.append("category \(category)")
            }
            if let note = outcome.note.present { parts.append(note) }
        case .unrecognized: return "Unknown outcome"
        }
        return parts.isEmpty ? "No change" : parts.joined(separator: " · ").capitalizedFirst
    }
}

extension NativeField where Value == String? {
    /// The non-empty string the wire sent, else nil.
    fileprivate var present: String? {
        guard let value = valueIfPresent ?? nil, !value.isEmpty else { return nil }
        return value
    }
}

extension String {
    /// `snake_case` wire values as plain words.
    fileprivate var wireWords: String { replacingOccurrences(of: "_", with: " ") }

    fileprivate var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}

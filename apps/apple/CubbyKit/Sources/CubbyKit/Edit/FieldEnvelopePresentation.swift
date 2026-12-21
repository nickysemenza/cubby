import Foundation

/// One declared assignment action, as the ordinary update patch it stages. Availability comes
/// from the envelope's current controls; native never derives permission from values.
public struct FieldAssignmentAction: Sendable, Hashable, Identifiable {
    public enum Kind: String, Sendable, Hashable {
        /// Removes the record's own intent; the field follows its source again.
        case useInherited
        /// Turns the current value into the record's own explicit intent.
        case keepValue
        case setNone
    }

    public let kind: Kind
    public let label: String
    public let payload: [String: JSONValue]
    public var id: Kind { kind }

    public static func setNoneLabel(_ policy: FieldResolutionDescriptor) -> String {
        "Set to \(policy.labels?.none ?? "none")"
    }
}

/// The state marker beside a value, in the one vocabulary the web popover uses.
public struct FieldValueState: Sendable, Equatable {
    public enum Tone: Sendable, Equatable {
        case set, redundant, none, inherit, fallback, allocated, computed, missing, unsupported
    }

    public let tone: Tone
    public let label: String
    public let icon: CubbyIcon
}

extension FieldEnvelope {
    /// The current stored intent and controls are understood, so actions may act on them.
    public var currentIsUnderstood: Bool {
        switch assignment {
        case .unsupported?, .value(_, .unsupported)?: return false
        default: break
        }
        switch controls {
        case .unsupported, .readonly(.unsupported), .editable(_, _, .unsupported): return false
        default: return true
        }
    }

    /// Mirrors `recordValue`: a missing or empty result reads `.null`, an unknown one `nil`.
    public var readableValue: JSONValue? {
        switch result {
        case .missing: return .null
        case .unsupported: return nil
        case .live(let decision), .cached(let decision, _, _):
            switch decision.outcome {
            case .value(let value): return value
            case .empty: return .null
            case .unsupported: return nil
            }
        }
    }

    /// The ready reset preview's result: what the field would read after Let Cubby decide.
    public var resetPreview: Result? {
        if case .editable(_, _, .available(.ready(let preview))) = controls { return preview }
        return nil
    }

    /// Server-identified deciding source when resetting this field, when ready.
    public var resetPreviewSource: Source? {
        switch resetPreview?.decision?.provenance {
        case .inherited(let source)?, .default(let source?)?: source
        default: nil
        }
    }

    public var resetIsAvailable: Bool {
        if case .editable(_, _, .available) = controls { return true }
        return false
    }

    /// Actions the current controls permit, in web order (Let Cubby decide, Keep this value, Set to
    /// none). A usable cached value can be kept explicitly while its refresh is pending.
    public func actions(field: FieldDescriptor) -> [FieldAssignmentAction] {
        guard let policy = field.resolution, currentIsUnderstood,
            case .editable(let canSetNone, let canConfirm, let reset) = controls
        else { return [] }
        var actions: [FieldAssignmentAction] = []
        if case .available = reset, !policy.reset.isEmpty {
            actions.append(
                .init(kind: .useInherited, label: FieldEnvelopePresentation.resetLabel, payload: policy.reset)
            )
        }
        if canConfirm, var payload = policy.confirm, let value = effectiveValue {
            payload[field.key] = value
            actions.append(.init(kind: .keepValue, label: "Keep this value", payload: payload))
        }
        if canSetNone, let none = policy.none, assignment != .explicitNone {
            actions.append(
                .init(kind: .setNone, label: FieldAssignmentAction.setNoneLabel(policy), payload: none))
        }
        return actions
    }

    /// The editor's draft for the governed key and its declared companions (`…Mode`), from the
    /// stored intent S — never the inherited or cached effective value V. `nil` when the stored
    /// intent is unknown to this client.
    public func storedDraft(field: FieldDescriptor) -> (value: JSONValue, companions: [String: JSONValue])? {
        let policy = field.resolution
        func split(_ payload: [String: JSONValue]?) -> (JSONValue, [String: JSONValue]) {
            var companions = payload ?? [:]
            let value = companions.removeValue(forKey: field.key) ?? .null
            return (value, companions)
        }
        switch assignment {
        case nil: return (.null, [:])
        case .inherit?: return split(policy?.reset)
        case .explicitNone?: return split(policy?.none)
        case .value(let value, _)?:
            return (value, split(policy?.none ?? policy?.confirm).1)
        case .unsupported?: return nil
        }
    }

    /// The marker for the result's provenance. An own value equal to the ready reset preview is
    /// redundant unless the declaration pins matching values on purpose, or the reset only offers
    /// a labelled default such as an AI suggestion: accepting one is a decision.
    public func state(field: FieldDescriptor) -> FieldValueState {
        if let kind = unsupportedKinds.first {
            return .init(
                tone: .unsupported, label: "Unsupported: \(kind)", icon: .warning)
        }
        if isMissing {
            return .init(tone: .missing, label: Self.missingLabel, icon: .pending)
        }
        if case .empty(.explicitNone) = decision?.outcome {
            return .init(tone: .none, label: Self.noneLabel(field: field), icon: .blocked)
        }
        switch decision?.provenance {
        case .inherited?:
            return .init(tone: .inherit, label: "Inherited", icon: .inherited)
        case .default?:
            return .init(tone: .fallback, label: "Default", icon: .inherited)
        case .allocated?:
            return .init(tone: .allocated, label: "Allocated", icon: .breakdown)
        case .computed?:
            return .init(tone: .computed, label: "Calculated", icon: .computed)
        case .own?:
            if field.resolution?.redundancy == "eligible", case .value(let stored, _) = assignment,
                resetPreview?.value == stored, labelledResetDefault(field: field) == nil
            {
                return .init(tone: .redundant, label: "Redundant", icon: .warning)
            }
            return .init(tone: .set, label: "Set here", icon: .valuePresent)
        case .unsupported?, nil:
            return .init(tone: .none, label: emptyLabel(field: field), icon: .blocked)
        }
    }

    /// The words a surface shows in place of an absent value, or `nil` when an unset field with
    /// no declared wording should simply be left out. Missing reads Updating/Unavailable.
    public func visibleEmptyLabel(field: FieldDescriptor) -> String? {
        if effectiveValue != nil { return nil }
        if case .empty(.unset) = decision?.outcome, field.resolution?.labels?.unresolved == nil {
            return nil
        }
        return emptyLabel(field: field)
    }

    /// What a result without a value reads as. Missing is never a successful empty result.
    public func emptyLabel(field: FieldDescriptor) -> String {
        Self.label(for: result, field: field)
    }

    public static let missingLabel = "Waiting for Cubby"

    public static func noneLabel(field: FieldDescriptor) -> String {
        field.resolution?.labels?.none ?? "None"
    }

    /// The field's own name for the default a reset gives, when no record supplies it.
    public func labelledResetDefault(field: FieldDescriptor) -> String? {
        guard case .default(nil)? = resetPreview?.decision?.provenance else { return nil }
        return field.resolution?.labels?.defaultLabel
    }

    /// A default whose source is not a record, such as a saved AI suggestion.
    public static func defaultLabel(field: FieldDescriptor) -> String {
        field.resolution?.labels?.defaultLabel ?? "Default"
    }

    public static func label(for result: Result, field: FieldDescriptor) -> String {
        let labels = field.resolution?.labels
        switch result {
        case .missing: return missingLabel
        case .unsupported(let kind): return "Unsupported result: \(kind)"
        case .live(let decision), .cached(let decision, _, _):
            switch decision.outcome {
            case .value: return ""
            case .unsupported(let kind): return "Unsupported result: \(kind)"
            case .empty(let reason):
                switch reason {
                case .explicitNone: return noneLabel(field: field)
                case .unset:
                    if case .allocated = decision.provenance { return "Allocated" }
                    return labels?.unresolved ?? "Not set"
                case .blocked: return "Blocked"
                case .mixed: return "Mixed"
                case .notApplicable: return "Not applicable"
                case .unsupported(let kind): return "Unsupported result: \(kind)"
                }
            }
        }
    }
}

/// Read helpers shared by detail, list and editor surfaces.
public enum FieldEnvelopePresentation {
    public static let unavailableLabel = "Unavailable"

    /// What a surface shows for an absent value. A read that carried no envelope for the field
    /// is unavailable, never empty.
    public static func emptyLabel(_ envelope: FieldEnvelope?, field: FieldDescriptor) -> String {
        envelope?.emptyLabel(field: field) ?? unavailableLabel
    }

    /// A declared display projection wins when present; otherwise the canonical record value.
    public static func readValue(in raw: JSONValue, field: FieldDescriptor, surface: String) -> JSONValue? {
        if let envelope = FieldEnvelope.of(raw, field: field) { return envelope.readableValue }
        if let path = field.explanation?.projections[surface],
            let projected = raw.pathValue(path, preservingNull: true)
        {
            return projected
        }
        return raw.recordValue(field.key)
    }

    /// Projected names describe the stored target. Never attach one to a different effective id.
    public static func referenceName(in raw: JSONValue, field: FieldDescriptor, effectiveID: String)
        -> String?
    {
        let stem = field.key.hasSuffix("Id") ? String(field.key.dropLast(2)) : field.key
        if let allocation = raw["\(stem)Allocations"]?.arrayValue?.first(where: {
            $0["\(stem)Id"]?.stringValue == effectiveID
        }), let name = allocation["\(stem)Name"]?.stringValue {
            return name
        }
        // A declared label whose record carries its own id names exactly that record.
        if let path = field.labelPath, path.hasSuffix(".name"),
            raw.pathValue(String(path.dropLast(5)) + ".id")?.stringValue == effectiveID,
            let name = raw.pathText(path)
        {
            return name
        }
        let envelope = FieldEnvelope.of(raw, field: field)
        let storedID: String?
        if let envelope {
            if case .value(let value, _)? = envelope.assignment {
                storedID = value.stringValue
            } else {
                storedID = nil
            }
        } else {
            storedID = raw[field.key]?.stringValue
        }
        if storedID == effectiveID {
            if let path = field.labelPath, let name = raw.pathText(path) { return name }
            if let name = raw["\(stem)Name"]?.stringValue { return name }
        }
        if raw[stem]?["id"]?.stringValue == effectiveID { return raw[stem]?["name"]?.stringValue }
        switch envelope?.decision?.provenance {
        case .inherited(let source)?, .default(let source?)?:
            if source.entityID == effectiveID, source.entityKind == field.reference?.entity.rawValue {
                return source.name
            }
        default: break
        }
        return nil
    }

    /// Allocated references can be complete even when there is no singular target. `naming`
    /// names a share the projection sent without its name.
    public static func allocatedReferenceLabel(
        in raw: JSONValue, field: FieldDescriptor,
        naming: (EntityKey, String) -> String? = { _, _ in nil }
    ) -> String? {
        guard let reference = field.reference, FieldEnvelope.of(raw, field: field)?.isAllocated == true
        else {
            return nil
        }
        let stem = field.key.hasSuffix("Id") ? String(field.key.dropLast(2)) : field.key
        let shares = raw["\(stem)Allocations"]?.arrayValue ?? []
        var labels: [String] = []
        var incomplete = shares.isEmpty
        for share in shares {
            guard let id = share["\(stem)Id"]?.stringValue else {
                incomplete = true
                continue
            }
            let name =
                share["\(stem)Name"]?.stringValue ?? naming(reference.entity, id)
                ?? EntityCatalog[reference.entity].linkedRecordLabel
            // A suggested share is still open for review, but it does have a category.
            let suggested = share["suggested"]?.boolValue == true
            let label = suggested ? "\(name) (AI suggestion)" : name
            if !labels.contains(label) { labels.append(label) }
            incomplete = incomplete || (share["incomplete"]?.boolValue == true && !suggested)
        }
        if incomplete { labels.append(labels.isEmpty ? "Unclassified" : "Partly unclassified") }
        return labels.joined(separator: ", ")
    }
}

extension FieldEnvelopePresentation {
    public static let waitingLabel = "Waiting for Cubby"
    public static let staleLabel = "out of date"
    public static let resetLabel = "Let Cubby decide"
    public static let vetoLabel = "Wrong, clear it"
    public static let releasedLabel = "Cubby decides this"
    public static let unknownCallNote =
        "The request was sent and its outcome is unknown. Authorize a priced retry in Work Overview."
    public static let decidedNote = "Recorded. Cubby reworks this next; the stage shows its progress."
    public static let noGapLabel = "Nothing is waiting on this."
    public static let emptyMachineryLabel = "Cubby has recorded no work on this yet."

    public static func dataQualityLabel(_ status: String) -> String {
        switch status {
        case "complete": "Done"
        case "complete_with_exceptions": "Done with exceptions"
        case "needs_data": "Needs you"
        case "defect": "Stuck"
        case "not_assessed": "Waiting"
        default: "Unsupported quality: \(status)"
        }
    }

    public static func stageLabel(_ stage: String) -> String {
        switch stage {
        case "ended": "Ended"
        case "stuck": "Stuck"
        case "working": "Working"
        case "needs_you": "Needs you"
        case "waiting": "Waiting"
        case "done": "Done"
        default: "Unsupported stage: \(stage)"
        }
    }

    public static func actorLabel(_ actor: String) -> String {
        switch actor {
        case "you": "you"
        case "cubby": "Cubby"
        case "agent": "an agent"
        case "time": "time"
        default: actor.hasPrefix("source:") ? String(actor.dropFirst(7)) : "Unsupported actor: \(actor)"
        }
    }

    /// A record held for a member's decision.
    public static let memberHoldLabel = "Your call"

    /// A list row's machinery in one line. A record waiting on evidence says what it waits for and
    /// a record held for a member says it is their call, in place of the stage's own name.
    /// The whole gap reads; the row's own line limit truncates it with an ellipsis rather than a
    /// word cap that cut "Cubby's answer to the open question" into "Cubby's answer to the open".
    public static func listLine(_ read: MachineryListFields) -> String {
        let gap = read.firstGap
        switch read.stage {
        case .waiting:
            if let gap {
                return "Waiting for " + sourced(gap, actor: read.nextActor)
            }
        case .needsYou where read.nextActor == nil || read.nextActor == "you":
            return [memberHoldLabel, gap].compactMap { $0 }.joined(separator: " · ")
        default:
            break
        }
        let actor = read.nextActor.map { actorLabel($0) }
        return [stageLabel(read.stage.rawValue), actor, gap].compactMap { $0 }.joined(separator: " · ")
    }

    /// "<input> from <actor>", unless the input already names the actor: "Cubby's answer", not
    /// "Cubby's answer from Cubby".
    static func sourced(_ input: String, actor: String?) -> String {
        guard let actor else { return input }
        let label = actorLabel(actor)
        let words = Set(input.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }))
        if let name = label.lowercased().split(separator: " ").last, words.contains(name) {
            return input
        }
        return "\(input) from \(label)"
    }

    public static func rowStatusLabel(_ status: String) -> String {
        switch status {
        case "used": "Used"
        case "skipped": "Skipped"
        case "gap": "Gap"
        case "blocked": "Blocked"
        case "failed": "Failed"
        default: "Unsupported status: \(status)"
        }
    }

    public static func inputKindLabel(_ kind: String) -> String {
        switch kind {
        case "evidence": "Evidence"
        case "answer": "Answer"
        case "decision": "Decision"
        case "default": "Default"
        default: "Unsupported input: \(kind)"
        }
    }

    public static func decisionKindLabel(_ kind: String) -> String {
        switch kind {
        case "set": "Set"
        case "none": "Set to none"
        case "release": "Released"
        case "veto": "Vetoed"
        case "same": "Same record"
        case "distinct": "Different records"
        case "reject": "Rejected"
        default: "Unsupported decision: \(kind)"
        }
    }

    public static func decisionChannelLabel(_ channel: String) -> String {
        switch channel {
        case "assignment": "Assignment"
        case "veto": "Veto"
        case "identity": "Identity"
        case "rejection": "Rejection"
        default: "Unsupported channel: \(channel)"
        }
    }

    public static func costLabel(_ micros: Int) -> String {
        ValueFormat.machineryCost(micros: Int64(micros))
    }

    public static func etaLabel(_ formatted: String?) -> String {
        formatted.map { "expected by \($0)" } ?? "ETA unknown"
    }
    public static func attemptsLabel(n: Int, max: Int, nextAt: String?) -> String {
        let base = "Attempt \(n) of \(max)"
        return nextAt.map { "\(base) · next try \($0)" } ?? base
    }
    public static func coverageLabel(shown: Int, total: Int) -> String? {
        total > shown ? "Showing \(shown) of \(total)" : nil
    }
    public static func resetPendingNote(_ n: Int) -> String? {
        n == 0 ? nil : "after \(plural(n, "more answer", "more answers"))"
    }
    public static func absorbedRecordNotice(_ code: String) -> String {
        "\(code) was merged into this record."
    }
    public static func columnLabel(_ column: String) -> String {
        switch column {
        case "stage": "Stage"
        case "actor": "Actor"
        case "gap": "Gap"
        case "attempts": "Attempts"
        case "cost": "Work cost"
        case "eta": "ETA"
        default: "Unsupported column: \(column)"
        }
    }
    public static func instant(_ date: Date, timeZone: TimeZone = HouseholdDay.timeZone) -> String {
        DatePresentation.format(date, as: .monthDayTime, timeZone: timeZone)
    }
    private static func plural(_ n: Int, _ one: String, _ many: String) -> String {
        "\(n) \(n == 1 ? one : many)"
    }
}

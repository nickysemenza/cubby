import CubbyAPI
import Foundation
import Observation

/// A record or run referenced by a single trace step.
public struct RecordTraceLinkedItem: Sendable, Hashable, Identifiable {
    public enum Role: String, Sendable, Hashable {
        case record
        case run
    }

    public let id: String
    public let role: Role
    public let entity: EntityKey?
    public let entityRaw: String
    public let shortcode: String
    /// The resolved name to pass to `RecordReference`, or `nil` when the server only sent a
    /// shortcode (allowing `ReferenceTitleStore` to resolve a human title).
    public let rawTitle: String?
    /// Human-readable display label; never a raw shortcode.
    public let displayLabel: String
    public let isCurrentRecord: Bool

    /// Whether the app has a detail route for this item and it is not already the record on screen.
    public var isRoutable: Bool {
        guard let entity, !isCurrentRecord, !shortcode.isEmpty else { return false }
        return entity.nativeActions.contains(.get)
    }

    public init(
        id: String,
        role: Role,
        entity: EntityKey?,
        entityRaw: String,
        shortcode: String,
        rawTitle: String?,
        displayLabel: String,
        isCurrentRecord: Bool
    ) {
        self.id = id
        self.role = role
        self.entity = entity
        self.entityRaw = entityRaw
        self.shortcode = shortcode
        self.rawTitle = rawTitle
        self.displayLabel = displayLabel
        self.isCurrentRecord = isCurrentRecord
    }
}

/// One presented step in a record's provenance trace, oldest first.
public struct RecordTraceStep: Sendable, Hashable, Identifiable {
    public enum Connector: Sendable, Hashable {
        case none
        case solid
        case dashed
    }

    public let id: String
    public let key: String
    /// 1-based position in the full trace.
    public let stepNumber: Int
    public let kind: RecordTraceHopsItemKind
    /// Human-readable step label; never a raw shortcode.
    public let label: String
    public let at: Date?
    public let actor: String?
    public let clientName: String?
    public let routeLabel: String?
    public let reason: String?
    public let isInferred: Bool
    public let incomingConnector: Connector
    public let record: RecordTraceLinkedItem?
    public let run: RecordTraceLinkedItem?

    /// Linked record and/or run, deduplicated when both point to the same target.
    public var links: [RecordTraceLinkedItem] {
        var result: [RecordTraceLinkedItem] = []
        if let record { result.append(record) }
        if let run {
            let duplicate = result.contains {
                $0.entityRaw == run.entityRaw && $0.shortcode == run.shortcode
            }
            if !duplicate { result.append(run) }
        }
        return result
    }

    /// Secondary metadata parts in display order (who, which app, route, reason).
    public var metadataParts: [String] {
        [actor, clientName, routeLabel, reason].compactMap { $0 }
    }

    public var metadataLine: String? {
        metadataParts.isEmpty ? nil : metadataParts.joined(separator: " · ")
    }

    public init(
        id: String,
        key: String,
        stepNumber: Int,
        kind: RecordTraceHopsItemKind,
        label: String,
        at: Date?,
        actor: String?,
        clientName: String?,
        routeLabel: String?,
        reason: String?,
        isInferred: Bool,
        incomingConnector: Connector,
        record: RecordTraceLinkedItem?,
        run: RecordTraceLinkedItem?
    ) {
        self.id = id
        self.key = key
        self.stepNumber = stepNumber
        self.kind = kind
        self.label = label
        self.at = at
        self.actor = actor
        self.clientName = clientName
        self.routeLabel = routeLabel
        self.reason = reason
        self.isInferred = isInferred
        self.incomingConnector = incomingConnector
        self.record = record
        self.run = run
    }
}

/// One row rendered in the compact trace strip: either a step or the folded middle summary.
public enum RecordTraceDisplayRow: Sendable, Hashable, Identifiable {
    case step(RecordTraceStep)
    case fold(hiddenCount: Int)

    public var id: String {
        switch self {
        case .step(let step): step.id
        case .fold(let hiddenCount): "__fold__:\(hiddenCount)"
        }
    }

    public var incomingConnector: RecordTraceStep.Connector {
        switch self {
        case .step(let step): step.incomingConnector
        case .fold: .solid
        }
    }
}

/// Pure presentation rules for `observability.recordTrace` hops, matching web's `RecordTraceStrip`.
public enum RecordTracePresentation {
    /// Evidence and commerce entities whose trace loads on detail, matching web's `TRACED` set.
    public static let tracedEntities: Set<EntityKey> = [
        .purchase,
        .expense,
        .email,
        .financialTransaction,
        .product,
        .shipment,
        .shopOrder,
    ]

    public static func isTraced(_ key: EntityKey) -> Bool {
        tracedEntities.contains(key)
    }

    /// Maps an `EvidenceRoute` wire value to its human label, matching `data-sources.ts`.
    public static func evidenceRouteLabel(_ route: EvidenceRoute) -> String? {
        switch route {
        case .orderExport: "Order export"
        case .browserCapture: "Browser capture"
        case .piBrowserRead: "Page read by Pi"
        case .agentPage: "Page read by an agent"
        case .messageReceipt: "Text message receipt"
        case .unrecognized: nil
        }
    }

    /// Returns true when `text` looks like a raw Cubby shortcode (e.g. `PUR-9A1B`, `EML-1A2B`)
    /// rather than a human-readable label.
    public static func isRawShortcode(_ text: String, knownShortcodes: Set<String> = []) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if knownShortcodes.contains(trimmed) || knownShortcodes.contains(trimmed.uppercased()) {
            return true
        }
        guard !trimmed.contains(where: \.isWhitespace) else { return false }
        let parts = trimmed.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return false }
        let prefix = parts[0]
        let suffix = parts[1]
        guard (1...6).contains(prefix.count), suffix.count >= 2 else { return false }
        let prefixValid = prefix.allSatisfy { $0.isASCII && $0.isUppercase && $0.isLetter }
        let suffixValid = suffix.allSatisfy { $0.isASCII && ($0.isNumber || ($0.isUppercase && $0.isLetter)) }
        guard prefixValid, suffixValid else { return false }
        if suffix.contains(where: \.isNumber) { return true }
        return EntityCatalog.descriptor(forShortcode: trimmed) != nil
    }

    /// Builds ordered presentation steps from a server `RecordTrace` payload.
    public static func steps(
        from trace: RecordTrace,
        rootEntity: EntityKey? = nil
    ) -> [RecordTraceStep] {
        let resolvedRootEntity = rootEntity ?? EntityKey(rawValue: trace.root.entity)
        let rootShortcode = trace.root.shortcode.trimmingCharacters(in: .whitespacesAndNewlines)

        return trace.hops.enumerated().map { index, hop in
            var knownShortcodes: Set<String> = []
            if !rootShortcode.isEmpty { knownShortcodes.insert(rootShortcode.uppercased()) }
            if let recCode = hop.record?.shortcode.trimmingCharacters(in: .whitespacesAndNewlines),
                !recCode.isEmpty
            {
                knownShortcodes.insert(recCode.uppercased())
            }
            if let runCode = hop.run?.shortcode.trimmingCharacters(in: .whitespacesAndNewlines),
                !runCode.isEmpty
            {
                knownShortcodes.insert(runCode.uppercased())
            }

            let label = stepLabel(for: hop, knownShortcodes: knownShortcodes)
            let actor = cleanText(hop.actor)
            let rawClient = cleanText(hop.clientName)
            let clientName = rawClient == actor ? nil : rawClient
            let routeText = hop.route.flatMap(evidenceRouteLabel)
            let routeLabel = routeText == label ? nil : routeText
            let rawReason = cleanText(hop.reason)
            let reason = rawReason == label ? nil : rawReason
            let isInferred = hop.link == .inferred
            let connector: RecordTraceStep.Connector =
                index == 0 ? .none : (isInferred ? .dashed : .solid)

            let recordItem = hop.record.map { ref in
                linkedItem(
                    entityRaw: ref.entity,
                    shortcode: ref.shortcode,
                    label: ref.label,
                    role: .record,
                    rootEntity: resolvedRootEntity,
                    rootShortcode: rootShortcode
                )
            }
            let runItem = hop.run.map { ref in
                linkedItem(
                    entityRaw: ref.entity,
                    shortcode: ref.shortcode,
                    label: ref.label,
                    role: .run,
                    rootEntity: resolvedRootEntity,
                    rootShortcode: rootShortcode
                )
            }

            return RecordTraceStep(
                id: "\(index):\(hop.key)",
                key: hop.key,
                stepNumber: index + 1,
                kind: hop.kind,
                label: label,
                at: hop.at,
                actor: actor,
                clientName: clientName,
                routeLabel: routeLabel,
                reason: reason,
                isInferred: isInferred,
                incomingConnector: connector,
                record: recordItem,
                run: runItem
            )
        }
    }

    /// Folds middle steps behind a `+N more` row when there are more than 3 steps and not expanded,
    /// keeping the first step and the latest two visible (matching web's `RecordTraceStrip`).
    public static func displayRows(
        for steps: [RecordTraceStep],
        expanded: Bool
    ) -> [RecordTraceDisplayRow] {
        guard steps.count > 3, !expanded else {
            return steps.map(RecordTraceDisplayRow.step)
        }
        let hiddenCount = steps.count - 3
        return [
            .step(steps[0]),
            .fold(hiddenCount: hiddenCount),
            .step(steps[steps.count - 2]),
            .step(steps[steps.count - 1]),
        ]
    }

    /// Formats one step as a single natural VoiceOver sentence.
    public static func accessibilitySentence(
        for step: RecordTraceStep,
        dateText: String?
    ) -> String {
        var sentence = "Step \(step.stepNumber): \(step.label)"

        let actorAlreadyInLabel =
            step.actor.map { step.label.localizedCaseInsensitiveContains("by \($0)") } ?? false
        let spokenActor = actorAlreadyInLabel ? nil : step.actor

        switch (spokenActor, step.clientName) {
        case (let actor?, let client?):
            sentence += " by \(actor) in \(client)"
        case (let actor?, nil):
            sentence += " by \(actor)"
        case (nil, let client?):
            sentence += " in \(client)"
        case (nil, nil):
            break
        }

        if let dateText = cleanText(dateText) {
            sentence += " on \(dateText)"
        }

        if let routeLabel = step.routeLabel {
            sentence += ", \(routeLabel)"
        }
        if let reason = step.reason {
            sentence += ", \(reason)"
        }
        if step.isInferred {
            sentence += ", inferred"
        }

        if let record = step.record {
            sentence += ", from \(record.displayLabel)"
        }
        if let run = step.run {
            let sameAsRecord =
                step.record.map { $0.entityRaw == run.entityRaw && $0.shortcode == run.shortcode } ?? false
            if !sameAsRecord {
                sentence += ", via \(run.displayLabel)"
            }
        }

        if let last = sentence.last, last == "." || last == "!" || last == "?" {
            return sentence
        }
        return sentence + "."
    }

    private static func stepLabel(
        for hop: RecordTraceHopsItem,
        knownShortcodes: Set<String>
    ) -> String {
        if let cleaned = cleanText(hop.label), !isRawShortcode(cleaned, knownShortcodes: knownShortcodes) {
            return cleaned
        }
        if let routeText = hop.route.flatMap(evidenceRouteLabel) {
            return routeText
        }
        switch hop.kind {
        case .creation: return "Created"
        case .evidence: return "Evidence recorded"
        case .update: return "Updated"
        case .settlement: return "Settled"
        case .undo: return "Undone"
        case .unrecognized: return "Recorded step"
        }
    }

    private static func linkedItem(
        entityRaw: String,
        shortcode: String,
        label: String,
        role: RecordTraceLinkedItem.Role,
        rootEntity: EntityKey?,
        rootShortcode: String
    ) -> RecordTraceLinkedItem {
        let trimmedCode = shortcode.trimmingCharacters(in: .whitespacesAndNewlines)
        let entity = EntityKey(rawValue: entityRaw)
        let isCurrent =
            entity != nil && entity == rootEntity && !trimmedCode.isEmpty
            && trimmedCode.caseInsensitiveCompare(rootShortcode) == .orderedSame

        var knownShortcodes: Set<String> = []
        if !trimmedCode.isEmpty { knownShortcodes.insert(trimmedCode.uppercased()) }

        let cleanedLabel = cleanText(label)
        let hasHumanLabel =
            cleanedLabel.map { !isRawShortcode($0, knownShortcodes: knownShortcodes) } ?? false
        let rawTitle = hasHumanLabel ? cleanedLabel : nil

        let displayLabel: String
        if let rawTitle {
            displayLabel = rawTitle
        } else if let entity {
            displayLabel = EntityCatalog[entity].linkedRecordLabel
        } else {
            displayLabel = role == .run ? "Linked run" : "Linked record"
        }

        return RecordTraceLinkedItem(
            id: "\(role.rawValue):\(entityRaw):\(trimmedCode)",
            role: role,
            entity: entity,
            entityRaw: entityRaw,
            shortcode: trimmedCode,
            rawTitle: rawTitle,
            displayLabel: displayLabel,
            isCurrentRecord: isCurrent
        )
    }

    private static func cleanText(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

/// Lazy state for a record's provenance trace on Full Record detail.
@MainActor
@Observable
public final class RecordTraceModel {
    public nonisolated static func isTraced(_ key: EntityKey) -> Bool {
        RecordTracePresentation.isTraced(key)
    }

    public let subject: EntityRef
    private let fetcher: @Sendable (TraceInput) async throws -> RecordTrace

    public private(set) var steps: [RecordTraceStep] = []
    public private(set) var hasLoaded = false
    public private(set) var isLoading = false
    public private(set) var errorMessage: String?

    /// Visible while loading, on error, or when at least one step exists. Hidden when loaded empty
    /// or for entities outside `tracedEntities`.
    public var isVisible: Bool {
        Self.isTraced(subject.entity) && (!hasLoaded || errorMessage != nil || !steps.isEmpty)
    }

    public var hasInferredStep: Bool {
        steps.contains(where: \.isInferred)
    }

    public init(subject: EntityRef, client: CubbyClient) {
        self.subject = subject
        self.fetcher = { input in
            try await client.recordTrace(input)
        }
    }

    /// Testable initializer accepting a synthetic trace loader without network I/O.
    public init(
        subject: EntityRef,
        fetcher: @escaping @Sendable (TraceInput) async throws -> RecordTrace
    ) {
        self.subject = subject
        self.fetcher = fetcher
    }

    public func loadIfNeeded() async {
        guard Self.isTraced(subject.entity), !hasLoaded, !isLoading else { return }
        await reload(replacing: true)
    }

    public func reload(replacing: Bool = true) async {
        guard Self.isTraced(subject.entity) else { return }
        if replacing {
            errorMessage = nil
        }
        isLoading = true
        defer { isLoading = false }
        do {
            let trace = try await fetcher(TraceInput(id: subject.id))
            steps = RecordTracePresentation.steps(from: trace, rootEntity: subject.entity)
            hasLoaded = true
            errorMessage = nil
        } catch  where error.isCancellation {
        } catch {
            errorMessage = error.userMessage
        }
    }
}

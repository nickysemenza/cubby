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

    init(_ server: RecordTraceLinkedItemPresentation) {
        self.id = server.id
        self.role = server.role == .run ? .run : .record
        self.entity = EntityKey(rawValue: server.entity)
        self.entityRaw = server.entity
        self.shortcode = server.shortcode
        self.rawTitle = server.rawTitle
        self.displayLabel = server.displayLabel
        self.isCurrentRecord = server.isCurrentRecord
    }

    init(
        id: String, role: Role, entity: EntityKey?, entityRaw: String, shortcode: String,
        rawTitle: String?, displayLabel: String, isCurrentRecord: Bool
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

        init(_ server: RecordTraceStepPresentationIncomingConnector) {
            switch server {
            case .none: self = .none
            case .dashed: self = .dashed
            case .solid, .unrecognized: self = .solid
            }
        }
    }

    public let id: String
    public let key: String
    /// 1-based position in the full trace.
    public let stepNumber: Int
    public let kind: String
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
    public let links: [RecordTraceLinkedItem]
    public let metadataParts: [String]
    public let metadataLine: String?
    /// Server-composed VoiceOver sentence when `RecordTrace.presentation` is present.
    public let accessibilitySentence: String?

    init(_ server: RecordTraceStepPresentation) {
        self.id = server.id
        self.key = server.key
        self.stepNumber = server.stepNumber
        self.kind = server.kind.rawValue
        self.label = server.label
        self.at = server.at
        self.actor = server.actor
        self.clientName = server.clientName
        self.routeLabel = server.routeLabel
        self.reason = server.reason
        self.isInferred = server.isInferred
        self.incomingConnector = Connector(server.incomingConnector)
        self.record = server.record.map(RecordTraceLinkedItem.init)
        self.run = server.run.map(RecordTraceLinkedItem.init)
        self.links = server.links.map(RecordTraceLinkedItem.init)
        self.metadataParts = server.metadataParts
        self.metadataLine = server.metadataLine
        self.accessibilitySentence = server.accessibilitySentence
    }

    init(
        id: String, key: String, stepNumber: Int, kind: String, label: String,
        at: Date?, actor: String?, clientName: String?, routeLabel: String?, reason: String?,
        isInferred: Bool, incomingConnector: Connector, record: RecordTraceLinkedItem?,
        run: RecordTraceLinkedItem?, accessibilitySentence: String? = nil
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
        var deduped: [RecordTraceLinkedItem] = []
        if let record { deduped.append(record) }
        if let run,
            !deduped.contains(where: { $0.entityRaw == run.entityRaw && $0.shortcode == run.shortcode })
        {
            deduped.append(run)
        }
        self.links = deduped
        let parts = [actor, clientName, routeLabel, reason].compactMap { $0 }
        self.metadataParts = parts
        self.metadataLine = parts.isEmpty ? nil : parts.joined(separator: " · ")
        self.accessibilitySentence = accessibilitySentence
    }
}

/// One row rendered in the compact trace strip: either a step or the folded middle summary.
public enum RecordTraceDisplayRow: Sendable, Hashable, Identifiable {
    case step(RecordTraceStep)
    case fold(hiddenCount: Int, label: String? = nil)

    public var id: String {
        switch self {
        case .step(let step): step.id
        case .fold(let hiddenCount, _): "__fold__:\(hiddenCount)"
        }
    }

    public var foldLabel: String {
        switch self {
        case .step(let step): step.label
        case .fold(let hiddenCount, let label): label ?? "+\(hiddenCount) more"
        }
    }

    public var incomingConnector: RecordTraceStep.Connector {
        switch self {
        case .step(let step): step.incomingConnector
        case .fold: .solid
        }
    }
}

/// Thin adapter over server `RecordTrace.presentation`, with a minimal fallback only when an
/// older server omits `presentation`.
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

    /// Consumes server `trace.presentation` directly when available; falls back to minimal hop
    /// mapping only for legacy responses without `presentation`.
    public static func steps(
        from trace: RecordTrace,
        rootEntity: EntityKey? = nil
    ) -> [RecordTraceStep] {
        if let presentation = trace.presentation {
            return presentation.steps.map(RecordTraceStep.init)
        }
        let resolvedRootEntity = rootEntity ?? EntityKey(rawValue: trace.root.entity)
        let rootShortcode = trace.root.shortcode.trimmingCharacters(in: .whitespacesAndNewlines)
        return trace.hops.enumerated().map { index, hop in
            let isInferred = hop.link == .inferred
            let connector: RecordTraceStep.Connector =
                index == 0 ? .none : (isInferred ? .dashed : .solid)
            let recordItem = hop.record.map {
                legacyLinkedItem(
                    entity: $0.entity, shortcode: $0.shortcode, label: $0.label,
                    role: .record, rootEntity: resolvedRootEntity, rootShortcode: rootShortcode)
            }
            let runItem = hop.run.map {
                legacyLinkedItem(
                    entity: $0.entity, shortcode: $0.shortcode, label: $0.label,
                    role: .run, rootEntity: resolvedRootEntity, rootShortcode: rootShortcode)
            }
            let label = cleanText(hop.label) ?? fallbackKindLabel(hop.kind.rawValue)
            let actor = cleanText(hop.actor)
            let rawClient = cleanText(hop.clientName)
            let clientName = rawClient == actor ? nil : rawClient
            let reason = cleanText(hop.reason)
            return RecordTraceStep(
                id: "\(index):\(hop.key)",
                key: hop.key,
                stepNumber: index + 1,
                kind: hop.kind.rawValue,
                label: label,
                at: hop.at,
                actor: actor,
                clientName: clientName,
                routeLabel: nil,
                reason: reason == label ? nil : reason,
                isInferred: isInferred,
                incomingConnector: connector,
                record: recordItem,
                run: runItem)
        }
    }

    /// Maps server `presentation.compactRows` into display rows using `steps`. Falls back to
    /// showing all steps when no server `presentation` is available.
    public static func compactRows(
        from presentation: CubbyAPI.RecordTracePresentation,
        steps: [RecordTraceStep]
    ) -> [RecordTraceDisplayRow] {
        let byKey = Dictionary(steps.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })
        return presentation.compactRows.compactMap { row -> RecordTraceDisplayRow? in
            switch row {
            case .step(let item):
                guard let step = byKey[item.stepKey] else { return nil }
                return .step(step)
            case .fold(let fold):
                return .fold(hiddenCount: fold.hiddenCount, label: fold.label)
            case .unrecognized:
                return nil
            }
        }
    }

    /// Returns compact rows when collapsed (preferring server-composed `compactRows`), or all
    /// steps when expanded.
    public static func displayRows(
        for steps: [RecordTraceStep],
        compactRows: [RecordTraceDisplayRow]? = nil,
        expanded: Bool
    ) -> [RecordTraceDisplayRow] {
        guard !expanded else { return steps.map(RecordTraceDisplayRow.step) }
        if let compactRows, !compactRows.isEmpty {
            return compactRows
        }
        guard steps.count > 3 else { return steps.map(RecordTraceDisplayRow.step) }
        return [
            .step(steps[0]),
            .fold(hiddenCount: steps.count - 3, label: nil),
            .step(steps[steps.count - 2]),
            .step(steps[steps.count - 1]),
        ]
    }

    /// Returns the server-composed accessibility sentence when present, else a concise fallback.
    public static func accessibilitySentence(
        for step: RecordTraceStep,
        dateText: String? = nil
    ) -> String {
        if let sentence = step.accessibilitySentence, !sentence.isEmpty {
            return sentence
        }
        var parts = ["Step \(step.stepNumber): \(step.label)"]
        if let dateText = cleanText(dateText) { parts.append("on \(dateText)") }
        if let meta = step.metadataLine { parts.append(meta) }
        if step.isInferred { parts.append("inferred") }
        return parts.joined(separator: ", ") + "."
    }

    private static func fallbackKindLabel(_ kind: String) -> String {
        switch kind {
        case "creation": "Created"
        case "evidence": "Evidence recorded"
        case "update": "Updated"
        case "settlement": "Settled"
        case "undo": "Undone"
        default: "Recorded step"
        }
    }

    private static func legacyLinkedItem(
        entity entityRaw: String,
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
        let cleaned = cleanText(label)
        let rawTitle =
            cleaned.flatMap {
                $0.caseInsensitiveCompare(trimmedCode) == .orderedSame ? nil : $0
            }
        let displayLabel =
            rawTitle
            ?? entity.map { EntityCatalog[$0].linkedRecordLabel }
            ?? (role == .run ? "Linked run" : "Linked record")
        return RecordTraceLinkedItem(
            id: "\(role.rawValue):\(entityRaw):\(trimmedCode)",
            role: role,
            entity: entity,
            entityRaw: entityRaw,
            shortcode: trimmedCode,
            rawTitle: rawTitle,
            displayLabel: displayLabel,
            isCurrentRecord: isCurrent)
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
    private var loadGeneration = 0

    public private(set) var steps: [RecordTraceStep] = []
    public private(set) var compactRows: [RecordTraceDisplayRow] = []
    public private(set) var foldHiddenCount = 0
    public private(set) var blocks: [ReportPresentation.Block] = []
    public private(set) var purchaseEvidence: RecordTracePurchaseEvidence?
    public private(set) var hasLoaded = false
    public private(set) var isLoading = false
    public private(set) var errorMessage: String?

    /// Visible while loading, on error, or when the record has trace evidence.
    public var isVisible: Bool {
        let hasPurchaseEvidence = purchaseEvidence.map { !$0.intake.isEmpty || !$0.catalog.isEmpty } ?? false
        return Self.isTraced(subject.entity)
            && (!hasLoaded || errorMessage != nil || !steps.isEmpty || !blocks.isEmpty || hasPurchaseEvidence)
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
        loadGeneration += 1
        let generation = loadGeneration
        if replacing {
            errorMessage = nil
        }
        isLoading = true
        defer {
            if generation == loadGeneration {
                isLoading = false
            }
        }
        do {
            let trace = try await fetcher(TraceInput(id: subject.id))
            guard generation == loadGeneration else { return }
            let parsedSteps = RecordTracePresentation.steps(from: trace, rootEntity: subject.entity)
            steps = parsedSteps
            if let presentation = trace.presentation {
                compactRows = RecordTracePresentation.compactRows(from: presentation, steps: parsedSteps)
                foldHiddenCount = presentation.foldHiddenCount
                blocks = ReportPresentation(blocks: presentation.blocks).blocks
            } else {
                compactRows = RecordTracePresentation.displayRows(for: parsedSteps, expanded: false)
                foldHiddenCount = max(parsedSteps.count - 3, 0)
                blocks = []
            }
            purchaseEvidence = trace.purchaseEvidence
            hasLoaded = true
            errorMessage = nil
        } catch  where error.isCancellation {
        } catch {
            guard generation == loadGeneration else { return }
            errorMessage = error.userMessage
        }
    }
}

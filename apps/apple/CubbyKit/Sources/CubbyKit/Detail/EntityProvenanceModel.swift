import CubbyAPI
import Foundation
import Observation

/// Resolved effective state for one provenance fact after optional layer peeling.
public struct PeeledProvenanceFact: Sendable, Hashable {
    public let effectiveCandidate: ProvenanceFactCandidate?
    public let effectiveValue: String?
    public let changedByPeel: Bool

    public init(
        effectiveCandidate: ProvenanceFactCandidate?,
        effectiveValue: String?,
        changedByPeel: Bool
    ) {
        self.effectiveCandidate = effectiveCandidate
        self.effectiveValue = effectiveValue
        self.changedByPeel = changedByPeel
    }
}

/// Normalized ring geometry for Option A Concentric Influence Rings (0...1 circle trim fractions).
public struct ProvenanceRingSegment: Sendable, Hashable, Identifiable {
    public var id: String { "\(tier.rawValue)-\(ringIndex)" }
    public let tier: ProvenanceLayerTier
    public let label: String
    public let startFraction: Double
    public let endFraction: Double
    public let ringIndex: Int
    public let ring: ProvenanceTierRing

    public init(
        tier: ProvenanceLayerTier,
        label: String,
        startFraction: Double,
        endFraction: Double,
        ringIndex: Int,
        ring: ProvenanceTierRing
    ) {
        self.tier = tier
        self.label = label
        self.startFraction = startFraction
        self.endFraction = endFraction
        self.ringIndex = ringIndex
        self.ring = ring
    }
}

/// Lazy state and pure transforms for the entity-level fact provenance inspector
/// (Option A Concentric Influence Rings + Option C Layer-Peel X-Ray).
@MainActor
@Observable
public final class EntityProvenanceModel {
    public nonisolated static let supportedEntities: Set<EntityKey> = [
        .product, .purchase, .expense, .inventory,
    ]

    public nonisolated static func applies(to key: EntityKey) -> Bool {
        supportedEntities.contains(key)
    }

    public let subject: EntityRef
    private let fetcher: @Sendable (EntityProvenanceGraphInput) async throws -> EntityProvenanceGraphOutput

    public private(set) var graph: EntityProvenanceGraphOutput?
    public private(set) var facts: [ProvenanceFactRow] = []
    public private(set) var nextCursor: String?
    public private(set) var isLoading = false
    public private(set) var isLoadingMore = false
    public private(set) var errorMessage: String?

    public var selectedTier: ProvenanceLayerTier?
    public var peeledLayers: Set<ProvenanceLayerKey> = []

    public init(subject: EntityRef, client: CubbyClient) {
        self.subject = subject
        self.fetcher = { input in
            try await client.entityProvenanceGraph(input)
        }
    }

    /// Testable initializer accepting a synthetic graph loader without network I/O.
    public init(
        subject: EntityRef,
        fetcher: @escaping @Sendable (EntityProvenanceGraphInput) async throws -> EntityProvenanceGraphOutput
    ) {
        self.subject = subject
        self.fetcher = fetcher
    }

    public var visibleFacts: [ProvenanceFactRow] {
        facts.filter { Self.factMatchesTier($0, selectedTier: selectedTier) }
    }

    public var hasMore: Bool { nextCursor != nil }

    public func loadIfNeeded() async {
        guard graph == nil, !isLoading else { return }
        await reload()
    }

    public func reload() async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            let result = try await fetcher(
                EntityProvenanceGraphInput(entity: subject.entity, id: subject.id, pageSize: 16)
            )
            graph = result
            facts = result.facts
            nextCursor = result.page.nextCursor
        } catch {
            if !Task.isCancelled {
                errorMessage = error.localizedDescription
            }
        }
    }

    public func loadMore() async {
        guard let cursor = nextCursor, !isLoadingMore else { return }
        isLoadingMore = true
        errorMessage = nil
        defer { isLoadingMore = false }
        do {
            let page = try await fetcher(
                EntityProvenanceGraphInput(
                    entity: subject.entity, id: subject.id, cursor: cursor, pageSize: 16)
            )
            facts.append(contentsOf: page.facts)
            nextCursor = page.page.nextCursor
        } catch {
            if !Task.isCancelled {
                errorMessage = error.localizedDescription
            }
        }
    }

    public func toggleTier(_ tier: ProvenanceLayerTier) {
        selectedTier = selectedTier == tier ? nil : tier
    }

    public func togglePeelLayer(_ layer: ProvenanceLayerKey) {
        if peeledLayers.contains(layer) {
            peeledLayers.remove(layer)
        } else {
            peeledLayers.insert(layer)
        }
    }

    public func resetPeel() {
        peeledLayers.removeAll()
    }

    /// Compute the effective candidate once any peeled precedence layers are removed.
    public nonisolated static func resolvePeeledFact(
        _ fact: ProvenanceFactRow,
        peeledLayers: Set<ProvenanceLayerKey>
    ) -> PeeledProvenanceFact {
        let originalWinner = fact.candidates.first { $0.status == .won }
        if peeledLayers.isEmpty {
            return PeeledProvenanceFact(
                effectiveCandidate: originalWinner,
                effectiveValue: originalWinner?.value ?? fact.effectiveValue,
                changedByPeel: false
            )
        }
        let eligible = fact.candidates.filter { candidate in
            !peeledLayers.contains(candidate.layerKey)
                && candidate.status != .unset
                && candidate.status != .blocked
        }
        let nextWinner = eligible.first { $0.status == .won } ?? eligible.first
        let changed = originalWinner?.id != nextWinner?.id
        return PeeledProvenanceFact(
            effectiveCandidate: nextWinner,
            effectiveValue: nextWinner?.value,
            changedByPeel: changed
        )
    }

    public nonisolated static func factMatchesTier(
        _ fact: ProvenanceFactRow,
        selectedTier: ProvenanceLayerTier?
    ) -> Bool {
        guard let selectedTier else { return true }
        let activeWinningTier =
            fact.candidates.first { $0.status == .won }?.tier ?? fact.winningTier
        if activeWinningTier == selectedTier { return true }
        return fact.candidates.contains {
            $0.tier == selectedTier && $0.status != .unset && $0.status != .blocked
        }
    }

    /// Map one fact's ordered candidates onto `SourceStackLevel` rows for `SourceStackView`.
    public nonisolated static func sourceStackLevels(
        for fact: ProvenanceFactRow,
        peeledLayers: Set<ProvenanceLayerKey>
    ) -> [SourceStackLevel] {
        let peeled = resolvePeeledFact(fact, peeledLayers: peeledLayers)
        return fact.candidates.enumerated().map { index, candidate in
            let isPeeled = peeledLayers.contains(candidate.layerKey)
            let isEffective = peeled.effectiveCandidate?.id == candidate.id
            let status: SourceStackLevel.Status
            if isPeeled {
                status = .skipped
            } else if isEffective {
                status = .deciding
            } else if candidate.status == .blocked {
                status = .blocked
            } else {
                status = .skipped
            }
            let target = candidate.entityRef.map {
                SourceStackLevel.Target(entity: $0.entity, id: $0.id)
            }
            return SourceStackLevel(
                id: candidate.id,
                index: index,
                status: status,
                title: "\(candidate.sourceLabel) → \(candidate.value)",
                target: target
            )
        }
    }

    /// Build normalized concentric ring arc segments across non-empty tiers for Option A.
    public nonisolated static func ringSegments(
        for tiers: [ProvenanceTierRing]
    ) -> [ProvenanceRingSegment] {
        let active = tiers.filter {
            $0.winningCount > 0 || $0.fallbackCount > 0 || $0.sourceCount > 0
        }
        guard !active.isEmpty else { return [] }
        let totalWeight = active.reduce(0.0) { $0 + max(0.08, $1.weight) }
        let gap = active.count > 1 ? 0.012 : 0.0
        let usable = max(0.1, 1.0 - gap * Double(active.count))

        var segments: [ProvenanceRingSegment] = []
        var cursor = 0.0

        for ring in active {
            let sweep = max(0.04, (max(0.08, ring.weight) / totalWeight) * usable)
            let start = cursor
            let end = min(1.0, cursor + sweep)
            segments.append(
                ProvenanceRingSegment(
                    tier: ring.tier,
                    label: ring.label,
                    startFraction: start,
                    endFraction: end,
                    ringIndex: 0,
                    ring: ring
                ))
            if ring.winningCount > 0 {
                segments.append(
                    ProvenanceRingSegment(
                        tier: ring.tier,
                        label: ring.label,
                        startFraction: start,
                        endFraction: end,
                        ringIndex: 1,
                        ring: ring
                    ))
            }
            if ring.fallbackCount > 0 || ring.tier == .memberOverride {
                segments.append(
                    ProvenanceRingSegment(
                        tier: ring.tier,
                        label: ring.label,
                        startFraction: start,
                        endFraction: end,
                        ringIndex: 2,
                        ring: ring
                    ))
            }
            cursor = end + gap
        }
        return segments
    }
}

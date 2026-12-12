import CubbyAPI
import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

@Suite("Entity provenance model")
struct EntityProvenanceModelTests {
    private func samplePageJSON(nextCursor: String? = "cursor-2") -> String {
        let cursorJSON = nextCursor.map { "\"\($0)\"" } ?? "null"
        let hasMore = nextCursor != nil ? "true" : "false"
        return """
            {
              "subject": { "entityKind": "product", "entityId": "PRD-9J4K" },
              "title": "Synthetic Storm Shell",
              "evaluatedAt": "2026-12-05T12:00:00.000Z",
              "summary": {
                "totalFacts": 2,
                "resolvedFacts": 2,
                "unsetFacts": 0,
                "overriddenFacts": 1,
                "redactedSources": 0,
                "tiers": [
                  {
                    "tier": "member_override",
                    "label": "Member Overrides",
                    "winningCount": 1,
                    "fallbackCount": 0,
                    "weight": 0.4,
                    "sourceCount": 1,
                    "sampleSources": []
                  },
                  {
                    "tier": "primary_evidence",
                    "label": "Primary Evidence",
                    "winningCount": 1,
                    "fallbackCount": 1,
                    "weight": 0.6,
                    "sourceCount": 2,
                    "sampleSources": []
                  }
                ]
              },
              "layers": [
                { "key": "manual", "tier": "member_override", "label": "Member Override", "activeCount": 1, "fallbackCount": 0 },
                { "key": "photo", "tier": "primary_evidence", "label": "Photo & Tag Evidence", "activeCount": 0, "fallbackCount": 1 },
                { "key": "order", "tier": "primary_evidence", "label": "Order & Receipt", "activeCount": 1, "fallbackCount": 0 }
              ],
              "roles": [
                {
                  "role": "physical_owner",
                  "label": "Physical Owner",
                  "summary": "Synthetic Alex",
                  "state": "resolved",
                  "tier": "member_override",
                  "layerKey": "manual",
                  "sourceLabel": "Inventory INV-8P2M",
                  "sourceRef": { "entityKind": "inventory", "entityId": "INV-8P2M" },
                  "whyField": "owners",
                  "shares": [
                    { "partyRef": null, "partyName": "Synthetic Alex", "sharePercent": 100, "amountMinor": null }
                  ]
                }
              ],
              "facts": [
                {
                  "id": "owner",
                  "label": "Owner / Wearer",
                  "effectiveValue": "Synthetic Alex (Manual)",
                  "state": "resolved",
                  "winningLayer": "manual",
                  "winningTier": "member_override",
                  "whyField": "owners",
                  "candidates": [
                    {
                      "id": "ev:cand:1",
                      "layerKey": "manual",
                      "tier": "member_override",
                      "sourceLabel": "Member Override",
                      "value": "Synthetic Alex (Manual)",
                      "status": "won",
                      "reason": "Explicit override",
                      "entityRef": null,
                      "evidenceRef": "ev:dec:1",
                      "observedAt": null
                    },
                    {
                      "id": "ev:cand:2",
                      "layerKey": "photo",
                      "tier": "primary_evidence",
                      "sourceLabel": "Wardrobe Photo",
                      "value": "Synthetic Jordan (Photo)",
                      "status": "overridden",
                      "reason": "Photo evidence",
                      "entityRef": { "entityKind": "inventory", "entityId": "INV-8P2M" },
                      "evidenceRef": "ev:img:2",
                      "observedAt": null
                    }
                  ]
                }
              ],
              "sources": [],
              "page": {
                "cursor": null,
                "nextCursor": \(cursorJSON),
                "pageSize": 1,
                "totalFacts": 2,
                "hasMore": \(hasMore)
              }
            }
            """
    }

    @Test func decodesGraphAndComputesRingsAndLayerPeel() throws {
        let data = Data(samplePageJSON().utf8)
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let decoded = try decoder.decode(EntityProvenanceGraphOutput.self, from: data)

        #expect(decoded.subject.id == "PRD-9J4K")
        #expect(decoded.roles.first?.role == .physicalOwner)
        #expect(EntityProvenanceModel.applies(to: .product))
        #expect(EntityProvenanceModel.applies(to: .purchase))
        #expect(EntityProvenanceModel.applies(to: .expense))
        #expect(EntityProvenanceModel.applies(to: .inventory))
        #expect(!EntityProvenanceModel.applies(to: .recipe))

        let segments = EntityProvenanceModel.ringSegments(for: decoded.summary.tiers)
        #expect(!segments.isEmpty)
        #expect(segments.allSatisfy { $0.endFraction > $0.startFraction && $0.endFraction <= 1.0 })

        let ownerFact = try #require(decoded.facts.first)
        let baseline = EntityProvenanceModel.resolvePeeledFact(ownerFact, peeledLayers: [])
        #expect(baseline.effectiveValue == "Synthetic Alex (Manual)")
        #expect(!baseline.changedByPeel)

        let peeled = EntityProvenanceModel.resolvePeeledFact(ownerFact, peeledLayers: [.manual])
        #expect(peeled.effectiveValue == "Synthetic Jordan (Photo)")
        #expect(peeled.changedByPeel)

        let levels = EntityProvenanceModel.sourceStackLevels(for: ownerFact, peeledLayers: [.manual])
        #expect(levels.map(\.status) == [.skipped, .deciding])
        #expect(levels.last?.target?.id == "INV-8P2M")
    }

    @Test @MainActor func lazyLoadPaginationAndTierFiltering() async throws {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let page1 = try decoder.decode(
            EntityProvenanceGraphOutput.self, from: Data(samplePageJSON(nextCursor: "next-1").utf8))
        var mutablePage2 = try decoder.decode(
            EntityProvenanceGraphOutput.self, from: Data(samplePageJSON(nextCursor: nil).utf8))
        mutablePage2.facts = [
            try JSONValue.object([
                "id": "unit-price",
                "label": "Unit price",
                "effectiveValue": "$549.00",
                "state": "resolved",
                "winningLayer": "order",
                "winningTier": "primary_evidence",
                "whyField": "unitPrice",
                "candidates": [
                    [
                        "id": "ev:cand:3",
                        "layerKey": "order",
                        "tier": "primary_evidence",
                        "sourceLabel": "Order",
                        "value": "$549.00",
                        "status": "won",
                        "reason": .null,
                        "entityRef": .null,
                        "evidenceRef": .null,
                        "observedAt": .null,
                    ]
                ],
            ]).decoded()
        ]
        let page2 = mutablePage2

        actor Counter {
            var calls = 0
            func next() -> Int {
                calls += 1
                return calls
            }
        }
        let counter = Counter()

        let model = EntityProvenanceModel(
            subject: EntityRef(entity: .product, id: "PRD-9J4K"),
            fetcher: { input in
                _ = await counter.next()
                return input.cursor == nil ? page1 : page2
            }
        )

        #expect(model.graph == nil)
        #expect(await counter.calls == 0)

        await model.loadIfNeeded()
        #expect(model.facts.count == 1)
        #expect(model.hasMore)

        await model.loadMore()
        #expect(model.facts.count == 2)
        #expect(!model.hasMore)

        model.toggleTier(.memberOverride)
        #expect(model.visibleFacts.map(\.id) == ["owner"])
        model.toggleTier(.memberOverride)
        #expect(model.visibleFacts.count == 2)
    }

    @Test func resolvePeeledFactSelectsWonCandidateWhenNotFirst() throws {
        let fact: ProvenanceFactRow = try JSONValue.object([
            "id": "owner",
            "label": "Physical owner",
            "effectiveValue": "Synthetic Alex (Card Default)",
            "state": "resolved",
            "winningLayer": "bank",
            "winningTier": "bank_settlement",
            "whyField": "ownerLedgerPartyId",
            "candidates": [
                [
                    "id": "ev:cand:fallback",
                    "layerKey": "order",
                    "tier": "primary_evidence",
                    "sourceLabel": "Expense beneficiary",
                    "value": "beneficiary_none",
                    "status": "overridden",
                    "reason": "No beneficiary recorded",
                    "entityRef": .null,
                    "evidenceRef": .null,
                    "observedAt": .null,
                ],
                [
                    "id": "ev:cand:winner",
                    "layerKey": "bank",
                    "tier": "bank_settlement",
                    "sourceLabel": "Payment account default",
                    "value": "Synthetic Alex (Card Default)",
                    "status": "won",
                    "reason": "Payment account default enabled",
                    "entityRef": .null,
                    "evidenceRef": .null,
                    "observedAt": .null,
                ],
            ],
        ]).decoded()

        let baseline = EntityProvenanceModel.resolvePeeledFact(fact, peeledLayers: [])
        #expect(baseline.effectiveCandidate?.id == "ev:cand:winner")
        #expect(baseline.effectiveValue == "Synthetic Alex (Card Default)")
        #expect(!baseline.changedByPeel)

        let unrelatedPeel = EntityProvenanceModel.resolvePeeledFact(fact, peeledLayers: [.manual])
        #expect(unrelatedPeel.effectiveCandidate?.id == "ev:cand:winner")
        #expect(!unrelatedPeel.changedByPeel)

        let peeledWinner = EntityProvenanceModel.resolvePeeledFact(fact, peeledLayers: [.bank])
        #expect(peeledWinner.effectiveCandidate?.id == "ev:cand:fallback")
        #expect(peeledWinner.changedByPeel)
    }
}

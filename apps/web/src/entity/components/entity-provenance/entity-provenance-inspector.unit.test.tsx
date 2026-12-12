import type { EntityProvenanceGraphOutput } from "@cubby/schemas/field-explanation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { EntityProvenanceInspector } from "./entity-provenance-inspector";

function syntheticGraph(): EntityProvenanceGraphOutput {
  return {
    subject: { entityKind: "product", entityId: "PRD-9J4K" },
    title: "Synthetic Storm Shell",
    evaluatedAt: "2026-12-05T12:00:00.000Z",
    summary: {
      totalFacts: 3,
      resolvedFacts: 3,
      unsetFacts: 0,
      overriddenFacts: 2,
      redactedSources: 0,
      tiers: [
        {
          tier: "member_override",
          label: "Member Overrides",
          winningCount: 1,
          fallbackCount: 0,
          weight: 0.25,
          sourceCount: 1,
          sampleSources: [
            {
              label: "Member override",
              tier: "member_override",
              layerKey: "manual",
              entityRef: null,
              evidenceRef: "ev:dec:111111111111",
            },
          ],
        },
        {
          tier: "primary_evidence",
          label: "Primary Evidence",
          winningCount: 2,
          fallbackCount: 1,
          weight: 0.5,
          sourceCount: 2,
          sampleSources: [
            {
              label: "Shop Order SHO-8K2P",
              tier: "primary_evidence",
              layerKey: "order",
              entityRef: null,
              evidenceRef: "ev:ord:222222222222",
            },
          ],
        },
        {
          tier: "bank_settlement",
          label: "Bank & Settlement",
          winningCount: 0,
          fallbackCount: 1,
          weight: 0.15,
          sourceCount: 1,
          sampleSources: [],
        },
        {
          tier: "derived_rule",
          label: "Derived & Rules",
          winningCount: 0,
          fallbackCount: 0,
          weight: 0.1,
          sourceCount: 0,
          sampleSources: [],
        },
      ],
    },
    layers: [
      {
        key: "manual",
        tier: "member_override",
        label: "Member Override",
        activeCount: 1,
        fallbackCount: 0,
      },
      {
        key: "photo",
        tier: "primary_evidence",
        label: "Photo & Tag Evidence",
        activeCount: 1,
        fallbackCount: 1,
      },
      {
        key: "order",
        tier: "primary_evidence",
        label: "Order & Receipt",
        activeCount: 1,
        fallbackCount: 0,
      },
      {
        key: "bank",
        tier: "bank_settlement",
        label: "Bank & Settlement",
        activeCount: 0,
        fallbackCount: 1,
      },
      {
        key: "policy",
        tier: "derived_rule",
        label: "Category & Rules",
        activeCount: 0,
        fallbackCount: 0,
      },
    ],
    roles: [
      {
        role: "purchaser",
        label: "Purchaser",
        summary: "Synthetic Alex",
        state: "resolved",
        tier: "primary_evidence",
        layerKey: "order",
        sourceLabel: "Account VACCT-4Q1",
        sourceRef: null,
        whyField: null,
        shares: [
          {
            partyRef: null,
            partyName: "Synthetic Alex",
            sharePercent: 100,
            amountMinor: null,
          },
        ],
      },
      {
        role: "funder",
        label: "Funder",
        summary: "50% Synthetic Alex · 50% Synthetic Jordan",
        state: "mixed",
        tier: "bank_settlement",
        layerKey: "bank",
        sourceLabel: "Synthetic Joint Card",
        sourceRef: null,
        whyField: null,
        shares: [
          {
            partyRef: null,
            partyName: "Synthetic Alex",
            sharePercent: 50,
            amountMinor: 27450,
          },
          {
            partyRef: null,
            partyName: "Synthetic Jordan",
            sharePercent: 50,
            amountMinor: 27450,
          },
        ],
      },
      {
        role: "beneficiary",
        label: "Beneficiary",
        summary: "Synthetic Alex",
        state: "resolved",
        tier: "primary_evidence",
        layerKey: "order",
        sourceLabel: "ExpenseAttribution",
        sourceRef: null,
        whyField: null,
        shares: [
          {
            partyRef: null,
            partyName: "Synthetic Alex",
            sharePercent: 100,
            amountMinor: 54900,
          },
        ],
      },
      {
        role: "physical_owner",
        label: "Physical Owner",
        summary: "Synthetic Alex",
        state: "resolved",
        tier: "member_override",
        layerKey: "manual",
        sourceLabel: "Inventory INV-8P2M",
        sourceRef: null,
        whyField: null,
        shares: [
          {
            partyRef: null,
            partyName: "Synthetic Alex",
            sharePercent: 100,
            amountMinor: null,
          },
        ],
      },
    ],
    facts: [
      {
        id: "owner",
        label: "Owner / Wearer",
        effectiveValue: "Synthetic Alex (Manual)",
        state: "resolved",
        winningLayer: "manual",
        winningTier: "member_override",
        whyField: null,
        candidates: [
          {
            id: "ev:cand:111",
            layerKey: "manual",
            tier: "member_override",
            sourceLabel: "Member Override",
            value: "Synthetic Alex (Manual)",
            status: "won",
            reason: "Explicitly confirmed owner",
            entityRef: null,
            evidenceRef: "ev:dec:111",
            observedAt: null,
          },
          {
            id: "ev:cand:222",
            layerKey: "photo",
            tier: "primary_evidence",
            sourceLabel: "Wardrobe Photo",
            value: "Synthetic Jordan (Photo)",
            status: "overridden",
            reason: "Earlier photo assignment",
            entityRef: null,
            evidenceRef: "ev:img:222",
            observedAt: null,
          },
        ],
      },
      {
        id: "unit-price",
        label: "Unit price & spend",
        effectiveValue: "$549.00/ea",
        state: "resolved",
        winningLayer: "order",
        winningTier: "primary_evidence",
        whyField: null,
        candidates: [
          {
            id: "ev:cand:333",
            layerKey: "order",
            tier: "primary_evidence",
            sourceLabel: "Order Receipt",
            value: "$549.00/ea",
            status: "won",
            reason: "Itemized line",
            entityRef: null,
            evidenceRef: null,
            observedAt: null,
          },
          {
            id: "ev:cand:444",
            layerKey: "bank",
            tier: "bank_settlement",
            sourceLabel: "Bank Charge",
            value: "$598.41 lump",
            status: "overridden",
            reason: "Posted settlement",
            entityRef: null,
            evidenceRef: null,
            observedAt: null,
          },
        ],
      },
      {
        id: "location-stock",
        label: "Location & stock",
        effectiveValue: "Hall Closet · Qty 1",
        state: "resolved",
        winningLayer: "photo",
        winningTier: "primary_evidence",
        whyField: null,
        candidates: [
          {
            id: "ev:cand:555",
            layerKey: "photo",
            tier: "primary_evidence",
            sourceLabel: "Inventory INV-8P2M",
            value: "Hall Closet · Qty 1",
            status: "won",
            reason: "Counted in closet",
            entityRef: null,
            evidenceRef: null,
            observedAt: null,
          },
        ],
      },
    ],
    sources: [],
    page: {
      cursor: null,
      nextCursor: null,
      pageSize: 16,
      totalFacts: 3,
      hasMore: false,
    },
  };
}

afterEach(() => {
  cleanup();
});

describe("EntityProvenanceInspector (Option A + Option C)", () => {
  it("stays lazy while closed, then loads rings, filters by ring click, peels layers, and opens SourceStack drill-down", async () => {
    const fetchGraph = vi.fn(async () => syntheticGraph());
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={client}>
        <EntityProvenanceInspector
          entity="product"
          id="PRD-9J4K"
          fetchGraph={fetchGraph}
        />
      </QueryClientProvider>,
    );

    // 1. Lazy: never fetches while collapsed
    expect(fetchGraph).not.toHaveBeenCalled();
    expect(screen.getByText("Open provenance X-Ray")).toBeTruthy();

    // 2. Opening triggers lazy load
    fireEvent.click(screen.getByText("Open provenance X-Ray"));
    await waitFor(() => {
      expect(fetchGraph).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText("Influence rings")).toBeTruthy();
    expect(screen.getByText("Layer-Peel X-Ray")).toBeTruthy();
    expect(
      screen.getByText("50% Synthetic Alex · 50% Synthetic Jordan"),
    ).toBeTruthy();

    // 3. Option C layer peel: peeling "Member Override" exposes fallback "Synthetic Jordan (Photo)"
    const ownerValueBefore = document.querySelector(
      '[data-fact-effective-value="owner"]',
    );
    expect(ownerValueBefore?.textContent).toBe("Synthetic Alex (Manual)");

    const manualChip = document.querySelector('[data-layer-chip="manual"]');
    expect(manualChip).toBeTruthy();
    fireEvent.click(manualChip!);

    const ownerValueAfter = document.querySelector(
      '[data-fact-effective-value="owner"]',
    );
    expect(ownerValueAfter?.textContent).toBe("Synthetic Jordan (Photo)");
    expect(screen.getByText("Peeled fallback")).toBeTruthy();

    // Restore layers
    fireEvent.click(screen.getByText("Restore all layers"));
    expect(
      document.querySelector('[data-fact-effective-value="owner"]')
        ?.textContent,
    ).toBe("Synthetic Alex (Manual)");

    // 4. Option A ring filter: clicking Bank & Settlement filters X-Ray down to unit-price only
    const bankTierBtn = document.querySelector(
      '[data-tier-button="bank_settlement"]',
    );
    expect(bankTierBtn).toBeTruthy();
    fireEvent.click(bankTierBtn!);

    expect(document.querySelector('[data-fact-row="unit-price"]')).toBeTruthy();
    expect(
      document.querySelector('[data-fact-row="location-stock"]'),
    ).toBeNull();
    expect(document.querySelector("[data-ring-inspect]")).toBeTruthy();

    // Clear ring filter restores all rows
    fireEvent.click(screen.getByText("Clear ring filter"));
    expect(
      document.querySelector('[data-fact-row="location-stock"]'),
    ).toBeTruthy();

    // 5. Clicking fact opens SourceStack drill-down
    fireEvent.click(screen.getByText("Owner / Wearer"));
    expect(
      document.querySelector('[data-fact-drilldown="owner"]'),
    ).toBeTruthy();
    expect(screen.getByText("Explicitly confirmed owner")).toBeTruthy();
  });

  it("displays the winning candidate (not candidates[0]) when unpeeled and surfaces load-more errors inline", async () => {
    const base = syntheticGraph();
    const page1: EntityProvenanceGraphOutput = {
      ...base,
      facts: [
        {
          id: "owner",
          label: "Physical owner",
          effectiveValue: "Synthetic Alex (Card Default)",
          state: "resolved",
          winningLayer: "bank",
          winningTier: "bank_settlement",
          whyField: "ownerLedgerPartyId",
          candidates: [
            {
              id: "ev:cand:fallback-1",
              layerKey: "order",
              tier: "primary_evidence",
              sourceLabel: "Expense beneficiary",
              value: "beneficiary_none",
              status: "overridden",
              reason: "No beneficiary recorded",
              entityRef: null,
              evidenceRef: null,
              observedAt: null,
            },
            {
              id: "ev:cand:winner-2",
              layerKey: "bank",
              tier: "bank_settlement",
              sourceLabel: "Payment account default",
              value: "Synthetic Alex (Card Default)",
              status: "won",
              reason: "Payment account default enabled",
              entityRef: null,
              evidenceRef: null,
              observedAt: null,
            },
          ],
        },
      ],
      page: {
        cursor: null,
        nextCursor: "cursor-2",
        pageSize: 1,
        totalFacts: 2,
        hasMore: true,
      },
    };
    const page2: EntityProvenanceGraphOutput = {
      ...base,
      facts: [base.facts[1]!],
      page: {
        cursor: "cursor-2",
        nextCursor: null,
        pageSize: 1,
        totalFacts: 2,
        hasMore: false,
      },
    };

    let page2Attempts = 0;
    const fetchGraph = vi.fn(async (input: { cursor?: string }) => {
      if (!input.cursor) return page1;
      page2Attempts += 1;
      if (page2Attempts === 1) throw new Error("Synthetic pagination failure");
      return page2;
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={client}>
        <EntityProvenanceInspector
          entity="inventory"
          id="INV-8P2M"
          defaultOpen
          fetchGraph={fetchGraph}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(
        document.querySelector('[data-fact-effective-value="owner"]')
          ?.textContent,
      ).toBe("Synthetic Alex (Card Default)");
    });

    // Peeling an unrelated layer ("manual") keeps the winning candidate intact.
    fireEvent.click(document.querySelector('[data-layer-chip="manual"]')!);
    expect(
      document.querySelector('[data-fact-effective-value="owner"]')
        ?.textContent,
    ).toBe("Synthetic Alex (Card Default)");

    // Clicking "Load more facts" when page 2 fails renders an inline error banner with Retry.
    fireEvent.click(screen.getByText("Load more facts (1/2)"));
    expect(
      await screen.findByText("Unable to load additional provenance facts."),
    ).toBeTruthy();

    // Retrying succeeds and appends page 2.
    fireEvent.click(screen.getByText("Retry"));
    await waitFor(() => {
      expect(
        document.querySelector('[data-fact-row="unit-price"]'),
      ).toBeTruthy();
    });
    expect(
      document.querySelector("[data-provenance-load-more-error]"),
    ).toBeNull();
  });
});

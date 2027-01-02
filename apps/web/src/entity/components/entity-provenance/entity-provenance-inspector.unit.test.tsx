import type { DataQuality } from "@cubby/schemas/data-quality";
import {
  type EntityProvenanceGraphOutput,
  type FieldExplanationOutput,
  fieldExplanationOutput,
} from "@cubby/schemas/field-explanation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { mock } from "~/lib/test/mock-schema";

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
        whyField: "price",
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

const quality: DataQuality = {
  status: "needs_data",
  score: 67,
  passed: 2,
  missing: 1,
  exempt: 1,
  facets: [],
  gaps: [
    {
      check: "product_category",
      facet: "identity",
      kind: "missing",
      targetType: "product",
      targetId: "PRD-9J4K",
      message: "Category missing",
    },
  ],
  exceptions: [
    {
      check: "product_external_id",
      reason: "not_issued",
      note: "No code issued",
      targetType: "product",
      targetId: "PRD-9J4K",
      state: "active",
    },
  ],
  relatedGaps: [],
  relatedExceptions: [],
};

type BreakdownCheck = NonNullable<
  FieldExplanationOutput["qualityBreakdown"]
>["checks"][number];
const explained = (
  check: string,
  label: string,
  state: BreakdownCheck["state"],
  overrides: Partial<BreakdownCheck> = {},
): BreakdownCheck => ({
  check,
  label,
  facet: "identity",
  kind: "missing",
  weight: 1,
  scoreCap: 100,
  state,
  stateLabel:
    state === "gap"
      ? "Missing data"
      : state === "excepted"
        ? "Accepted exception"
        : "Satisfied",
  weightLabel: "Check",
  description: `${label} synthetic description`,
  exceptionReasons: [],
  ...overrides,
});

function syntheticExplanation(): FieldExplanationOutput {
  return {
    ...mock(fieldExplanationOutput, {
      overrides: {
        subject: { entityKind: "product", entityId: "PRD-9J4K" },
        field: "dataQuality",
        label: "Quality",
        evaluatedAt: "2026-12-05T12:00:00.000Z",
        interpretation: undefined,
        resolutionEvidence: null,
        currentQualityControls: undefined,
        imageChain: undefined,
        origin: undefined,
        sources: [],
        actions: [],
      },
    }),
    qualityBreakdown: {
      status: "needs_data",
      score: 67,
      passed: 2,
      missing: 1,
      exempt: 1,
      weightedScore: null,
      scoreCap: null,
      expectedWeight: 3,
      satisfiedWeight: 2,
      summary: "1 unresolved: Category.",
      checks: [
        explained("product_name", "Name", "satisfied"),
        explained("product_price", "Valuation price", "satisfied", {
          facet: "ledger",
        }),
        explained("product_category", "Category", "gap"),
        explained("product_external_id", "External ID", "excepted"),
        explained("product_orphaned", "Retaining evidence", "satisfied", {
          kind: "defect",
          weight: 0,
          weightLabel: "Diagnostic",
        }),
      ],
    },
  };
}

const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });
const effective = (fact: string) =>
  document.querySelector(`[data-fact-effective-value="${fact}"]`)?.textContent;

afterEach(() => {
  cleanup();
});

describe("EntityProvenanceInspector (Hybrid C · 3-lens)", () => {
  it("draws the quality strip from the record and loads nothing until a lens opens", async () => {
    const fetchGraph = vi.fn(async () => syntheticGraph());
    const fetchExplanation = vi.fn(async () => syntheticExplanation());
    render(
      <QueryClientProvider client={client()}>
        <EntityProvenanceInspector
          entity="product"
          id="PRD-9J4K"
          quality={quality}
          fetchGraph={fetchGraph}
          fetchExplanation={fetchExplanation}
        />
      </QueryClientProvider>,
    );

    expect(document.querySelector("[data-quality-score]")?.textContent).toBe(
      "67/100",
    );
    expect(screen.getByText("2 passed")).toBeTruthy();
    expect(
      [...document.querySelectorAll("[data-score-segment]")].map((segment) =>
        segment.getAttribute("data-segment-state"),
      ),
    ).toEqual(["essential_gap", "pass", "exempt"]);
    expect(fetchGraph).not.toHaveBeenCalled();
    expect(fetchExplanation).not.toHaveBeenCalled();
    expect(document.querySelector("[data-contribution-ledger]")).toBeNull();

    fireEvent.click(document.querySelector('[data-lens-button="overview"]')!);
    await waitFor(() => {
      expect(
        document.querySelector('[data-lens-body="overview"]'),
      ).toBeTruthy();
    });
    expect(fetchGraph).toHaveBeenCalledTimes(1);
    expect(fetchExplanation).toHaveBeenCalledTimes(1);

    // Once explained, the bar draws one segment per counted check.
    expect(document.querySelectorAll("[data-score-segment]").length).toBe(4);
    // Facts carry their field's points; loose checks get their own rows.
    const price = document.querySelector(
      '[data-contribution-row="unit-price"] [data-contribution]',
    );
    expect(price?.getAttribute("data-contribution")).toBe("pass");
    expect(price?.textContent).toContain("+33");
    expect(
      document
        .querySelector(
          '[data-contribution-row="product_category"] [data-contribution]',
        )
        ?.textContent?.startsWith("0/33"),
    ).toBe(true);
    expect(
      document
        .querySelector(
          '[data-contribution-row="product_external_id"] [data-contribution]',
        )
        ?.getAttribute("data-contribution"),
    ).toBe("exempt");
    // A satisfied diagnostic stays out of the ledger.
    expect(
      document.querySelector('[data-contribution-row="product_orphaned"]'),
    ).toBeNull();
    expect(
      screen.getByText("50% Synthetic Alex · 50% Synthetic Jordan"),
    ).toBeTruthy();

    // A bar segment highlights and opens the row it lands on.
    fireEvent.click(
      document.querySelector('[data-score-segment="product_category"]')!,
    );
    const category = document.querySelector(
      '[data-contribution-row="product_category"]',
    );
    expect(category?.hasAttribute("data-highlighted")).toBe(true);
    expect(
      document.querySelector('[data-check-controls="product_category"]'),
    ).toBeTruthy();
    expect(screen.getByText("Category synthetic description")).toBeTruthy();

    // Expanding a fact shows its waterfall.
    fireEvent.click(screen.getByText("Owner / Wearer"));
    expect(
      document.querySelector('[data-fact-drilldown="owner"]'),
    ).toBeTruthy();
    expect(screen.getByText("Explicitly confirmed owner")).toBeTruthy();
    // The price fact keeps its field explanation and its check's credit.
    fireEvent.click(screen.getByText("Unit price & spend"));
    expect(document.querySelector('[data-fact-why="price"]')).toBeTruthy();
  });

  it("peels layers in the Layers lens and cascades fallbacks into the ledger", async () => {
    render(
      <QueryClientProvider client={client()}>
        <EntityProvenanceInspector
          entity="product"
          id="PRD-9J4K"
          quality={quality}
          defaultLens="layers"
          fetchGraph={async () => syntheticGraph()}
          fetchExplanation={async () => syntheticExplanation()}
        />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(effective("owner")).toBe("Synthetic Alex (Manual)");
    });
    expect(
      [...document.querySelectorAll("[data-layer-band]")].map((band) =>
        band.getAttribute("data-layer-band"),
      ),
    ).toEqual(["member", "evidence", "bank", "inherited", "derived"]);

    fireEvent.click(document.querySelector('[data-layer-peel="member"]')!);
    expect(effective("owner")).toBe("Synthetic Jordan (Photo)");
    expect(
      document.querySelector('[data-peeled-fallback="owner"]')?.textContent,
    ).toContain("Peeled fallback");
    // Peeling Primary Evidence exposes the bank settlement under the price.
    fireEvent.click(document.querySelector('[data-layer-peel="evidence"]')!);
    expect(effective("unit-price")).toBe("$598.41 lump");

    fireEvent.click(screen.getByText("Restore all layers"));
    expect(effective("owner")).toBe("Synthetic Alex (Manual)");
    expect(effective("unit-price")).toBe("$549.00/ea");
    expect(document.querySelector("[data-peeled-fallback]")).toBeNull();
  });

  it("highlights the fields a source supplies or shadows in the By Source lens", async () => {
    render(
      <QueryClientProvider client={client()}>
        <EntityProvenanceInspector
          entity="product"
          id="PRD-9J4K"
          quality={quality}
          defaultLens="sources"
          fetchGraph={async () => syntheticGraph()}
          fetchExplanation={async () => syntheticExplanation()}
        />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(document.querySelector('[data-lens-body="sources"]')).toBeTruthy();
    });
    const sourceButton = (label: string) => {
      const sources = screen.getByRole("list", {
        name: "Contributing sources",
      });
      const card = within(sources)
        .getAllByRole("listitem")
        .find((item) => within(item).queryByText(label, { exact: true }));
      if (!card) throw new Error(`Source card is missing: ${label}`);
      return within(card).getByRole("button");
    };
    const receipt = sourceButton("Order Receipt");
    expect(receipt).toHaveTextContent("+33.3 pts");

    fireEvent.click(receipt);
    expect(
      document
        .querySelector('[data-contribution-row="unit-price"]')
        ?.hasAttribute("data-highlighted"),
    ).toBe(true);
    expect(
      document
        .querySelector('[data-contribution-row="location-stock"]')
        ?.hasAttribute("data-dimmed"),
    ).toBe(true);

    fireEvent.click(sourceButton("Bank Charge"));
    expect(
      document.querySelector('[data-contribution-row="unit-price"]')
        ?.textContent,
    ).toContain("Shadowed: Bank Charge stands below the winner");

    // Peeling Primary Evidence hands the price to the bank charge.
    fireEvent.click(sourceButton("Bank Charge"));
    fireEvent.click(document.querySelector('[data-lens-button="layers"]')!);
    fireEvent.click(document.querySelector('[data-layer-peel="evidence"]')!);
    fireEvent.click(document.querySelector('[data-lens-button="sources"]')!);
    expect(sourceButton("Bank Charge")).toHaveTextContent("Supplies 1");
  });

  it("displays the winning candidate (not candidates[0]) and surfaces load-more errors inline", async () => {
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

    render(
      <QueryClientProvider client={client()}>
        <EntityProvenanceInspector
          entity="inventory"
          id="INV-8P2M"
          defaultLens="layers"
          fetchGraph={fetchGraph}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(effective("owner")).toBe("Synthetic Alex (Card Default)");
    });
    // Without record quality there is no score strip or bar.
    expect(document.querySelector("[data-quality-score]")).toBeNull();
    expect(document.querySelector("[data-score-bar]")).toBeNull();

    // Peeling a layer that does not decide keeps the winning candidate.
    fireEvent.click(document.querySelector('[data-layer-peel="evidence"]')!);
    expect(effective("owner")).toBe("Synthetic Alex (Card Default)");

    fireEvent.click(screen.getByText("Load more facts (1/2)"));
    expect(
      await screen.findByText("Couldn't load additional provenance facts."),
    ).toBeTruthy();

    fireEvent.click(screen.getByText("Retry"));
    await waitFor(() => {
      expect(
        document.querySelector('[data-contribution-row="unit-price"]'),
      ).toBeTruthy();
    });
    expect(
      document.querySelector("[data-provenance-load-more-error]"),
    ).toBeNull();
  });
});

import type { AiLadderOverview, AiModelPricingItem } from "@cubby/schemas/ai";
import {
  CHAT_PROVIDERS,
  DECISION_MODEL,
  EXTRACTION_MODEL,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { AiLaddersMatrix } from "./ai-ladders-matrix";

function makeOverview(
  overrides: Partial<AiLadderOverview> = {},
): AiLadderOverview {
  const usable = {
    spentUsd: 0.35,
    state: "available" as const,
    until: null,
    reason: null,
    availability: { usable: true, blocker: null, until: null },
  };
  const pricingItems: AiModelPricingItem[] = [
    {
      provider: "anthropic",
      model: CHAT_PROVIDERS.anthropic.models.standard,
      role: "chat",
      inputPerMillion: 3,
      outputPerMillion: 15,
      cacheReadPerMillion: 0.3,
      cacheWritePerMillion: 3.75,
      tiers: [],
      pricingSource: "pi_sdk",
      chatTiers: ["standard"],
      vision: null,
      neuronsPerMillionInputTokens: null,
    },
    {
      provider: "cloudflare",
      model: EXTRACTION_MODEL,
      role: "extraction",
      inputPerMillion: 0.1,
      outputPerMillion: 0,
      cacheReadPerMillion: null,
      cacheWritePerMillion: null,
      tiers: [],
      pricingSource: "provider_list",
      chatTiers: [],
      vision: false,
      neuronsPerMillionInputTokens: 9_091,
    },
    {
      provider: "cloudflare",
      model: VISION_DECISION_MODEL,
      role: "decision",
      inputPerMillion: null,
      outputPerMillion: null,
      cacheReadPerMillion: null,
      cacheWritePerMillion: null,
      tiers: [],
      pricingSource: null,
      chatTiers: [],
      vision: true,
      neuronsPerMillionInputTokens: 21_818,
    },
    {
      provider: "google-ai-studio",
      model: DECISION_MODEL,
      role: "decision",
      inputPerMillion: 0.15,
      outputPerMillion: 0.6,
      cacheReadPerMillion: 0.0375,
      cacheWritePerMillion: null,
      tiers: [],
      pricingSource: "models.dev",
      chatTiers: [],
      vision: false,
      neuronsPerMillionInputTokens: null,
    },
  ];
  return {
    days: 7,
    rawRetentionDays: 14,
    buckets: ["2026-12-19", "2026-12-20"],
    funding: {
      windowStart: "2026-12-20T00:00:00.000Z",
      windowEnd: "2026-12-20T06:00:00.000Z",
      waiting: { runs: 0, work: 0, resumeAt: null },
      credit: {
        spentUsd: 1.2,
        state: "refused",
        until: "2026-12-20T12:00:00.000Z",
        reason: "Credit balance too low",
        availability: {
          usable: false,
          blocker: "provider_refused",
          until: "2026-12-20T12:00:00.000Z",
        },
      },
      openaiCredit: usable,
      googleCredit: usable,
      plan: {
        spentUsd: 0.8,
        state: "available",
        until: null,
        reason: null,
        availability: { usable: true, blocker: null, until: null },
      },
    },
    workersAi: {
      day: "2026-12-20",
      neuronsUsed: 3250,
      dailyIncludedNeurons: 10_000,
      usdPerNeuron: 0.000011,
    },
    pricing: { catalogAvailable: true, items: pricingItems },
    benchmarks: [
      {
        purpose: "mail_import",
        runs: 10,
        calls: 100,
        inputTokens: 100_000,
        outputTokens: 50_000,
        cacheReadTokens: 4_000_000,
        cacheWriteTokens: 600_000,
      },
    ],
    summary: [
      {
        day: "2026-12-20",
        feature: "field-suggestion",
        provider: "google-ai-studio",
        model: DECISION_MODEL,
        transport: "gateway",
        operation: "suggestFields",
        jobKind: null,
        jobId: null,
        cacheStatus: null,
        applicationCacheStatus: null,
        count: 42,
        inputTokens: 84_000,
        outputTokens: 4_200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        durationMs: 9_000,
        chargedCost: 0,
        standardCost: 0.02,
        chargedUnpricedCount: 0,
        standardUnpricedCount: 0,
        failedWithoutUsageCount: 0,
        billingReasons: ["subscriber_credit"],
        standardCostSplit: {
          input: 0.015,
          cacheWrite: 0,
          cacheRead: 0,
          output: 0.005,
          unsplitCost: 0,
          unsplitCount: 0,
        },
        savings: 0.02,
        savingsByReason: {
          plan: 0,
          subscriberCredit: 0.02,
          cache: 0,
          discount: 0,
        },
        comparedCalls: 42,
      },
    ],
    health: [
      {
        ladderId: "text_decision",
        rungId: `text_decision:${DECISION_MODEL}`,
        observedCalls: 42,
        failedCalls: 1,
        p95DurationMs: 420,
        dailyFailedCalls: { "2026-12-20": 1 },
      },
    ],
    ...overrides,
  };
}

it("renders ladders, Workers AI neuron pool, explicit zero vs unpriced rates, and opens the rung inspector", async () => {
  await page.viewport(1366, 850);
  const harness = createBrowserTestHarness();
  try {
    const overview = makeOverview();
    harness.queryClient.setDefaultOptions({
      queries: { staleTime: Infinity, retry: false },
    });
    harness.queryClient.setQueryData(
      ai.usageRecent.queryKey({
        limit: 50,
        filters: { rung: "chat:credit" },
      }),
      { items: [] },
    );

    render(<AiLaddersMatrix overview={overview} />, {
      wrapper: harness.wrapper,
    });

    expect(await screen.findByText("Frontier Chat")).toBeVisible();
    expect(screen.getByText("Text Decisions")).toBeVisible();
    expect(screen.getByText("3,250 / 10,000 neurons")).toBeVisible();
    expect(screen.getByText("Free-only stop")).toBeVisible();
    expect(screen.getByText("$0.10 / $0")).toBeVisible();
    expect(screen.getByText("unpriced")).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Collapse all" })).toBeVisible();
    expect(screen.getByText("Grand total")).toBeVisible();

    // Open inspector on Claude credit rung
    fireEvent.click(screen.getByRole("button", { name: /Claude credit/ }));
    await waitFor(() => {
      expect(screen.getByText("Active funding refusal")).toBeVisible();
      expect(screen.getByText("Credit balance too low")).toBeVisible();
      expect(screen.getByText(/Email import:/)).toBeVisible();
    });
  } finally {
    harness.dispose();
  }
});

it("shows unavailable state instead of zero when Workers AI neuron storage is absent", async () => {
  await page.viewport(1366, 850);
  const harness = createBrowserTestHarness();
  try {
    const overview = makeOverview({
      workersAi: {
        day: "2026-12-20",
        neuronsUsed: null,
        dailyIncludedNeurons: 10_000,
        usdPerNeuron: 0.000011,
      },
    });
    render(<AiLaddersMatrix overview={overview} />, {
      wrapper: harness.wrapper,
    });
    expect(await screen.findByText("Storage unavailable")).toBeVisible();
  } finally {
    harness.dispose();
  }
});

it("dispatches resetFundingRefusal on Retry and offers ChatGPT usage link for plan limits", async () => {
  await page.viewport(1366, 850);
  const harness = createBrowserTestHarness();
  const calls: unknown[] = [];
  const base = makeOverview({
    funding: {
      ...makeOverview().funding,
      plan: {
        spentUsd: 0.5,
        state: "paused",
        until: null,
        reason: "synthetic quota refusal",
        availability: { usable: false, blocker: "plan_limit", until: null },
      },
    },
  });
  const restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "aiFunding.resetFundingRefusal") {
      calls.push(input);
      return {
        ok: true,
        data: {
          ...base.funding,
          credit: {
            spentUsd: 1.2,
            state: "available" as const,
            until: null,
            reason: null,
            availability: { usable: true, blocker: null, until: null },
          },
        },
      };
    }
    throw new Error(`Unexpected ${operation}`);
  });
  try {
    render(<AiLaddersMatrix overview={base} />, { wrapper: harness.wrapper });
    expect(await screen.findByText("Usage limit")).toBeVisible();
    expect(screen.getByRole("button", { name: "Usage" })).toHaveAttribute(
      "href",
      "https://chatgpt.com/settings/usage",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(calls).toEqual([{ source: "credit" }]));
  } finally {
    restore();
    harness.dispose();
  }
});

it("fits inside 1280px layout without horizontal clipping and renders uncached snapshot Liveline across multi-hour calls", async () => {
  await page.viewport(1280, 800);
  const harness = createBrowserTestHarness();
  const restore = overrideOperationDispatch(async (operation) => {
    if (operation === "ai.usageRecent") {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return {
        ok: true,
        data: {
          items: [
            {
              id: "call-1",
              feature: "field-suggestion",
              provider: "google-ai-studio",
              model: DECISION_MODEL,
              operation: "suggestFields",
              jobKind: null,
              jobId: null,
              cacheStatus: null,
              applicationCacheStatus: null,
              transport: "gateway" as const,
              inputTokens: 1_000,
              outputTokens: 50,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              attempt: 1,
              status: "succeeded" as const,
              gatewayLogId: null,
              standardCost: 0.0001,
              chargedCost: 0,
              costEvidence: null,
              durationMs: 280,
              entityKind: null,
              entityId: null,
              createdAt: new Date("2026-12-20T10:00:00.000Z"),
            },
            {
              id: "call-2",
              feature: "field-suggestion",
              provider: "google-ai-studio",
              model: DECISION_MODEL,
              operation: "suggestFields",
              jobKind: null,
              jobId: null,
              cacheStatus: null,
              applicationCacheStatus: null,
              transport: "gateway" as const,
              inputTokens: 1_000,
              outputTokens: 50,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              attempt: 1,
              status: "succeeded" as const,
              gatewayLogId: null,
              standardCost: 0.0001,
              chargedCost: 0,
              costEvidence: null,
              durationMs: 420,
              entityKind: null,
              entityId: null,
              createdAt: new Date("2026-12-20T12:00:00.000Z"),
            },
          ],
        },
      };
    }
    throw new Error(`Unexpected ${operation}`);
  });
  try {
    const overview = makeOverview();

    const { container } = render(
      <div className="max-w-[1040px]">
        <AiLaddersMatrix overview={overview} />
      </div>,
      { wrapper: harness.wrapper },
    );

    expect(await screen.findByText("Frontier Chat")).toBeVisible();
    const table = container.querySelector("table");
    const scroller = table?.parentElement;
    expect(table).not.toBeNull();
    expect(scroller).not.toBeNull();
    expect(table!.scrollWidth).toBeLessThanOrEqual(scroller!.clientWidth + 1);

    fireEvent.click(
      screen.getByRole("button", { name: /#1\s*Gemini Decisions/ }),
    );
    await waitFor(() => {
      expect(screen.getByText(/2 recent calls · Snapshot/)).toBeVisible();
      const card = document.querySelector("[data-slot='liveline-card']");
      expect(card?.getAttribute("data-streaming")).toBe("idle");
      expect(
        card?.querySelector("[data-slot='liveline-static'] svg polyline"),
      ).not.toBeNull();
    });

    // Verify mobile viewport and dark color scheme render without throwing.
    document.documentElement.classList.add("dark");
    await page.viewport(375, 812);
    expect(
      screen.getByText("Workers AI free pool (2026-12-20 UTC)"),
    ).toBeVisible();
  } finally {
    document.documentElement.classList.remove("dark");
    restore();
    harness.dispose();
  }
});

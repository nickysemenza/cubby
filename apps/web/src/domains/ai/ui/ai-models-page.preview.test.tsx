import type { AiModelPricingItem } from "@cubby/schemas/ai";
import {
  DECISION_MODEL,
  EXTRACTION_MODEL,
  STANDARD_MODEL,
} from "@cubby/schemas/values/ai/models";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AI_USAGE_DEFAULT_DAYS } from "~/domains/system/ui/infra-search";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { AiModelsPage } from "./ai-models-page";

it("shows unused models and distinguishes an unknown rate from an explicit zero", async () => {
  await page.viewport(1366, 850);
  const harness = createBrowserTestHarness();
  try {
    const rate: AiModelPricingItem = {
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
      vision: true,
      neuronsPerMillionInputTokens: null,
    };
    harness.queryClient.setDefaultOptions({
      queries: { staleTime: Infinity, retry: false },
    });
    harness.queryClient.setQueryData(ai.modelPricing.queryKey({}), {
      catalogAvailable: true,
      items: [
        rate,
        {
          ...rate,
          model: "synthetic",
          role: "chat",
          provider: "example",
          inputPerMillion: null,
          outputPerMillion: null,
          pricingSource: null,
        },
      ],
    });
    harness.queryClient.setQueryData(
      ai.usageSummary.queryKey({ days: AI_USAGE_DEFAULT_DAYS }),
      { items: [] },
    );
    harness.queryClient.setQueryData(
      ai.runUsageBenchmarks.queryKey({ days: AI_USAGE_DEFAULT_DAYS }),
      { items: [] },
    );
    render(<AiModelsPage />, { wrapper: harness.wrapper });
    expect(await screen.findByText(rate.model)).toBeVisible();
    expect(screen.getByText(/example · Frontier/)).toBeVisible();
    expect(screen.getAllByText("No usage")).toHaveLength(2);
    expect(screen.getAllByText("unpriced")).toHaveLength(2);
    expect(screen.getByText(/^\$0(\.0+)?$/)).toBeVisible();
  } finally {
    harness.dispose();
  }
});

it("extrapolates per-run-type and per-1k-decision costs for unused models", async () => {
  await page.viewport(1440, 850);
  const harness = createBrowserTestHarness();
  try {
    const frontier: AiModelPricingItem = {
      provider: "openai",
      model: STANDARD_MODEL,
      role: "chat",
      inputPerMillion: 1,
      outputPerMillion: 5,
      cacheReadPerMillion: 0.05,
      cacheWritePerMillion: 1.25,
      tiers: [],
      pricingSource: "pi_sdk",
      chatTiers: ["standard"],
      vision: null,
      neuronsPerMillionInputTokens: null,
    };
    const decision: AiModelPricingItem = {
      provider: "typesafe",
      model: DECISION_MODEL,
      role: "decision",
      inputPerMillion: 0.042,
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: null,
      tiers: [],
      pricingSource: "models.dev",
      chatTiers: [],
      vision: false,
      neuronsPerMillionInputTokens: null,
    };
    harness.queryClient.setDefaultOptions({
      queries: { staleTime: Infinity, retry: false },
    });
    harness.queryClient.setQueryData(ai.modelPricing.queryKey({}), {
      catalogAvailable: true,
      items: [frontier, decision],
    });
    harness.queryClient.setQueryData(
      ai.usageSummary.queryKey({ days: AI_USAGE_DEFAULT_DAYS }),
      {
        items: [
          {
            day: "2026-12-20",
            feature: "field-suggestion",
            provider: "typesafe",
            model: DECISION_MODEL,
            transport: "gateway",
            operation: "suggestFields.product.brandId",
            jobKind: null,
            jobId: null,
            cacheStatus: null,
            applicationCacheStatus: null,
            count: 100,
            inputTokens: 200_000,
            outputTokens: 10_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            durationMs: 5_000,
            chargedCost: 0.0084,
            standardCost: 0.0084,
            chargedUnpricedCount: 0,
            standardUnpricedCount: 0,
            failedWithoutUsageCount: 0,
            standardCostSplit: {
              input: 0.0084,
              cacheWrite: 0,
              cacheRead: 0,
              output: 0,
              unsplitCost: 0,
              unsplitCount: 0,
            },
            savings: 0,
            savingsByReason: {
              plan: 0,
              subscriberCredit: 0,
              cache: 0,
              discount: 0,
            },
            comparedCalls: 100,
          },
        ],
      },
    );
    harness.queryClient.setQueryData(
      ai.runUsageBenchmarks.queryKey({ days: AI_USAGE_DEFAULT_DAYS }),
      {
        items: [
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
      },
    );
    render(<AiModelsPage />, { wrapper: harness.wrapper });
    expect(await screen.findByText("Estimated")).toBeVisible();
    expect(screen.getByText("Email import")).toBeVisible();
    expect(screen.getByText("1k decisions")).toBeVisible();
    // Frontier model: (10k*1 + 5k*5 + 400k*0.05 + 60k*1.25)/1e6 = $0.1300 / run -> compact "$0.13" with exact tooltip
    const runCell = screen.getByRole("button", { name: "Exact: $0.1300" });
    expect(runCell).toHaveTextContent("$0.13");
    expect(runCell).toBeVisible();
    expect(runCell.closest("td")?.className).toContain("bg-chart-seq-5");
    // Decision model: (2k*0.042)*1000/1e6 = $0.0840 / 1k decisions -> compact "$0.08" (cheapest -> pale heat bucket)
    const decisionCell = screen.getAllByRole("button", {
      name: "Exact: $0.0840",
    })[0];
    expect(decisionCell).toHaveTextContent("$0.08");
    expect(decisionCell).toBeVisible();
    expect(decisionCell?.closest("td")?.className).toContain("bg-chart-seq-2");
    // Frontier model on 1k decisions: (2k*1 + 100*5)*1000/1e6 = $2.5000 -> compact "$2.50" (highest -> deepest heat bucket)
    const frontierDecisionCell = screen.getByRole("button", {
      name: "Exact: $2.5000",
    });
    expect(frontierDecisionCell).toHaveTextContent("$2.50");
    expect(frontierDecisionCell).toBeVisible();
    expect(frontierDecisionCell.closest("td")?.className).toContain(
      "bg-chart-seq-5",
    );
    expect(
      screen.getByText(/Est\. \/ Email import · avg of 10 runs/),
    ).toBeVisible();
  } finally {
    harness.dispose();
  }
});

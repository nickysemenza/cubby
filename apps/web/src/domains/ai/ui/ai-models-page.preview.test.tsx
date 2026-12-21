import type { AiModelPricingItem } from "@cubby/schemas/ai";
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
      model: "@cf/cloudflare/clairic-flash",
      role: "extraction",
      inputPerMillion: 0.1,
      outputPerMillion: 0,
      cacheReadPerMillion: null,
      cacheWritePerMillion: null,
      tiers: [],
      pricingSource: "workers_ai_fallback",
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

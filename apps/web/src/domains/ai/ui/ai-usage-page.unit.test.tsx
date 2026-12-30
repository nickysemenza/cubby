import type { AiUsageSummaryRow, AiModelPricingItem } from "@cubby/schemas/ai";
import {
  CHAT_PROVIDERS,
  DECISION_MODEL,
  FAST_MODEL,
  STANDARD_MODEL,
} from "@cubby/schemas/values/ai/models";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { entityPreviewQueryOptions } from "~/entity/entity-query";
import { householdLocalDate } from "~/lib/household-date";
import { formatCompactAiCost } from "~/lib/number-format";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import * as echart from "~/ui/data-ink/echarts";

import { extrapolateModelCost, modelCosts } from "./ai-ladders-model";
import { AiUsageChart } from "./ai-usage-chart";
import { aiUsageSummaryRowId, UsageEntityLink } from "./ai-usage-page";

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  harness.dispose();
});

function seedProduct(id: string, name: string) {
  const options = entityPreviewQueryOptions("product", id);
  harness.queryClient.setQueryDefaults(options.queryKey, {
    staleTime: Number.POSITIVE_INFINITY,
  });
  harness.queryClient.setQueryData(options.queryKey, {
    id,
    name,
    displayImages: [],
  });
}

describe("UsageEntityLink", () => {
  it("renders the fallback, not a link, when entityId is a raw uuid", () => {
    render(
      <UsageEntityLink
        row={{
          entityKind: "product",
          entityId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
        }}
      />,
      { wrapper: harness.wrapper },
    );

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByText(/^product · 3fa85f64/)).toBeInTheDocument();
  });

  it("renders a real entity detail link for a matching public shortcode", () => {
    seedProduct("PRD-4K7M", "Fixture product");

    render(
      <UsageEntityLink row={{ entityKind: "product", entityId: "PRD-4K7M" }} />,
      { wrapper: harness.wrapper },
    );

    expect(
      screen.getByRole("link", { name: "Fixture product" }),
    ).toHaveAttribute("href", "/products/PRD-4K7M");
  });

  it("renders the fallback when the shortcode's type does not match entityKind", () => {
    render(
      <UsageEntityLink row={{ entityKind: "product", entityId: "LOC-4K7M" }} />,
      { wrapper: harness.wrapper },
    );

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });
});

it("keeps distinct SQL job groups separate in the table row model", () => {
  const common = {
    day: "2026-01-01",
    feature: "synthetic",
    provider: "openai",
    model: FAST_MODEL,
    transport: "gateway",
    operation: "synthetic.generate",
    jobKind: "synthetic-job",
    cacheStatus: null,
    applicationCacheStatus: null,
  } satisfies Omit<Parameters<typeof aiUsageSummaryRowId>[0], "jobId">;
  const ids = ["synthetic-first-job", "synthetic-second-job"].map((jobId) =>
    aiUsageSummaryRowId({ ...common, jobId }),
  );
  expect(new Set(ids).size).toBe(2);
});

function usageFixture(): AiUsageSummaryRow {
  const today = householdLocalDate();
  return {
    day: today,
    feature: "receipt-parse",
    provider: "openai",
    model: "synthetic-model",
    transport: "gateway",
    operation: "receipt.parse",
    jobKind: null,
    jobId: null,
    cacheStatus: null,
    applicationCacheStatus: null,
    count: 4,
    inputTokens: 12_000,
    outputTokens: 1_500,
    cacheReadTokens: 8_000,
    cacheWriteTokens: 0,
    durationMs: 2_400,
    chargedCost: 0.42,
    standardCost: 0.75,
    chargedUnpricedCount: 0,
    standardUnpricedCount: 0,
    failedWithoutUsageCount: 0,
    standardCostSplit: {
      input: 0.45,
      cacheWrite: 0,
      cacheRead: 0.1,
      output: 0.2,
      unsplitCost: 0,
      unsplitCount: 0,
    },
    savings: 0.33,
    savingsByReason: {
      plan: 0.2,
      subscriberCredit: 0,
      cache: 0.13,
      discount: 0,
    },
    comparedCalls: 4,
  };
}

it("compares like operations using priced calls and distinguishes credits from missing prices", () => {
  const row = usageFixture();
  const rate: AiModelPricingItem = {
    model: row.model,
    provider: row.provider,
    role: "chat",
    inputPerMillion: 1,
    cacheReadPerMillion: null,
    cacheWritePerMillion: null,
    tiers: [],
    pricingSource: "pi_sdk",
    chatTiers: [],
    vision: null,
    neuronsPerMillionInputTokens: null,
    outputPerMillion: 2,
  };
  const costs = modelCosts(
    [rate, { ...rate, provider: "other" }],
    [
      { ...row, count: 5, failedWithoutUsageCount: 1, chargedCost: 0 },
      { ...row, operation: "other" },
    ],
    row.operation,
  );
  expect(costs[0]).toMatchObject({ calls: 4, standard: 187.5, charged: 0 });
  expect(costs[1]).toMatchObject({
    calls: 0,
    standard: null,
    charged: null,
    total: null,
  });
  expect(
    modelCosts([rate], [row, { ...row, chargedUnpricedCount: 1 }])[0],
  ).toMatchObject({
    calls: 8,
    standard: 187.5,
    charged: null,
    total: expect.stringContaining("unpriced"),
  });
});

it("extrapolates per-run-type and per-1k-decision costs with cache-write fallback and context tiers", () => {
  const row = usageFixture();
  const openaiFrontier: AiModelPricingItem = {
    model: STANDARD_MODEL,
    provider: "openai",
    role: "chat",
    inputPerMillion: 1,
    outputPerMillion: 5,
    cacheReadPerMillion: 0.05,
    cacheWritePerMillion: 1.25,
    tiers: [
      {
        inputTokensAbove: 272_000,
        inputPerMillion: 2,
        outputPerMillion: 7.5,
        cacheReadPerMillion: 0.1,
        cacheWritePerMillion: 2.5,
      },
    ],
    pricingSource: "pi_sdk",
    chatTiers: ["standard"],
    vision: null,
    neuronsPerMillionInputTokens: null,
  };
  const geminiFrontier: AiModelPricingItem = {
    ...openaiFrontier,
    model: CHAT_PROVIDERS["google-ai-studio"].models.fast,
    provider: "google-ai-studio",
    inputPerMillion: 1.5,
    outputPerMillion: 7.5,
    cacheReadPerMillion: 0.075,
    cacheWritePerMillion: 0,
    tiers: [],
  };
  const decision: AiModelPricingItem = {
    model: DECISION_MODEL,
    provider: "typesafe",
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

  // Gemini cacheWritePerMillion === 0 bills cache-write tokens at input rate, not free.
  expect(
    extrapolateModelCost(
      geminiFrontier,
      {
        inputTokens: 10_000,
        outputTokens: 5_000,
        cacheReadTokens: 400_000,
        cacheWriteTokens: 60_000,
      },
      47_000,
    ),
  ).toBeCloseTo(
    (10_000 * 1.5 + 5_000 * 7.5 + 400_000 * 0.075 + 60_000 * 1.5) / 1_000_000,
    8,
  );

  // Per-call prompt above 272k activates the high-context tier.
  expect(
    extrapolateModelCost(
      openaiFrontier,
      {
        inputTokens: 300_000,
        outputTokens: 1_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      300_000,
    ),
  ).toBeCloseTo((300_000 * 2 + 1_000 * 7.5) / 1_000_000, 8);

  const costs = modelCosts(
    [openaiFrontier, geminiFrontier, decision],
    [
      {
        ...row,
        provider: decision.provider,
        model: decision.model,
        operation: "suggestFields.product.brandId",
        count: 10,
        failedWithoutUsageCount: 0,
        inputTokens: 20_000,
        outputTokens: 1_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    ],
    "",
    [
      {
        purpose: "mail_import",
        runs: 2,
        calls: 20,
        inputTokens: 20_000,
        outputTokens: 10_000,
        cacheReadTokens: 800_000,
        cacheWriteTokens: 120_000,
      },
    ],
  );
  expect(costs[0]?.estByRunPurpose.mail_import).toBeCloseTo(0.13, 8);
  expect(costs[0]?.estPer1kDecisions).toBeCloseTo(2.5, 8);
  expect(costs[1]?.estByRunPurpose.mail_import).toBeCloseTo(0.1725, 8);
  expect(costs[2]?.estByRunPurpose.mail_import).toBeUndefined();
  expect(costs[2]?.estPer1kDecisions).toBeCloseTo(0.084, 8);
});

it("formats compact AI costs to 2 decimals at/above a cent and 2 sig figs below a cent", () => {
  expect(formatCompactAiCost(null)).toBe("unpriced");
  expect(formatCompactAiCost(0)).toBe("$0");
  expect(formatCompactAiCost(10)).toBe("$10");
  expect(formatCompactAiCost(2.032772)).toBe("$2.03");
  expect(formatCompactAiCost(0.203277)).toBe("$0.20");
  expect(formatCompactAiCost(0.015743)).toBe("$0.02");
  expect(formatCompactAiCost(0.007368)).toBe("$0.0074");
  expect(formatCompactAiCost(0.001843)).toBe("$0.0018");
  expect(formatCompactAiCost(0.000682)).toBe("$0.00068");
  expect(formatCompactAiCost(0.000068)).toBe("$0.000068");
});

describe("AiUsageChart", () => {
  it("shows the independently priced standard subtotal with incomplete comparisons", () => {
    const row = usageFixture();
    const rows: AiUsageSummaryRow[] = [
      {
        ...row,
        count: 3,
        chargedCost: 0.2,
        standardCost: 0.3,
        comparedCalls: 0,
        standardUnpricedCount: 1,
        chargedUnpricedCount: 1,
        failedWithoutUsageCount: 1,
        savings: 0,
        savingsByReason: {
          plan: 0,
          subscriberCredit: 0,
          cache: 0,
          discount: 0,
        },
      },
    ];
    const chartSpy = vi.spyOn(echart, "EChart");
    try {
      render(
        <AiUsageChart
          rows={rows}
          days={1}
          dimension="feature"
          onDimensionChange={vi.fn()}
          measure="standard"
          onMeasureChange={vi.fn()}
          selection={null}
          onSelect={vi.fn()}
        />,
        { wrapper: harness.wrapper },
      );
      expect(screen.getByText("Unallocated standard cost")).toBeInTheDocument();
      const series = chartSpy.mock.lastCall?.[0].option.series as Array<{
        name?: string;
        type?: string;
        data?: Array<{ value: number }>;
      }>;
      const bars = series.filter((entry) => entry.type === "bar");
      expect(bars).toHaveLength(1);
      expect(bars[0]?.data?.[0]?.value).toBeCloseTo(0.3);
    } finally {
      chartSpy.mockRestore();
    }
  });

  it("treats every eligible call as unpriced when other calls failed without usage", () => {
    const row = {
      ...usageFixture(),
      count: 2,
      chargedCost: 0,
      chargedUnpricedCount: 1,
      failedWithoutUsageCount: 1,
    };
    render(
      <AiUsageChart
        rows={[row]}
        days={1}
        dimension="feature"
        onDimensionChange={vi.fn()}
        measure="charged"
        onMeasureChange={vi.fn()}
        selection={null}
        onSelect={vi.fn()}
      />,
      { wrapper: harness.wrapper },
    );
    expect(screen.getByText("1 unpriced")).toBeInTheDocument();
    expect(screen.getByText("2 calls")).toBeInTheDocument();
  });

  it("renders rounded gapped stacked bars, hero KPI readout, and inline legend in charged and standard modes", () => {
    const row = usageFixture();
    const chartSpy = vi.spyOn(echart, "EChart");
    const onSelect = vi.fn();
    try {
      const { rerender } = render(
        <AiUsageChart
          rows={[row]}
          days={14}
          dimension="feature"
          onDimensionChange={vi.fn()}
          measure="charged"
          onMeasureChange={vi.fn()}
          selection={null}
          onSelect={onSelect}
        />,
        { wrapper: harness.wrapper },
      );

      expect(screen.getByText("Charged AI cost")).toBeInTheDocument();
      expect(screen.getByText("Window total")).toBeInTheDocument();
      const series = (chartSpy.mock.lastCall?.[0].option.series ??
        []) as Array<{
        type?: string;
        itemStyle?: { borderRadius?: number[]; borderWidth?: number };
      }>;
      const barSeries = series.find((entry) => entry.type === "bar");
      expect(barSeries?.itemStyle?.borderRadius).toEqual([4, 4, 4, 4]);
      expect(barSeries?.itemStyle?.borderWidth).toBe(1.5);

      fireEvent.click(screen.getByRole("button", { name: /receipt-parse/ }));
      expect(onSelect).toHaveBeenCalledWith({
        dimension: "feature",
        value: "receipt-parse",
      });

      rerender(
        <AiUsageChart
          rows={[row]}
          days={14}
          dimension="feature"
          onDimensionChange={vi.fn()}
          measure="standard"
          onMeasureChange={vi.fn()}
          selection={null}
          onSelect={onSelect}
        />,
      );
      expect(screen.getByText("Standard AI cost")).toBeInTheDocument();
      expect(screen.getByText("Plan covered")).toBeInTheDocument();
      expect(screen.getByText("Cache")).toBeInTheDocument();
    } finally {
      chartSpy.mockRestore();
    }
  });
});

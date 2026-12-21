import type { AiUsageSummaryRow, AiModelPricingItem } from "@cubby/schemas/ai";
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
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import * as echart from "~/ui/data-ink/echarts";

import { modelCosts } from "./ai-models-page";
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
    // AiUsage.entityId is recorded from queue/side-effect payloads that carry
    // private uuids — EntityRefLink (byId) expects a public shortcode, and
    // sending a uuid across that boundary previously resolved nothing.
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
    model: "gpt-6-luna",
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
    model: "gpt-5",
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

describe("AiUsageChart", () => {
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

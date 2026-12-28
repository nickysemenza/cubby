import type { QualityOverview } from "@cubby/schemas/observability";
import type { QualityRubric } from "@cubby/schemas/quality-rubric";
import { fireEvent, render, screen, within } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { QualityPage } from "./quality-page";

const META: QualityOverview["meta"] = {
  computedAt: "2026-12-04T18:00:00.000Z",
  fromCache: false,
  nightMode: false,
  quietHoursActive: false,
  quietHoursUntil: null,
};

const DATA: NonNullable<QualityOverview["data"]> = {
  entityScorecard: [
    {
      entityType: "product",
      label: "Product",
      totalRecords: 120,
      satisfied: 300,
      open: 40,
      excepted: 5,
      unassessed: 3,
      notApplicable: 12,
      completeRecords: 80,
      unavailableRecords: 0,
      completenessPct: 88,
      blockers: {
        researchGaps: 12,
        needsYou: 7,
        waitingEvidence: 3,
        terminalExempt: 2,
      },
    },
    {
      entityType: "recipe",
      label: "Recipe",
      totalRecords: 30,
      satisfied: 60,
      open: 0,
      excepted: 0,
      unassessed: 0,
      notApplicable: 0,
      completeRecords: 30,
      unavailableRecords: 0,
      completenessPct: 100,
      blockers: {
        researchGaps: 0,
        needsYou: 0,
        waitingEvidence: 0,
        terminalExempt: 0,
      },
    },
  ],
  externalIdMatrix: [
    {
      entityType: "product",
      kind: "gtin",
      source: "barcode",
      issuerVendorName: null,
      coveredEntities: 80,
      eligibleEntities: 120,
      liveClaims: 95,
      historicalClaims: 4,
      missingPrimaryCount: 6,
      softDeletedParentClaims: 1,
      coveragePct: 66.7,
    },
    {
      entityType: "recipe",
      kind: "vendor_sku",
      source: "vendor",
      issuerVendorName: "Test Grocer",
      coveredEntities: 10,
      eligibleEntities: 30,
      liveClaims: 10,
      historicalClaims: 0,
      missingPrimaryCount: 0,
      softDeletedParentClaims: 0,
      coveragePct: 33.3,
    },
  ],
  typedEvidence: [
    {
      kind: "usda_fdc",
      entityType: "product",
      coveredEntities: 50,
      eligibleEntities: 120,
    },
  ],
  identityDisagreements: [
    {
      kind: "issuer_drift",
      entityType: "product",
      summary: "Synthetic issuer changed between claims",
      count: 3,
      sampleShortcode: null,
    },
  ],
  provenanceMix: [
    {
      entityType: "product",
      own: 400,
      inherited: 120,
      defaulted: 30,
      allocated: 0,
      computed: 60,
      missing: 25,
      ambiguous: 4,
    },
  ],
  standingAnswerImpact: [
    { label: "Synthetic pantry rule", affectedCount: 17, shortcode: "ZZZ-1" },
  ],
  leverageRanking: [
    {
      entityType: "product",
      shortcode: "ZZZ-2",
      label: "Synthetic oat milk",
      gapKind: "nutrition",
      affectedCount: 14,
      impactSummary: "Unblocks 14 recipe lines",
    },
  ],
};

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: () => void;
let answer: QualityOverview;
let rubric: QualityRubric;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-04T18:00:00.000Z"));
  harness = createBrowserTestHarness();
  restoreDispatch = overrideOperationDispatch(async (operation, input) =>
    operation === "observability.recipeCoverage"
      ? {
          ok: true,
          data: {
            counts: {
              totalLines: 100,
              linkedIngredient: 90,
              linkedProduct: 60,
              hasNutrition: 50,
              hasUnitConversion: 45,
              hasUsablePrice: 30,
            },
            nextAfter:
              input && typeof input === "object" && "after" in input
                ? null
                : "RCP-ABCD",
          },
        }
      : operation === "observability.qualityOverview"
        ? { ok: true, data: answer }
        : operation === "observability.qualityRubric"
          ? { ok: true, data: rubric }
          : operation === "observability.projectionFreshness"
            ? {
                ok: true,
                data: {
                  observedAt: "2026-12-04T18:00:00.000Z",
                  skippedQuietHours: false,
                  quietHoursUntil: null,
                  recompute: null,
                },
              }
            : Promise.reject(new Error(`unexpected ${operation}`)),
  );
});

afterEach(() => {
  restoreDispatch();
  harness.dispose();
  vi.useRealTimers();
});

const renderView = (view: "scorecard" | "external-ids" | "lineage") =>
  render(<QualityPage view={view} onViewChange={vi.fn()} />, {
    wrapper: harness.wrapper,
  });

describe("/system/quality console", () => {
  it("renders the scorecard, burn-down and leverage ranking", async () => {
    answer = { meta: META, data: DATA };
    renderView("scorecard");

    expect(await screen.findByText("Entity scorecard")).toBeVisible();
    const scorecardTable = screen.getByRole("table", {
      name: "Entity scorecard",
    });
    const product = within(scorecardTable)
      .getByText("Product")
      .closest("tr") as HTMLElement;
    expect(within(product).getByText("88%")).toBeVisible();
    expect(product).toHaveTextContent("12 not applicable");
    expect(product).toHaveTextContent("3 unassessed");
    expect(screen.getByText("Fix once, show impact")).toBeVisible();
    expect(screen.getByText("Unblocks 14 recipe lines")).toBeVisible();
    expect(screen.getByRole("button", { name: /Refresh/ })).toBeEnabled();
  });

  it("keeps the previous scorecard visible while refreshing once", async () => {
    const pending = Promise.withResolvers<QualityOverview>();
    let calls = 0;
    const restore = overrideOperationDispatch(async () => ({
      ok: true,
      data:
        ++calls === 1
          ? { data: DATA, meta: { ...META, fromCache: true, stale: true } }
          : await pending.promise,
    }));
    try {
      renderView("scorecard");
      expect(
        await screen.findByText(/Showing an older snapshot/),
      ).toBeVisible();
      expect(screen.getByText("Entity scorecard")).toBeVisible();
      expect(screen.getByRole("button", { name: /Refreshing/ })).toBeDisabled();
      pending.resolve({ data: DATA, meta: META });
      expect(await screen.findByText("Fresh read")).toBeVisible();
      expect(calls).toBe(2);
    } finally {
      restore();
    }
  });

  it("keeps diagnostic-only gaps visible even when all scored checks pass", async () => {
    const recipe = DATA.entityScorecard[1]!;
    answer = {
      meta: META,
      data: {
        ...DATA,
        entityScorecard: [
          {
            ...recipe,
            completeRecords: 29,
            blockers: { ...recipe.blockers, diagnosticGaps: 3 },
          },
        ],
      },
    };
    renderView("scorecard");
    fireEvent.click(
      await screen.findByRole("button", { name: "With open checks" }),
    );
    const row = screen
      .getByRole("link", { name: "Recipe" })
      .closest("tr") as HTMLElement;
    expect(within(row).getByText("100%")).toBeVisible();
    expect(within(row).getByText("3")).toBeVisible();
  });

  it("prints each rule and one record's result against it", async () => {
    answer = {
      meta: META,
      data: {
        ...DATA,
        entityScorecard: [
          {
            ...DATA.entityScorecard[0]!,
            checkCounts: { product_brand: { open: 3, applicable: 12 } },
          },
        ],
      },
    };
    rubric = {
      rules: [
        {
          key: "product_brand",
          when: [
            { kind: "fact", text: "not service", holds: true },
            { kind: "join", text: "and", holds: null },
            { kind: "join", text: "(", holds: null },
            { kind: "fact", text: "has inventory", holds: false },
            { kind: "join", text: "or", holds: null },
            { kind: "fact", text: "durable", holds: true },
            { kind: "join", text: ")", holds: null },
          ],
          pass: [{ kind: "fact", text: "brand recorded", holds: false }],
        },
        {
          key: "product_image",
          when: [{ kind: "fact", text: "has inventory", holds: false }],
          pass: [{ kind: "fact", text: "has photo", holds: false }],
        },
      ],
      record: {
        score: 0,
        passed: 0,
        missing: 1,
        exempt: 0,
        status: "needs_data",
        weightedScore: 0,
        scoreCap: null,
        expectedWeight: 1,
        satisfiedWeight: 0,
        summary: "",
        checks: [
          {
            check: "product_brand",
            label: "Brand",
            facet: "identity",
            kind: "missing",
            weight: 1,
            scoreCap: 100,
            state: "gap",
            stateLabel: "Missing data",
            weightLabel: "",
            description: "",
            exceptionReasons: [],
          },
        ],
      },
    };
    render(
      <QualityPage
        view="rubric"
        entity="product"
        record="PROD-AAAA"
        onViewChange={vi.fn()}
      />,
      { wrapper: harness.wrapper },
    );
    const table = await screen.findByRole("table", {
      name: "Products quality checks",
    });
    const brand = within(table).getByText("Missing data").closest("tr")!;
    expect(brand).toHaveTextContent(
      "Appliesnot service and (has inventory or durable)",
    );
    expect(brand).toHaveTextContent("Passesbrand recorded");
    expect(brand).toHaveTextContent("25%");
    expect(within(table).getByText("Does not apply")).toBeVisible();
    expect(screen.getByText(/0 of 1 point/)).toHaveTextContent(
      "1 check does not apply",
    );
  });

  it("renders the external ID matrix, evidence adapters and disagreements", async () => {
    answer = { meta: META, data: DATA };
    renderView("external-ids");

    expect(await screen.findByText("External ID coverage")).toBeVisible();
    expect(screen.getByText("gtin")).toBeVisible();
    expect(screen.getByText("Test Grocer")).toBeVisible();
    expect(screen.getByText("USDA FDC")).toBeVisible();
    expect(screen.getByText("Issuer drift")).toBeVisible();
    expect(
      screen.getByText("Synthetic issuer changed between claims"),
    ).toBeVisible();
  });

  it("renders provenance, standing answers and recipe resolution coverage", async () => {
    answer = { meta: META, data: DATA };
    renderView("lineage");

    expect(await screen.findByText("Provenance mix")).toBeVisible();
    expect(await screen.findByText("Recipe resolution coverage")).toBeVisible();
    expect(screen.getByText("Synthetic pantry rule")).toBeVisible();
    const row = screen
      .getByText("Has usable price")
      .closest("tr") as HTMLElement;
    expect(within(row).getByText("30%")).toBeVisible();
    expect(within(row).getByText("60")).toBeVisible();
  });

  it("refreshes a cold night snapshot only on request", async () => {
    answer = {
      meta: {
        computedAt: null,
        fromCache: true,
        nightMode: true,
        quietHoursActive: true,
        quietHoursUntil: "2026-12-05T15:00:00.000Z",
      },
      data: null,
    };
    renderView("scorecard");

    expect(
      await screen.findByText("No quality snapshot was retained for tonight."),
    ).toBeVisible();
    expect(screen.getByText("No snapshot yet")).toBeVisible();
    expect(screen.queryByText("Entity scorecard")).toBeNull();
    const refresh = screen.getByRole("button", { name: /Refresh/ });
    expect(refresh).toBeEnabled();
    answer = {
      meta: { ...META, nightMode: true, quietHoursActive: true },
      data: DATA,
    };
    fireEvent.click(refresh);
    expect(await screen.findByText("Fresh read")).toBeVisible();
    expect(screen.getByText("Entity scorecard")).toBeVisible();
  });

  it("skips supplemental lineage reads client-side during quiet hours even with stale daytime metadata", async () => {
    // 23:30 PT (UTC-8 in Dec): client clock is in quiet hours despite daytime META.
    vi.setSystemTime(new Date("2026-12-05T07:30:00.000Z"));
    const dispatched: string[] = [];
    const restore = overrideOperationDispatch(async (operation) => {
      dispatched.push(operation);
      if (operation === "observability.qualityOverview") {
        return { ok: true, data: { meta: META, data: DATA } };
      }
      throw new Error(`Quiet hours must not dispatch ${operation}`);
    });
    try {
      renderView("lineage");
      expect(
        await screen.findByText(
          /Derived projection check skipped during quiet hours to keep Neon asleep/,
        ),
      ).toBeVisible();
      expect(
        screen.getByText(
          /Live recipe coverage scan paused during quiet hours to keep Neon asleep/,
        ),
      ).toBeVisible();
      expect(dispatched).toEqual(["observability.qualityOverview"]);
    } finally {
      restore();
    }
  });
});

it("marks a perfect observed rate as partial when records are unavailable overnight", async () => {
  const recipe = DATA.entityScorecard[1]!;
  answer = {
    meta: {
      ...META,
      nightMode: true,
      quietHoursActive: true,
      fromCache: true,
      stale: true,
    },
    data: {
      ...DATA,
      entityScorecard: [
        { ...recipe, totalRecords: 31, unavailableRecords: 1, unassessed: 2 },
      ],
    },
  };
  renderView("scorecard");
  const row = (await screen.findByRole("link", { name: "Recipe" })).closest(
    "tr",
  ) as HTMLElement;
  expect(
    within(row).getByText(/60 passed, 0 open, 0 exempt, 2 unassessed/),
  ).toBeInTheDocument();
  expect(within(row).getByText("100%").closest("td")).toHaveTextContent(
    "Partial",
  );
  expect(screen.getByText("This snapshot may be out of date.")).toBeVisible();
});

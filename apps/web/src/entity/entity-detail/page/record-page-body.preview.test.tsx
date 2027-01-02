import type { ProductCatalogOut } from "@cubby/schemas/catalog-table";
import type { ConnectedRecordsPreviewOutput } from "@cubby/schemas/connected-records";
import type { EntityGraphOutput } from "@cubby/schemas/entity-graph";
import { fieldExplanationOutput } from "@cubby/schemas/field-explanation";
import type {
  ResolvedRecordPage,
  ResolvedSection,
} from "@cubby/schemas/record-page";
import type { SpendingClassificationReviewPreview } from "@cubby/schemas/spending-classification-review";
import { testShortcode } from "@cubby/schemas/testing";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { lazy, useEffect, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { finalizeCatalogTableSection } from "~/domains/product/server/repo/catalog-table-finalize";
import { installFeatures } from "~/domains/registry";
import { overviewReadSize } from "~/entity/entity-detail/plan/plan-detail-page";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { getEntityDetailOutputSchema } from "~/entity/model/read-schemas/detail-contracts";
import { getEntityListItemSchema } from "~/entity/model/read-schemas/list-contracts";
import {
  ensureAllEntityWebPlugins,
  getEntityWebPlugin,
} from "~/entity/plugin-registry";
import { implemented } from "~/entity/presentation-coverage";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
import { recordPageActionStates } from "~/server/generic/actions/entity-action-states";
import { KeyNumbers } from "~/ui/domain/key-numbers";

import {
  type DetailSlotComponent,
  useReportSectionLoad,
} from "../detail-slots";
import { testDetailPresentation } from "./detail-presentation.fixtures";
import { RecordPageBody } from "./record-page-body";

installFeatures();
await ensureAllEntityWebPlugins();

const categoryDetail = getEntityDetailOutputSchema("productCategory");
const categoryItem = getEntityListItemSchema("productCategory");

const FULL = testShortcode("productCategory", "page-full");
const SPARSE = testShortcode("productCategory", "page-sparse");
const PARENT = testShortcode("productCategory", "page-parent");
/** A relation limited to six rows reads enough to draw a handful more. */
const OVERVIEW_READ = overviewReadSize(6);
const CHILDREN = ["page-child-a", "page-child-b"].map((seed) =>
  testShortcode("productCategory", seed),
);
const REPAIR = testShortcode("spendingCategory", "page-repair");

const swatch = (fill: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="${fill}"/></svg>`)}`;

const EDITABLE = {
  kind: "editable" as const,
  canSetNone: false,
  canConfirm: false,
  reset: { kind: "unavailable" as const },
};
const OWN = { kind: "own" as const, ownership: { kind: "record" as const } };
const own = <T,>(value: T) => ({
  current: {
    assignment: {
      kind: "value" as const,
      value,
      ownership: { kind: "record" as const },
    },
    controls: EDITABLE,
  },
  result: {
    kind: "live" as const,
    decision: {
      outcome: { kind: "value" as const, value },
      provenance: OWN,
    },
  },
});
const unset = () => ({
  current: { assignment: { kind: "inherit" as const }, controls: EDITABLE },
  result: {
    kind: "live" as const,
    decision: {
      outcome: { kind: "empty" as const, reason: "unset" as const },
      provenance: null,
    },
  },
});
const computed = <T,>(value: T | null) => ({
  current: {
    assignment: null,
    controls: { kind: "readonly" as const, reason: "computed" as const },
  },
  result: {
    kind: "live" as const,
    decision: {
      outcome:
        value === null
          ? { kind: "empty" as const, reason: "unset" as const }
          : { kind: "value" as const, value },
      provenance: { kind: "computed" as const },
    },
  },
});

const photo = (index: number) => {
  const url = swatch(["#b86b35", "#8f9aa8", "#7a5a3c"][index % 3] ?? "#999");
  return {
    id: testShortcode("image", `page-photo-${index}`),
    url,
    representations: {
      original: url,
      transparent: null,
      preferred: url,
      preferredKind: "original" as const,
    },
    sourceClass: "catalog-reference" as const,
    ownerRef: {
      entityKind: "product" as const,
      entityId: testShortcode("product", `page-row-${index}`),
    },
    ownerLabel: `Copper elbow ${index + 1}`,
    viaRef: null,
    ruleId: "productCategory.products",
    observedAt: null,
    caption: `Copper elbow ${index + 1}`,
    captureDeviceLabel: null,
  };
};

/** The record with the server's own answer for each of its actions. */
const answered = <T extends object>(record: T): T => ({
  ...record,
  actions: recordPageActionStates("productCategory", record),
});

const fullCategory = (description = "Couplings kept for repairs.") =>
  answered(
    mock(categoryDetail, {
      seed: 7,
      overrides: {
        id: FULL,
        name: "Synthetic fittings",
        description,
        aliases: ["pipe parts"],
        inventoryTagPresets: [],
        hiddenInventoryTagPresets: [],
        parentId: PARENT,
        sortOrder: 0,
        groupOnly: false,
        spendingCategoryMode: "inherit",
        spendingCategoryName: null,
        spendingCategoryEmoji: null,
        spendingCategoryMapping: {
          state: "inherited",
          category: { id: REPAIR, name: "Synthetic repair", emoji: null },
          source: { id: PARENT, name: "Synthetic supplies" },
          path: "Synthetic supplies > Synthetic fittings",
        },
        displayCover: { image: photo(0), count: 0, coverMode: "auto" },
        displayFallbacks: Array.from({ length: 6 }, (_, index) => photo(index)),
        attachments: [],
        fields: {
          displayImages: computed(
            Array.from({ length: 6 }, (_, index) => photo(index)),
          ),
          emoji: unset(),
          feature: unset(),
          commodity: unset(),
          stockTracked: own(true),
          spendingCategoryId: computed(null),
          parentName: computed("Synthetic supplies"),
          productCount: computed(17),
          dataQuality: computed(null),
        },
      },
    }),
  );

const sparseCategory = () =>
  answered(
    mock(categoryDetail, {
      seed: 7,
      overrides: {
        id: SPARSE,
        name: "Synthetic netting",
        description: null,
        aliases: [],
        inventoryTagPresets: [],
        hiddenInventoryTagPresets: [],
        parentId: null,
        sortOrder: 0,
        groupOnly: false,
        spendingCategoryMode: "inherit",
        spendingCategoryName: null,
        spendingCategoryEmoji: null,
        spendingCategoryMapping: {
          state: "unmapped",
          category: null,
          source: null,
          path: "Synthetic netting",
        },
        displayCover: { image: null, count: 0, coverMode: "auto" },
        displayFallbacks: [],
        attachments: [],
        fields: {
          emoji: unset(),
          feature: unset(),
          commodity: unset(),
          stockTracked: unset(),
          spendingCategoryId: computed(null),
          parentName: computed(null),
          productCount: computed(0),
          dataQuality: computed(null),
        },
      },
    }),
  );

const catalogRows = Array.from({ length: 18 }, (_, index) => ({
  id: testShortcode("product", `page-row-${index}`),
  name: `Copper elbow ${index + 1}`,
  brand: "Alder Brass",
  color: null,
  finish: null,
  size: null,
  sizeSortValue: null,
  lastPrice: null,
  lastPriceDate: null,
  onHandUnits: null,
  photoUrl: null,
  specs: {},
  group: null,
}));
const catalog = (id: string): ProductCatalogOut => ({
  categoryId: id === FULL ? FULL : SPARSE,
  categoryName: id === FULL ? "Synthetic fittings" : "Synthetic netting",
  productCount: id === FULL ? catalogRows.length : 0,
  tables:
    id === FULL
      ? [
          finalizeCatalogTableSection({
            id: "t-0-elbows",
            title: "Elbows",
            specColumns: [],
            rows: catalogRows,
          }),
        ]
      : [],
});

const graph = (id: string): EntityGraphOutput => ({
  nodes: [],
  edges: [],
  branches: (
    [
      ["children", "productCategory", CHILDREN.length],
      ["products", "product", catalogRows.length],
    ] as const
  ).map(([relationshipKey, target, count]) => ({
    root: { entityKind: "productCategory", entityId: id },
    relationshipKey,
    label: relationshipKey,
    target,
    totalCount: id === FULL ? count : 0,
    nextOffset: null,
    items: [],
    edgeIds: [],
  })),
  truncated: false,
});

const connections = (id: string): ConnectedRecordsPreviewOutput => ({
  views:
    id === FULL
      ? [
          {
            viewKey: "entity:spendingCategory",
            title: "Spending categories",
            targetEntity: "spendingCategory",
            totalCount: 1,
            evidence: false,
            items: [
              {
                target: {
                  entityKind: "spendingCategory",
                  entityId: REPAIR,
                  label: "Synthetic repair",
                },
                paths: [
                  [
                    {
                      entityKind: "productCategory",
                      entityId: FULL,
                      label: "Synthetic fittings",
                    },
                    {
                      entityKind: "spendingCategory",
                      entityId: REPAIR,
                      label: "Synthetic repair",
                    },
                  ],
                ],
                shortestHops: 1,
              },
            ],
          },
        ]
      : [],
});

const review = (
  request: SpendingClassificationReviewPreview["request"],
): SpendingClassificationReviewPreview => ({
  request,
  fingerprint: "a".repeat(64),
  policyRevision: "b".repeat(64),
  expenseCount: 3,
  changedExpenseCount: 2,
  unpricedExpenseCount: 0,
  beforeUncategorizedExpenseCount: 0,
  afterUncategorizedExpenseCount: 2,
  recordCounts: { changed: 2, assignment: 0, preserved: 0 },
  records: [],
  categoryDeltas: [],
});

const never = () => new Promise<never>(() => {});

type Answer = (input: unknown) => unknown;
/** Per-test answers: a value, a throw, or a promise that never settles. */
let answers: Record<string, Answer>;
let calls: { operation: string; input: unknown }[];
let harness: ReturnType<typeof createEditorBrowserTestHarness>;
let restore: () => void;
let unsubscribe: () => void;

const sourceId = (input: unknown) =>
  (input as { source: { entityId: string } }).source.entityId;

beforeEach(async () => {
  calls = [];
  answers = {
    "product.catalog": (input) =>
      catalog((input as { categoryId: string }).categoryId),
    "entity.graph": (input) =>
      graph((input as { roots: { entityId: string }[] }).roots[0]!.entityId),
    "entity.connectedRecordsPreview": (input) => connections(sourceId(input)),
    "entity.monthlyExpenseSpend": () => [
      { month: "2026-10", cents: 1200 },
      { month: "2026-11", cents: 2400 },
    ],
    "entity.list": (input) => {
      const { entity, fields } = input as { entity: string; fields?: string[] };
      if (entity !== "productCategory") return never();
      return {
        selectedFields: fields,
        items: CHILDREN.map((id, index) => ({
          ...mock(categoryItem, {
            seed: index + 1,
            overrides: { id, name: `Synthetic branch ${index + 1}` },
          }),
          actions: [],
        })),
        meta: {
          hasNextPage: false,
          pageIndex: 0,
          pageSize: 6,
          totalCount: CHILDREN.length,
          sums: {},
        },
      };
    },
    "spendingClassification.preview": (input) =>
      review(
        (input as { request: SpendingClassificationReviewPreview["request"] })
          .request,
      ),
  };
  harness = createEditorBrowserTestHarness();
  restore = overrideOperationDispatch(async (operation, input) => {
    calls.push({ operation, input });
    const answer = answers[operation];
    // Reads outside this page's concern stay pending instead of failing it.
    if (!answer) return never();
    return { ok: true, data: await answer(input) } as never;
  });
  unsubscribe = harness.router.history.subscribe(() => {
    void harness.router.load();
  });
  await page.viewport(1440, 1000);
});
afterEach(() => {
  unsubscribe();
  restore();
  harness.dispose();
});

function open(
  record: ReturnType<typeof fullCategory>,
  surface: "page" | "inspector" = "page",
) {
  return render(
    <div className="min-h-screen bg-canvas text-foreground">
      <RecordPageBody
        entity="productCategory"
        record={{
          ...record,
          presentation: testDetailPresentation(
            harness.queryClient,
            "productCategory",
            record,
            surface,
          ),
        }}
        onEdit={() => {}}
        surface={surface}
      />
    </div>,
    { wrapper: harness.wrapper },
  );
}

const section = (id: string) => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`No #${id} on the page`);
  return element;
};
const tab = (name: RegExp) =>
  within(screen.getByRole("tablist", { name: "Record sections" })).getByRole(
    "tab",
    { name },
  );
const selected = () =>
  document.querySelector('[data-record-tab][aria-selected="true"]')
    ?.textContent;
const visible = (id: string) =>
  (document.getElementById(id)?.getClientRects().length ?? 0) > 0;

it("uses negotiated placement for Shipment while the tracking slot loads its report", async () => {
  let finish = () => {};
  const loaded = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const report = async (input: unknown) => {
    await loaded;
    return {
      reports: (input as { slots: string[] }).slots.map((slot) => ({
        slot,
        report: {
          blocks: [{ kind: "note", text: "Synthetic carrier scan received." }],
        },
      })),
    };
  };
  answers["entityReport.getMany"] = report;
  const record = mock(getEntityDetailOutputSchema("shipment"), {
    seed: 19,
    overrides: { id: testShortcode("shipment", "negotiated-placement") },
  });
  render(
    <RecordPageBody
      entity="shipment"
      record={{
        ...record,
        presentation: {
          version: 1,
          surface: "page",
          actions: ["future-verb"],
          sections: [
            {
              id: "tracking",
              place: "side",
              folded: false,
              keepWhenEmpty: true,
              emptyActions: ["future-verb"],
            },
            {
              id: "future-section",
              place: "main",
              folded: false,
              keepWhenEmpty: true,
              emptyActions: [],
            },
          ],
        },
      }}
      surface="page"
      onEdit={() => {}}
    />,
    { wrapper: harness.wrapper },
  );
  const tracking = await screen.findByText("Loading tracking…");
  expect(tracking).toBeVisible();
  expect(section("tracking")).toHaveAttribute("data-place", "side");
  expect(document.getElementById("future-section")).toBeNull();
  expect(document.getElementById("package")).toBeNull();
  finish();
  expect(
    await screen.findByText("Synthetic carrier scan received."),
  ).toBeVisible();
  expect(
    calls.filter(({ operation }) => operation === "entityReport.getMany"),
  ).toHaveLength(1);
});

it("places a full category's content beside its figures, facts and links", async () => {
  open(fullCategory());
  // The first test also loads the catalog's own chunk.
  await screen.findByRole("table", { name: /Elbows/u }, { timeout: 10_000 });
  await screen.findByRole("link", { name: "Synthetic branch 1" });

  // Content in the main column, everything about the record at the side.
  const place = (id: string) => section(id).dataset.place;
  expect(["subcategories", "catalog"].map(place)).toEqual(["main", "main"]);
  expect(
    ["spending-classification", "stock", "about", "photos"].map(place),
  ).toEqual(["side", "side", "side", "side"]);
  expect(section("catalog").getBoundingClientRect().right).toBeLessThan(
    section("about").getBoundingClientRect().left,
  );

  // The figure counts the branch; the section counts this category's own rows.
  const side = screen.getByRole("complementary", { name: "Record details" });
  expect(side.textContent).toMatch(/Products\s*including subcategories\s*17/u);
  expect(section("catalog").textContent).toMatch(/^Products\s*18/u);
  // A preview draws the first rows; the tab draws them all.
  expect(within(section("catalog")).getAllByRole("row").length).toBeLessThan(
    catalogRows.length,
  );

  // A yes/no fact reads as a word, and photos show a strip of the full set.
  expect(section("about").textContent).toMatch(/Group only\s*No/u);
  expect(section("stock").textContent).toMatch(/Stock tracking\s*Yes/u);
  expect(within(section("photos")).getAllByRole("img")).toHaveLength(4);
  expect(section("spending-classification").textContent).toMatch(
    /Synthetic repair.*Inherited from.*Synthetic supplies/su,
  );
});

it("keeps a sparse category short and offers what it hides from More", async () => {
  open(sparseCategory());
  await within(section("catalog")).findByText(
    "No products in this category yet.",
  );
  await waitFor(() => expect(visible("subcategories")).toBe(false));
  expect(document.getElementById("connected")).toBeNull();
  expect(section("spending-classification")).toHaveTextContent(
    "None set here or on a category above",
  );
  await userEvent.click(screen.getByRole("button", { name: "More" }));
  await expect
    .element(page.getByRole("menuitem", { name: /Add subcategor/iu }))
    .toBeVisible();
});

it("shows a Product's quality before opening details on a phone", async () => {
  await page.viewport(390, 844);
  const productId = testShortcode("product", "scored-product");
  const assessment = {
    status: "defect" as const,
    score: 42,
    passed: 2,
    missing: 1,
    exempt: 1,
  };
  const envelope = computed({
    ...assessment,
    gaps: [],
    exceptions: [],
    relatedGaps: [],
    relatedExceptions: [],
    facets: [],
  });
  const check = {
    facet: "identity",
    kind: "missing" as const,
    weight: 2,
    scoreCap: 100,
    weightLabel: "Core",
    exceptionReasons: [],
  };
  answers["fieldExplanation.explain"] = () =>
    mock(fieldExplanationOutput, {
      overrides: {
        subject: { entityKind: "product", entityId: productId },
        field: "dataQuality",
        label: "Quality",
        envelope,
        sources: [],
        qualityBreakdown: {
          ...assessment,
          weightedScore: 42,
          scoreCap: null,
          expectedWeight: 7,
          satisfiedWeight: 3,
          summary: "Brand is missing. The product has no retaining evidence.",
          checks: [
            {
              ...check,
              check: "product_brand",
              label: "Brand",
              state: "gap",
              stateLabel: "Missing data",
              description: "Brand is not recorded.",
            },
            {
              ...check,
              check: "product_food_ingredient",
              label: "Ingredient",
              state: "excepted",
              stateLabel: "Exempt",
              description: "No ingredient is recorded.",
            },
            {
              ...check,
              check: "product_orphaned",
              label: "Unused product",
              state: "gap",
              stateLabel: "Problem",
              kind: "defect",
              weight: 0,
              weightLabel: "Problem check",
              description: "The product has no retaining evidence.",
            },
          ],
        },
      },
    });
  const record = mock(getEntityDetailOutputSchema("product"), {
    seed: 7,
    overrides: {
      id: productId,
      name: "Scored product",
      fields: { dataQuality: envelope },
    },
  });
  await act(async () => {
    render(
      <RecordPageBody
        entity="product"
        record={{
          ...record,
          presentation: testDetailPresentation(
            harness.queryClient,
            "product",
            record,
            "page",
          ),
        }}
        onEdit={null}
        surface="page"
      />,
      { wrapper: harness.wrapper },
    );
  });
  expect(
    await screen.findByRole("button", { name: "All details" }),
  ).toHaveAttribute("aria-expanded", "false");
  const score = screen.getByRole("button", {
    name: /Open Checklist · 42 of 100 · 1 missing · 1 exempt/i,
  });
  expect(score).toBeVisible();
  score.focus();
  await userEvent.keyboard("{Enter}");
  expect(await screen.findByText("Unused product")).toBeVisible();
  expect(screen.getByText("Problem")).toBeVisible();
  expect(screen.getByText("Missing")).toBeVisible();
  expect(screen.getByText("Exempt")).toBeVisible();
});

it("names a missing fact in its row and not again in Gaps", async () => {
  const sparse = sparseCategory();
  open({
    ...sparse,
    fields: {
      ...sparse.fields,
      dataQuality: computed({
        status: "needs_data",
        score: 0,
        passed: 0,
        missing: 1,
        exempt: 0,
        facets: [],
        gaps: [
          {
            check: "category_description",
            facet: "content",
            kind: "missing",
            targetType: "productCategory",
            targetId: SPARSE,
            message: "No description is recorded.",
          },
        ],
        exceptions: [],
        relatedGaps: [],
        relatedExceptions: [],
      }),
    },
  });
  // The section's heading says the name once more, above the row.
  const row = section("description").querySelector("[data-facts-group]");
  expect(row?.textContent?.match(/Description/gu)).toHaveLength(2);
  const mark = row?.querySelector('[data-quality-state="gap"]');
  expect(mark).toHaveTextContent("Description · Missing data");
  expect(
    mark?.querySelector("[data-quality-label]")?.getBoundingClientRect().width,
  ).toBeLessThanOrEqual(1);
  expect(document.querySelector("[data-side-gaps]")).toBeEmptyDOMElement();
});

it("holds places while reads run, then says what failed and retries it", async () => {
  answers["entity.connectedRecordsPreview"] = never;
  let failing = true;
  const graphRead = answers["entity.graph"];
  answers["entity.graph"] = (input) => {
    if (failing) throw new Error("Synthetic outage");
    return graphRead?.(input);
  };
  open(fullCategory());
  expect(section("connected")).toHaveTextContent("Loading");
  const retry = await within(section("subcategories")).findByRole("button", {
    name: /retry|try again/iu,
  });
  // One failed read leaves the rest of the page alone.
  await screen.findByRole("table", { name: /Elbows/u });
  failing = false;
  await userEvent.click(retry);
  await within(section("subcategories")).findByRole("link", {
    name: "Synthetic branch 1",
  });
});

it("opens full views from tabs, keys and View all, and history walks back", async () => {
  open(fullCategory());
  await screen.findByRole("table", { name: /Elbows/u });
  await userEvent.click(
    within(section("catalog")).getByRole("button", { name: /View all/u }),
  );
  await waitFor(() => expect(selected()).toMatch(/^Products/u));
  expect(visible("subcategories")).toBe(false);
  expect(within(section("catalog")).getAllByRole("row").length).toBeGreaterThan(
    catalogRows.length,
  );

  await userEvent.click(tab(/^Overview/u));
  await userEvent.keyboard("{ArrowRight}");
  await waitFor(() => expect(selected()).toMatch(/^Products/u));
  // Keys move along the strip without leaving it.
  expect(document.activeElement).toBe(tab(/^Products/u));
  await userEvent.keyboard("{End}");
  await waitFor(() => expect(selected()).toBe("Stored record"));

  await userEvent.click(tab(/^Photos/u));
  await waitFor(() => expect(selected()).toMatch(/^Photos/u));
  harness.router.history.back();
  await waitFor(() => expect(selected()).toBe("Stored record"));
});

it("lands links on the section they name, every time they are followed", async () => {
  await harness.router.navigate({ to: ".", hash: "about" });
  open(fullCategory());
  await waitFor(() => expect(document.activeElement?.id).toBe("about"));

  screen.getByRole("button", { name: "More" }).focus();
  await harness.router.navigate({ to: ".", hash: "tab:catalog" });
  await waitFor(() => expect(selected()).toMatch(/^Products/u));
  await waitFor(() => expect(document.activeElement?.id).toBe("catalog"));

  // Old fragments, and evidence behind a fold.
  await harness.router.navigate({ to: ".", hash: "images" });
  await waitFor(() => expect(document.activeElement?.id).toBe("photos"));
  await harness.router.navigate({ to: ".", hash: "operator" });
  await waitFor(() => expect(document.activeElement?.id).toBe("operator"));
});

it("opens a widened list in full from its link when the record has no rows of its own", async () => {
  // Every row sits in a sub-location: its own count of 0 leaves no full view.
  const id = testShortcode("location", "page-shelving");
  const record = {
    ...mock(getEntityDetailOutputSchema("location"), {
      seed: 3,
      overrides: { id, name: "Synthetic shelving" },
    }),
    actions: [],
  };
  answers["entity.graph"] = () => ({
    nodes: [],
    edges: [],
    branches: [
      {
        root: { entityKind: "location", entityId: id },
        relationshipKey: "inventory",
        label: "Inventory",
        target: "inventory",
        totalCount: 0,
        nextOffset: null,
        items: [],
        edgeIds: [],
      },
    ],
    truncated: false,
  });
  answers["entity.list"] = (input) => {
    const { entity, fields, filters, pagination } = input as {
      entity: string;
      fields?: string[];
      filters?: { includeSubLocations?: boolean };
      pagination: { pageSize: number };
    };
    if (entity !== "inventory") return never();
    const deep = filters?.includeSubLocations === true;
    return {
      selectedFields: fields,
      items: [],
      meta: {
        hasNextPage: false,
        pageIndex: 0,
        pageSize: pagination.pageSize,
        totalCount: deep ? 40 : 0,
        sums: {},
      },
    };
  };
  await harness.router.navigate({
    to: ".",
    hash: "tab:inventory:descendants",
  });
  // The location's own commands load with the page.
  await act(async () => {
    render(
      <RecordPageBody
        entity="location"
        record={{
          ...record,
          presentation: testDetailPresentation(
            harness.queryClient,
            "location",
            record,
            "page",
          ),
        }}
        onEdit={() => {}}
        surface="page"
      />,
      { wrapper: harness.wrapper },
    );
  });
  await waitFor(
    () =>
      expect(
        calls.some(
          ({ operation, input }) =>
            operation === "entity.list" &&
            (input as { filters?: { includeSubLocations?: boolean } }).filters
              ?.includeSubLocations === true,
        ),
      ).toBe(true),
    { timeout: 10_000 },
  );
  await waitFor(() => expect(selected()).toMatch(/^(Inventory|Stock)/u));
});

it("edits a fact where it is read, on click and by keyboard", async () => {
  open(fullCategory());
  const description = section("description");
  await userEvent.click(
    within(description).getByText("Couplings kept for repairs."),
  );
  const editor = await screen.findByRole("textbox");
  await waitFor(() => expect(editor).toHaveFocus());
  // Page keys are only text inside a field.
  await userEvent.keyboard("je");
  expect(editor).toHaveValue("jeCouplings kept for repairs.");
  expect(document.querySelector("[data-row-cursor]")).toBeNull();
  await userEvent.keyboard("{Escape}");
  await within(description).findByText("Couplings kept for repairs.");
  expect(calls.some(({ operation }) => operation.includes("update"))).toBe(
    false,
  );

  await userEvent.click(
    within(section("about")).getByRole("button", { name: "No" }),
  );
  await expect.element(page.getByRole("option", { name: "Yes" })).toBeVisible();
});

it("reviews a spending change in a guarded dialog", async () => {
  const requests: unknown[] = [];
  const undo = {
    request: {
      action: "productCategory" as const,
      productCategoryId: FULL,
      spendingCategoryMode: "inherit" as const,
      spendingCategoryId: null,
    },
    fingerprint: "c".repeat(64),
  };
  const apply = vi.fn<Answer>();
  answers["spendingClassification.apply"] = apply;
  const previewAnswer = answers["spendingClassification.preview"];
  answers["spendingClassification.preview"] = (input) => {
    requests.push((input as { request: unknown }).request);
    return previewAnswer?.(input);
  };
  open(fullCategory());
  const change = screen.getByRole("button", { name: "Change spending" });
  await screen.findByRole("table", { name: /Elbows/u });
  await userEvent.click(await waitForReady(change));
  let dialog = await screen.findByRole("dialog", { name: "Change spending" });

  // Untouched, the parent is left out; cleared, it is sent as none.
  const previewButton = () =>
    within(dialog).getByRole("button", { name: "Preview historical impact" });
  const save = () =>
    within(dialog).findByRole("button", { name: "Save reviewed change" });
  await userEvent.click(previewButton());
  await save();
  expect(requests[0]).not.toHaveProperty("parentId");
  await userEvent.click(
    within(dialog).getByRole("button", { name: "Clear Parent category" }),
  );
  // An edit throws the preview away.
  expect(
    within(dialog).queryByRole("button", { name: "Save reviewed change" }),
  ).toBeNull();
  await userEvent.click(previewButton());
  await save();
  expect(requests[1]).toMatchObject({ parentId: null });

  // Closing with a draft asks first.
  await userEvent.keyboard("{Escape}");
  const confirm = await screen.findByRole("alertdialog");
  await userEvent.click(
    within(confirm).getByRole("button", { name: "Keep editing" }),
  );
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

  // A preview the records have moved past is refused and says so.
  apply.mockRejectedValueOnce(
    new Error("Spending changed after preview; review a fresh preview"),
  );
  await userEvent.click(await save());
  await within(dialog).findByText(/changed after preview/u);

  // Applied, it closes freely, and Undo is still there on reopening.
  apply.mockImplementation((input) => ({
    applied: true,
    updatedRecords: 1,
    impact: review(
      (input as { request: SpendingClassificationReviewPreview["request"] })
        .request,
    ),
    undo,
  }));
  await userEvent.click(await save());
  await within(dialog).findByRole("button", { name: "Saved" });
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(change).toHaveFocus());
  await userEvent.click(change);
  dialog = await screen.findByRole("dialog", { name: "Change spending" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(apply).toHaveBeenLastCalledWith(undo));
});

it("orders a phone: title, figures, four facts, All details, then content", async () => {
  await page.viewport(390, 844);
  open(fullCategory());
  // Tables read as two-line rows, with the table one tap away.
  const elbows = await screen.findByRole("list", { name: /Elbows/u });
  expect(screen.queryByRole("table", { name: /Elbows/u })).toBeNull();
  const top = (id: string) => section(id).getBoundingClientRect().top;
  const side = screen.getByRole("complementary", { name: "Record details" });
  const toggle = within(side).getByRole("button", { name: "All details" });
  expect(top("spending-classification")).toBeLessThan(top("about"));
  expect(top("about")).toBeLessThan(toggle.getBoundingClientRect().top);
  expect(toggle.getBoundingClientRect().bottom).toBeLessThan(
    top("subcategories"),
  );
  // Spending, stock tracking, description and aliases; the rest is folded.
  expect(within(side).getByText("Aliases")).toBeVisible();
  expect(within(side).getByText("Sort order")).not.toBeVisible();
  expect(visible("photos")).toBe(false);
  await userEvent.click(toggle);
  expect(within(side).getByText("Sort order")).toBeVisible();
  expect(visible("photos")).toBe(true);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
    document.documentElement.clientWidth,
  );
  const catalog = elbows.closest<HTMLElement>("[data-catalog-table]");
  if (!catalog) throw new Error("Missing catalog table");
  await userEvent.click(
    within(catalog).getByRole("button", { name: "Show as table" }),
  );
  expect(screen.getByRole("table", { name: /Elbows/u })).toBeVisible();
});

it("draws one record on a page and in an inspector without sharing ids", async () => {
  const record = fullCategory();
  render(
    <div className="bg-canvas text-foreground">
      <RecordPageBody
        entity="productCategory"
        record={{
          ...record,
          presentation: testDetailPresentation(
            harness.queryClient,
            "productCategory",
            record,
            "page",
          ),
        }}
        onEdit={() => {}}
        surface="page"
      />
      <div style={{ width: 420 }}>
        <RecordPageBody
          entity="productCategory"
          record={{
            ...record,
            presentation: testDetailPresentation(
              harness.queryClient,
              "productCategory",
              record,
              "inspector",
            ),
          }}
          onEdit={() => {}}
          surface="inspector"
        />
      </div>
    </div>,
    { wrapper: harness.wrapper },
  );
  await waitFor(() =>
    expect(screen.getAllByRole("table", { name: /Elbows/u }).length).toBe(2),
  );
  const ids = [...document.querySelectorAll("[id]")].map(({ id }) => id);
  expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);
});

it("sends an inspector's tab and Activity links to the record's full page", async () => {
  answers["auditLog.list"] = () => ({
    entries: [
      {
        entryKey: "change-1",
        entityKind: "productCategory",
        entityId: FULL,
        canonicalEntityId: null,
        entityName: "Synthetic fittings",
        displayImage: null,
        action: "update",
        changes: {},
        references: {},
        userId: "synthetic-user",
        channel: "system",
        source: { icon: "automation", label: "Cubby" },
        oauthClient: null,
        device: null,
        runId: null,
        createdAt: new Date(),
        user: null,
        writeSource: null,
      },
    ],
  });
  open(fullCategory(), "inspector");
  const at = () => {
    const { pathname, hash } = harness.router.state.location;
    return `${pathname}#${hash}`;
  };
  await screen.findByRole("table", { name: /Elbows/u });
  await userEvent.click(screen.getByLabelText("Show all 18 products"));
  await waitFor(() => expect(at()).toContain(`${FULL}#tab:catalog`));

  await userEvent.click(
    screen.getByRole("button", { name: "How Cubby knows this" }),
  );
  const changed = await waitFor(() => {
    const link = document.querySelector<HTMLAnchorElement>(
      "[data-record-changed]",
    );
    if (!link) throw new Error("No latest change");
    return link;
  });
  expect(changed.getAttribute("href")).toContain(`${FULL}#activity`);
  await userEvent.click(changed);
  await waitFor(() => expect(at()).toContain(`${FULL}#activity`));
});

it("keeps links beside a figure that jumps clickable", async () => {
  const jump = vi.fn();
  const visit = vi.fn();
  render(
    <KeyNumbers
      layout="column"
      label="Totals"
      items={[
        {
          label: "On hand",
          value: "3",
          onSelect: jump,
          context: (
            <button type="button" onClick={visit}>
              Synthetic shelf
            </button>
          ),
        },
      ]}
    />,
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Synthetic shelf" }),
  );
  expect(visit).toHaveBeenCalledTimes(1);
  expect(jump).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: /On hand/u }));
  expect(jump).toHaveBeenCalledTimes(1);
});

it("offers retry on a failed figure and keeps stale data visible on refetch error", async () => {
  let failSpend = true;
  const spendRead = answers["entity.monthlyExpenseSpend"];
  answers["entity.monthlyExpenseSpend"] = (input) => {
    if (failSpend) throw new Error("Spend unavailable");
    return spendRead?.(input);
  };
  open(fullCategory());
  const retrySpend = await within(section("totals")).findByRole("button", {
    name: /retry spend over 12 months/iu,
  });
  expect(section("totals")).toHaveTextContent("—");
  failSpend = false;
  await userEvent.click(retrySpend);
  await waitFor(() => expect(section("totals")).toHaveTextContent("$36"));

  // A refetch error after cached data loaded keeps the stale figure visible with Retry.
  failSpend = true;
  await harness.queryClient.refetchQueries({
    predicate: (query) =>
      Array.isArray(query.queryKey) &&
      query.queryKey.some(
        (part) =>
          typeof part === "string" && part.includes("monthlyExpenseSpend"),
      ),
  });
  await within(section("totals")).findByRole("button", {
    name: /retry spend over 12 months/iu,
  });
  expect(section("totals")).toHaveTextContent("$36");
});

it("gives an uncounted relation a View all tab from its list count and switches to full page size", async () => {
  // Simulate an overridden relation that countedDetailRelations skips.
  uncountChildren();
  const listPageSizes: number[] = [];
  const listChildren = childList(12);
  answers["entity.list"] = (input) => {
    const { entity, pagination } = input as {
      entity: string;
      pagination: { pageIndex: number; pageSize: number };
    };
    if (entity === "productCategory") listPageSizes.push(pagination.pageSize);
    return listChildren(input);
  };

  open(fullCategory());
  const viewAll = await within(section("subcategories")).findByRole("button", {
    name: /view all subcategories/iu,
  });
  expect(listPageSizes[0]).toBe(OVERVIEW_READ);

  await userEvent.click(viewAll);
  await waitFor(() => expect(selected()).toMatch(/^Subcategories/u));
  await waitFor(() =>
    expect(listPageSizes.some((size) => size > OVERVIEW_READ)).toBe(true),
  );
  await within(section("subcategories")).findByRole("link", {
    name: "Synthetic branch 12",
  });
});

it("says a missing spending category once, in Spending", async () => {
  const sparse = sparseCategory();
  open({
    ...sparse,
    fields: {
      ...sparse.fields,
      dataQuality: computed({
        status: "needs_data",
        score: 0,
        passed: 0,
        missing: 1,
        exempt: 0,
        facets: [],
        gaps: [
          {
            check: "category_spending_category",
            facet: "linkage",
            kind: "missing",
            targetType: "productCategory",
            targetId: SPARSE,
            message: "No spending category is mapped.",
          },
        ],
        exceptions: [],
        relatedGaps: [],
        relatedExceptions: [],
      }),
    },
  });

  expect(
    section("spending-classification").querySelector(
      '[data-quality-state="gap"]',
    ),
  ).toHaveTextContent("Spending category · Missing data");
  expect(document.querySelector("[data-side-gaps]")).toBeEmptyDOMElement();
});

it("gates More Add actions on member permission and executes edit/create actions", async () => {
  const onEdit = vi.fn();
  const sparse = sparseCategory();
  // Neither an editor nor the server's yes: no Add actions offered in More.
  const noActions = Object.assign({ ...sparse }, { actions: [] });
  const first = render(
    <div className="min-h-screen bg-canvas text-foreground">
      <RecordPageBody
        entity="productCategory"
        record={{
          ...noActions,
          presentation: testDetailPresentation(
            harness.queryClient,
            "productCategory",
            noActions,
            "page",
          ),
        }}
        onEdit={null}
        surface="page"
      />
    </div>,
    { wrapper: harness.wrapper },
  );
  await waitFor(() => expect(visible("subcategories")).toBe(false));
  await userEvent.click(screen.getByRole("button", { name: "More" }));
  expect(screen.queryByRole("menuitem", { name: /^Add /iu })).toBeNull();
  first.unmount();

  // Editable member: choosing Add stock runs onEdit rather than only opening an empty section.
  render(
    <div className="min-h-screen bg-canvas text-foreground">
      <RecordPageBody
        entity="productCategory"
        record={{
          ...sparse,
          presentation: testDetailPresentation(
            harness.queryClient,
            "productCategory",
            sparse,
            "page",
          ),
        }}
        onEdit={onEdit}
        surface="page"
      />
    </div>,
    { wrapper: harness.wrapper },
  );
  await waitFor(() => expect(visible("subcategories")).toBe(false));
  await userEvent.click(screen.getByRole("button", { name: "More" }));
  const addStock = await screen.findByRole("menuitem", {
    name: /Add stock/iu,
  });
  await userEvent.click(addStock);
  expect(onEdit).toHaveBeenCalledTimes(1);
});

it("implements ARIA tabs with roving tabindex and keeps focus when choosing All from More", async () => {
  open(fullCategory());
  await screen.findByRole("table", { name: /Elbows/u });

  const tablist = screen.getByRole("tablist", { name: "Record sections" });
  const tabs = within(tablist).getAllByRole("tab");
  const overviewTab = tab(/^Overview/u);
  const productsTab = tab(/^Products/u);
  expect(overviewTab).toHaveAttribute("aria-selected", "true");
  expect(overviewTab).toHaveAttribute("tabindex", "0");
  expect(productsTab).toHaveAttribute("aria-selected", "false");
  expect(productsTab).toHaveAttribute("tabindex", "-1");
  expect(tabs.filter((t) => t.getAttribute("tabindex") === "0")).toHaveLength(
    1,
  );

  const panelId = overviewTab.getAttribute("aria-controls");
  expect(panelId).toBeTruthy();
  const panel = screen.getByRole("tabpanel");
  expect(panel.id).toBe(panelId);
  expect(panel).toHaveAttribute("aria-labelledby", overviewTab.id);

  await userEvent.click(screen.getByRole("button", { name: "More" }));
  await userEvent.click(
    await screen.findByRole("menuitem", { name: "All sections" }),
  );
  await waitFor(() => expect(selected()).toBe("All sections"));
  // Focus must not drop to document.body after choosing All sections from More.
  await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  expect(
    document.activeElement === panel ||
      panel.contains(document.activeElement) ||
      tablist.contains(document.activeElement),
  ).toBe(true);
});

it("observes and focuses a fragment target that mounts asynchronously later", async () => {
  await harness.router.navigate({ to: ".", hash: "late-target" });
  open(fullCategory());

  // Mount the delayed target inside the workspace after initial render.
  const late = document.createElement("div");
  late.id = "late-target";
  late.tabIndex = -1;
  late.textContent = "Delayed target";
  document.querySelector("[data-record-workspace]")?.append(late);

  await waitFor(() => expect(document.activeElement).toBe(late));
});

it("does not trigger Enter on a previously selected row that is now hidden", async () => {
  open(fullCategory());
  const firstLink = await within(section("subcategories")).findByRole("link", {
    name: "Synthetic branch 1",
  });
  const clicked = vi.fn((event: Event) => event.preventDefault());
  firstLink.addEventListener("click", clicked);

  // Move row cursor to the first subcategory row.
  await userEvent.keyboard("j");
  await waitFor(() =>
    expect(document.querySelector("[data-row-cursor]")).not.toBeNull(),
  );

  // Switch to the Photos tab so subcategories is now hidden.
  await userEvent.click(tab(/^Photos/u));
  await waitFor(() => expect(visible("subcategories")).toBe(false));
  // Move focus off the tab button onto the tabpanel, then press Enter.
  screen.getByRole("tabpanel").focus();
  await userEvent.keyboard("{Enter}");
  expect(clicked).not.toHaveBeenCalled();
});

it("keeps fallback-only images visible and supports viewer order, keyboard and touch", async () => {
  const fallbackOnly = mock(categoryDetail, {
    seed: 9,
    overrides: {
      id: SPARSE,
      name: "Fallback category",
      description: null,
      aliases: [],
      inventoryTagPresets: [],
      hiddenInventoryTagPresets: [],
      parentId: null,
      sortOrder: 0,
      groupOnly: false,
      spendingCategoryMode: "inherit",
      spendingCategoryName: null,
      spendingCategoryEmoji: null,
      spendingCategoryMapping: {
        state: "unmapped",
        category: null,
        source: null,
        path: "Fallback category",
      },
      displayCover: { image: null, count: 0, coverMode: "auto" },
      displayFallbacks: [photo(0), photo(1), photo(2)],
      attachments: [],
      fields: {
        displayImages: computed([]),
        emoji: unset(),
        feature: unset(),
        commodity: unset(),
        stockTracked: unset(),
        spendingCategoryId: computed(null),
        parentName: computed(null),
        productCount: computed(0),
        dataQuality: computed(null),
      },
    },
  });
  open(fallbackOnly);
  const photosSection = await waitFor(() => section("photos"));
  const thumbs = within(photosSection).getAllByRole("button", {
    name: /^View Copper elbow/u,
  });
  expect(thumbs).toHaveLength(3);

  // Open the first thumbnail: viewer preserves order (1 of 3) and steps via keyboard and touch.
  await userEvent.click(thumbs[0]!);
  await screen.findByText(/1 of 3/u);
  await userEvent.keyboard("{ArrowRight}");
  await screen.findByText(/2 of 3/u);
  await userEvent.keyboard("{ArrowLeft}");
  await screen.findByText(/1 of 3/u);
  await userEvent.keyboard("{ArrowRight}");
  await screen.findByText(/2 of 3/u);

  const stage = document.querySelector<HTMLElement>(
    "[data-photo-viewer-stage]",
  )!;
  expect(stage).not.toBeNull();
  const makeTouch = (clientX: number, clientY: number) =>
    new Touch({ identifier: 1, target: stage, clientX, clientY });
  stage.dispatchEvent(
    new TouchEvent("touchstart", {
      bubbles: true,
      touches: [makeTouch(240, 120)],
    }),
  );
  stage.dispatchEvent(
    new TouchEvent("touchend", {
      bubbles: true,
      changedTouches: [makeTouch(120, 120)],
    }),
  );
  await screen.findByText(/3 of 3/u);
});

it("keeps a tab-only workflow section mounted when leaving its tab so edits survive", async () => {
  // Mark Category's `spending-classification` section as tab-only + workflow: true for this test.
  editSection("spending-classification", (sec) =>
    sec.body.kind === "custom"
      ? {
          ...sec,
          tab: true,
          body: { ...sec.body, workflow: true },
        }
      : sec,
  );

  open(sparseCategory());
  const spendingTab = await waitFor(() => tab(/^Spending/u));
  await userEvent.click(spendingTab);
  await waitFor(() => expect(visible("spending-classification")).toBe(true));

  // Attach a DOM marker (equivalent to preserved React state/draft) on the mounted subtree.
  const spendingEl = section("spending-classification");
  const inner = spendingEl.querySelector<HTMLElement>(
    '[data-slot="section-frame-body"]',
  )!;
  inner.dataset.draftMarker = "kept";

  // Leave the tab for Overview and come back: the workflow section stayed mounted.
  await userEvent.click(tab(/^Overview/u));
  await waitFor(() => expect(visible("spending-classification")).toBe(false));
  expect(document.getElementById("spending-classification")).toBe(spendingEl);

  await userEvent.click(tab(/^Spending/u));
  await waitFor(() => expect(visible("spending-classification")).toBe(true));
  expect(
    section("spending-classification").querySelector<HTMLElement>(
      '[data-slot="section-frame-body"]',
    )?.dataset.draftMarker,
  ).toBe("kept");
});

/** Commands answer once the page is hydrated. */
async function waitForReady(element: HTMLElement) {
  await waitFor(() => expect(element).toBeEnabled());
  return element;
}

/** Rewrites the summary this page is drawn from, for one test. */
type Summary = NonNullable<
  ReturnType<typeof readSummary>
>["primary"]["summary"];
const readSummary = () =>
  harness.queryClient.getQueryData(
    entityMetadataQueryOptions("productCategory").queryKey,
  );
function editSummary(edit: (summary: Summary) => Summary) {
  const { queryKey } = entityMetadataQueryOptions("productCategory");
  const metadata = readSummary();
  if (!metadata) throw new Error("Category metadata is missing");
  harness.queryClient.setQueryData(queryKey, {
    ...metadata,
    primary: {
      ...metadata.primary,
      summary: edit(metadata.primary.summary),
    },
  });
}
const editPage = (edit: (page: ResolvedRecordPage) => ResolvedRecordPage) =>
  editSummary((summary) => ({ ...summary, page: edit(summary.page) }));
const editSection = (
  id: string,
  edit: (section: ResolvedSection) => ResolvedSection,
) =>
  editPage((resolved) => ({
    ...resolved,
    sections: resolved.sections.map((entry) =>
      entry.id === id ? edit(entry) : entry,
    ),
  }));
/** The graph cannot count subcategories: only their own table can. */
const uncountChildren = () =>
  editSummary((summary) => ({
    ...summary,
    detail: {
      ...summary.detail,
      relationFilterOverrides: { children: { descriptor: "parentId" } },
    },
  }));

/** Draws a test component as one of the category's custom sections. */
function drawAs(
  id: "catalog" | "spending-classification",
  Body: DetailSlotComponent<"productCategory">,
) {
  const slots = getEntityWebPlugin("productCategory")?.detailSlots as Record<
    string,
    unknown
  >;
  const original = slots[id];
  slots[id] = implemented({
    component: lazy(async () => ({ default: Body })),
  });
  undoSlots.push(() => {
    slots[id] = original;
  });
}
const undoSlots: (() => void)[] = [];
afterEach(() => {
  for (const undo of undoSlots.splice(0)) undo();
});

/** The failure a section says in its own frame, above whatever loaded. */
const retryButton = (id: string) =>
  [
    ...section(id).querySelectorAll<HTMLElement>(
      ':is(output, [role="status"], [aria-live="polite"]) button',
    ),
  ].find(
    (button) =>
      // A failure also offers Copy, beside its reason.
      /retry|try again/iu.test(button.textContent ?? "") &&
      button.getClientRects().length > 0,
  );
const failureOn = (id: string) =>
  waitFor(() => expect(retryButton(id)).toBeDefined());
const retryOn = (id: string) => {
  const button = retryButton(id);
  if (!button) throw new Error(`#${id} offers no Retry`);
  button.click();
};
// `userEvent` finds a button by part of its name, which "Show 3 more" shares.
const openMore = () => screen.getByRole("button", { name: "More" }).click();
const chooseFromMore = async (name: RegExp | string) => {
  openMore();
  await userEvent.click(await screen.findByRole("menuitem", { name }));
};
const childList = (total: number) => (input: unknown) => {
  const { entity, fields, pagination } = input as {
    entity: string;
    fields?: string[];
    pagination: { pageIndex: number; pageSize: number };
  };
  if (entity !== "productCategory") return never();
  const start = pagination.pageIndex * pagination.pageSize;
  const rows = Array.from({ length: total }, (_, index) => index).slice(
    start,
    start + pagination.pageSize,
  );
  return {
    selectedFields: fields,
    items: rows.map((index) => ({
      ...mock(categoryItem, {
        seed: index + 1,
        overrides: {
          id: testShortcode("productCategory", `listed-child-${index}`),
          name: `Synthetic branch ${index + 1}`,
        },
      }),
      actions: [],
    })),
    meta: {
      hasNextPage: start + rows.length < total,
      pageIndex: pagination.pageIndex,
      pageSize: pagination.pageSize,
      totalCount: total,
      sums: {},
    },
  };
};

it("keeps one instance of a folded workflow, and its draft, through All and tabs", async () => {
  let mounts = 0;
  drawAs("spending-classification", ({ place }) => {
    useEffect(() => {
      mounts += 1;
    }, []);
    // More than the overview holds, so the section has a tab of its own too.
    useReportSectionLoad(place, { state: "ready", count: 40, hasMore: true });
    const [draft, setDraft] = useState("");
    return (
      <input
        aria-label="Synthetic draft"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
    );
  });
  editSection("spending-classification", (entry) => ({
    ...entry,
    weight: "evidence",
    folded: true,
    draws: ["view:synthetic-work"],
    body: { kind: "custom", workflow: true, explains: null },
  }));
  open(fullCategory());
  (await screen.findByRole("button", { name: "Spending" })).click();
  await userEvent.type(
    await screen.findByRole("textbox", { name: "Synthetic draft" }),
    "half a sentence",
  );
  const kept = () => {
    const drafts = document.querySelectorAll<HTMLInputElement>(
      '[aria-label="Synthetic draft"]',
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toHaveValue("half a sentence");
    expect(mounts).toBe(1);
  };
  await chooseFromMore("All sections");
  await waitFor(() => expect(selected()).toBe("All sections"));
  kept();
  await userEvent.click(tab(/^Spending/u));
  await waitFor(() => expect(selected()).toMatch(/^Spending/u));
  expect(visible("spending-classification")).toBe(true);
  kept();
  await userEvent.click(tab(/^Photos/u));
  await waitFor(() => expect(visible("spending-classification")).toBe(false));
  kept();
  await userEvent.click(tab(/^Overview/u));
  await waitFor(() => expect(visible("spending-classification")).toBe(true));
  kept();
});

it("leaves a closed section unread unless it reports for itself", async () => {
  let mounts = 0;
  const Counted: DetailSlotComponent<"productCategory"> = ({ place }) => {
    useEffect(() => {
      mounts += 1;
    }, []);
    useReportSectionLoad(place, { state: "empty" });
    return <p>Synthetic log</p>;
  };
  drawAs("spending-classification", Counted);
  const close = (selfReporting: boolean) =>
    editSection("spending-classification", (entry) => ({
      ...entry,
      weight: "evidence",
      folded: true,
      selfReporting,
      draws: ["view:synthetic-log"],
      body: { kind: "custom", workflow: false, explains: null },
    }));
  close(false);
  const first = open(fullCategory());
  await screen.findByRole("table", { name: /Elbows/u });
  expect(visible("spending-classification")).toBe(true);
  expect(mounts).toBe(0);
  screen.getByRole("button", { name: "Spending" }).click();
  await waitFor(() => expect(mounts).toBe(1));
  first.unmount();

  // Opted in, the same section reads while closed and hides when it is empty.
  mounts = 0;
  close(true);
  open(fullCategory());
  await waitFor(() => expect(mounts).toBe(1));
  await waitFor(() => expect(visible("spending-classification")).toBe(false));
});

it("loads what a section only reads", async () => {
  editSection("catalog", (entry) => ({
    ...entry,
    reads: [
      "report:vendor.mail-search",
      "records:relation:children",
      "chart:relation:products",
    ],
  }));
  open(fullCategory());
  await waitFor(() =>
    expect(calls).toContainEqual({
      operation: "entityReport.getMany",
      input: expect.objectContaining({ slots: ["vendor.mail-search"] }),
    }),
  );
  expect(
    calls
      .filter(({ operation }) =>
        ["entity.connectedRecords", "entity.monthlyExpenseSpend"].includes(
          operation,
        ),
      )
      .map(({ input }) => (input as { viewKey: string }).viewKey),
  ).toEqual(expect.arrayContaining(["relation:children", "relation:products"]));
});

it("clears a failed first read once Retry works", async () => {
  uncountChildren();
  let failing = true;
  const list = childList(2);
  answers["entity.list"] = (input) => {
    if (failing) throw new Error("Synthetic outage");
    return list(input);
  };
  open(fullCategory());
  const children = () => within(section("subcategories"));
  await failureOn("subcategories");
  // One failure, said once.
  expect(
    children().getAllByRole("button", { name: /retry|try again/iu }),
  ).toHaveLength(1);
  failing = false;
  retryOn("subcategories");
  await children().findByRole("link", { name: "Synthetic branch 1" });
  await waitFor(() =>
    expect(
      children().queryByRole("button", { name: /retry|try again/iu }),
    ).toBeNull(),
  );
  expect(section("subcategories").textContent).toMatch(/^Subcategories\s*2/u);
});

it("clears a failed report of its own after Retry, on a closed section too", async () => {
  let failing = true;
  drawAs("spending-classification", ({ place }) => {
    const [state, setState] = useState<"error" | "ready">("error");
    useReportSectionLoad(place, {
      state,
      error: state === "error" ? new Error("Synthetic outage") : undefined,
      retry: () => setState(failing ? "error" : "ready"),
    });
    return <p>Synthetic {state}</p>;
  });
  editSection("spending-classification", (entry) => ({
    ...entry,
    weight: "evidence",
    folded: true,
    draws: ["view:synthetic-log"],
    body: { kind: "custom", workflow: false, explains: null },
  }));
  open(fullCategory());
  const toggle = await screen.findByRole("button", { name: "Spending" });
  toggle.click();
  await screen.findByText("Synthetic error");
  toggle.click();
  await waitFor(() =>
    expect(screen.getByText("Synthetic error")).not.toBeVisible(),
  );
  failing = false;
  retryOn("spending-classification");
  await waitFor(() =>
    expect(
      within(section("spending-classification")).queryByRole("button", {
        name: /retry|try again/iu,
      }),
    ).toBeNull(),
  );
});

/** Puts a report that loads a page at a time where the subcategories were. */
const pagedReport = () =>
  editSection("subcategories", (entry) => ({
    ...entry,
    title: "Synthetic changes",
    draws: ["report:run.changes"],
    body: { kind: "report", report: "run.changes", explains: null },
  }));
const changePage = (input: unknown) => {
  const second = (input as { cursor?: string }).cursor !== undefined;
  return {
    blocks: [
      {
        kind: "records",
        title: "Changes",
        rows: [
          {
            entity: null,
            id: null,
            title: second ? "Second change" : "First change",
            trailing: null,
          },
        ],
        empty: "None",
      },
    ],
    ...(second ? {} : { nextCursor: "synthetic-next" }),
  };
};

it("lists a report's first rows and leaves the rest to its full view", async () => {
  editSection("subcategories", (entry) => ({
    ...entry,
    title: "Synthetic stock",
    limit: 6,
    draws: ["report:product.labels"],
    body: { kind: "report", report: "product.labels", explains: null },
  }));
  answers["entityReport.getMany"] = () => ({
    reports: [
      {
        slot: "product.labels",
        report: {
          blocks: [
            { kind: "note", text: "Synthetic verdict" },
            {
              kind: "records",
              presentation: "timeline",
              empty: "",
              rows: Array.from({ length: 8 }, (_, index) => ({
                entity: null,
                id: null,
                title: `Synthetic stage ${index + 1}`,
                trailing: null,
              })),
            },
            {
              kind: "records",
              empty: "",
              rows: Array.from({ length: 11 }, (_, index) => ({
                entity: null,
                id: null,
                title: `Synthetic item ${index + 1}`,
                trailing: null,
              })),
            },
          ],
        },
      },
    ],
  });
  open(fullCategory());
  const stock = () => within(section("subcategories"));
  await stock().findByText("Synthetic item 6");
  expect(stock().queryByText("Synthetic item 7")).toBeNull();
  expect(stock().getByText("Showing 6 of 11")).toBeVisible();
  // The last stage of a pipeline is often the one with its command.
  expect(stock().getByText("Synthetic stage 8")).toBeVisible();
  // A search over part of a list would miss the rest.
  expect(stock().queryByRole("searchbox")).toBeNull();
  await userEvent.click(
    stock().getByRole("button", { name: "View all synthetic stock" }),
  );
  await stock().findByText("Synthetic item 11");
  expect(stock().getByText("Synthetic verdict")).toBeVisible();
  expect(selected()).toMatch(/^Synthetic stock/u);
});

it("clears a paged report's failed first read once Retry works", async () => {
  pagedReport();
  let failing = true;
  answers["entityReport.get"] = (input) => {
    if (failing) throw new Error("Synthetic outage");
    return changePage(input);
  };
  open(fullCategory());
  await failureOn("subcategories");
  failing = false;
  retryOn("subcategories");
  await within(section("subcategories")).findByText("First change");
  await waitFor(() => expect(retryButton("subcategories")).toBeUndefined());
});

it("keeps a paged report's full view open once every page is loaded", async () => {
  pagedReport();
  answers["entityReport.get"] = changePage;
  open(fullCategory());
  await within(section("subcategories")).findByText("First change");
  await userEvent.click(await waitFor(() => tab(/^Synthetic changes/u)));
  await waitFor(() => expect(selected()).toMatch(/^Synthetic changes/u));
  await userEvent.click(
    within(section("subcategories")).getByRole("button", {
      name: "Load more",
    }),
  );
  await within(section("subcategories")).findByText("Second change");
  expect(selected()).toMatch(/^Synthetic changes/u);
});

it("keeps the open full view of a section that starts a new read for it", async () => {
  const limits: (number | null | undefined)[] = [];
  drawAs("spending-classification", ({ place }) => {
    const rows = place?.rows;
    useEffect(() => {
      limits.push(rows);
    }, [rows]);
    useReportSectionLoad(
      place,
      rows === null ? { state: "pending" } : { state: "ready", hasMore: true },
    );
    return <p>Synthetic rows</p>;
  });
  editSection("spending-classification", (entry) => ({
    ...entry,
    weight: "content",
    limit: 6,
    draws: ["view:synthetic-list"],
    body: { kind: "custom", workflow: false, explains: null },
  }));
  open(fullCategory());
  await userEvent.click(await waitFor(() => tab(/^Spending/u)));
  await waitFor(() => expect(selected()).toMatch(/^Spending/u));
  // Its rows are on the way. Falling back to the overview would find the
  // overflow again, and swap between the two for good.
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(limits).toEqual([6, null]);
  expect(selected()).toMatch(/^Spending/u);
  expect(visible("subcategories")).toBe(false);
});

it("keeps the open full view while its larger page loads, and after it fails", async () => {
  uncountChildren();
  const list = childList(12);
  const larger: { resolve: () => void; reject: () => void }[] = [];
  answers["entity.list"] = (input) => {
    const { entity, pagination } = input as {
      entity: string;
      pagination: { pageSize: number };
    };
    return entity !== "productCategory" || pagination.pageSize === OVERVIEW_READ
      ? list(input)
      : new Promise((resolve, reject) => {
          larger.push({
            resolve: () => resolve(list(input)),
            reject: () => reject(new Error("Synthetic outage")),
          });
        });
  };
  open(fullCategory());
  await userEvent.click(
    await within(section("subcategories")).findByRole("button", {
      name: /view all subcategories/iu,
    }),
  );
  await waitFor(() => expect(larger).toHaveLength(1));
  expect(selected()).toMatch(/^Subcategories/u);
  larger[0]?.reject();
  await failureOn("subcategories");
  expect(selected()).toMatch(/^Subcategories/u);
  retryOn("subcategories");
  await waitFor(() => expect(larger).toHaveLength(2));
  larger[1]?.resolve();
  await within(section("subcategories")).findByRole("link", {
    name: "Synthetic branch 12",
  });
  // Every row is loaded now, and the tab that holds them stays.
  expect(selected()).toMatch(/^Subcategories/u);
  await userEvent.click(tab(/^Overview/u));
  await within(section("subcategories")).findByRole("button", {
    name: /view all subcategories/iu,
  });
});

it("says when Connected could not load, with Retry and the graph", async () => {
  // Only a direct relation is left to Connected, and the graph can count it.
  editPage((resolved) => ({
    ...resolved,
    sections: resolved.sections
      .filter(({ id }) => id !== "subcategories")
      .map((entry) =>
        entry.id === "connected" ? { ...entry, draws: [] } : entry,
      ),
    remainder: {
      ...resolved.remainder,
      page: {
        ...resolved.remainder.page,
        relations: ["children"],
        indirect: [],
      },
    },
  }));
  const read = answers["entity.connectedRecordsPreview"];
  let failing = true;
  answers["entity.connectedRecordsPreview"] = (input) => {
    if (failing) throw new Error("Synthetic outage");
    return read?.(input);
  };
  open(fullCategory());
  const connected = await waitFor(() => section("connected"));
  await failureOn("connected");
  expect(connected.querySelector('a[href^="/graph"]')).toBeVisible();
  failing = false;
  retryOn("connected");
  await within(section("connected")).findByRole("link", {
    name: /Synthetic repair/u,
  });
  expect(
    within(section("connected")).queryByRole("button", {
      name: /retry|try again/iu,
    }),
  ).toBeNull();
});

it("never draws a count nobody knows as 0", async () => {
  editSection("totals", (entry) => ({
    ...entry,
    body: {
      kind: "figures",
      figures: [
        {
          title: "Branches",
          output: "relation:children",
          qualifier: null,
          jump: "subcategories",
        },
      ],
    },
  }));
  answers["entity.graph"] = () => ({
    nodes: [],
    edges: [],
    branches: [],
    truncated: false,
  });
  open(fullCategory());
  await waitFor(() => expect(section("totals")).toHaveTextContent("—"));
  expect(section("totals").textContent).not.toMatch(/0/u);
});

it("offers no Add anywhere to a member who may not create", async () => {
  const locked = {
    ...fullCategory(),
    actions: [{ id: "edit", enabled: false, reason: "Read-only" }],
  } as ReturnType<typeof fullCategory>;
  const first = open(locked);
  await screen.findByRole("table", { name: /Elbows/u });
  await screen.findByRole("link", { name: "Synthetic branch 1" });
  const adds = () =>
    screen.queryAllByRole("button", { name: /^(?:Add|New) /iu });
  expect(adds()).toEqual([]);
  first.unmount();

  // Empty, and revealed by a link while empty.
  await harness.router.navigate({ to: ".", hash: "subcategories" });
  open({
    ...sparseCategory(),
    actions: [{ id: "edit", enabled: false, reason: "Read-only" }],
  } as ReturnType<typeof sparseCategory>);
  await waitFor(() => expect(visible("subcategories")).toBe(true));
  expect(adds()).toEqual([]);
  openMore();
  await screen.findByRole("menuitem", { name: "All sections" });
  expect(screen.queryByRole("menuitem", { name: /^Add /iu })).toBeNull();
});

it("adds a first record from the empty section, a revealed one, and More", async () => {
  open(sparseCategory());
  const dialogFor = async (name: RegExp) => {
    // Opening the first editor also loads its lazy dialog and field chunks.
    const dialog = await screen.findByRole(
      "dialog",
      { name },
      { timeout: 10_000 },
    );
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    return dialog;
  };
  // The empty catalog keeps its place, with the one Add it has.
  const adds = await within(section("catalog")).findAllByRole("button", {
    name: /^Add /iu,
  });
  expect(adds.map((button) => button.getAttribute("aria-label"))).toEqual([
    "Add product",
  ]);
  await userEvent.click(adds[0]!);
  await dialogFor(/product/iu);

  // More reveals the empty table and opens its dialog; the heading reopens it.
  await waitFor(() => expect(visible("subcategories")).toBe(false));
  await chooseFromMore(/Add subcategor/iu);
  await dialogFor(/categor/iu);
  expect(visible("subcategories")).toBe(true);
  await userEvent.click(
    within(section("subcategories")).getByRole("button", {
      name: /add subcategories/iu,
    }),
  );
  await dialogFor(/categor/iu);
});

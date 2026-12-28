import type { ProductCatalogOut } from "@cubby/schemas/catalog-table";
import type { ConnectedRecordsPreviewOutput } from "@cubby/schemas/connected-records";
import type { EntityGraphOutput } from "@cubby/schemas/entity-graph";
import type { SpendingClassificationReviewPreview } from "@cubby/schemas/spending-classification-review";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { finalizeCatalogTableSection } from "~/domains/product/server/repo/catalog-table-finalize";
import { installFeatures } from "~/domains/registry";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
import { getEntityDetailOutputSchema } from "~/server/entity-reads/detail-contracts";
import { getEntityListItemSchema } from "~/server/entity-reads/list-contracts";

import { RecordPageBody } from "./record-page-body";

installFeatures();
await ensureAllEntityWebPlugins();

const categoryDetail = getEntityDetailOutputSchema("productCategory");
const categoryItem = getEntityListItemSchema("productCategory");

const FULL = testShortcode("productCategory", "page-full");
const SPARSE = testShortcode("productCategory", "page-sparse");
const PARENT = testShortcode("productCategory", "page-parent");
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

const fullCategory = (description = "Couplings kept for repairs.") =>
  mock(categoryDetail, {
    seed: 7,
    overrides: {
      id: FULL,
      name: "Synthetic fittings",
      description,
      aliases: ["pipe parts"],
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
  });

const sparseCategory = () =>
  mock(categoryDetail, {
    seed: 7,
    overrides: {
      id: SPARSE,
      name: "Synthetic netting",
      description: null,
      aliases: [],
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
  });

const catalogRows = Array.from({ length: 14 }, (_, index) => ({
  id: testShortcode("product", `page-row-${index}`),
  name: `Copper elbow ${index + 1}`,
  brand: "Alder Brass",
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
  productCount: id === FULL ? 14 : 0,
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
      ["products", "product", 14],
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

const never = () => new Promise(() => {});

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
    if (!answer) return new Promise(() => {});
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
        record={record}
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
  document.querySelector('[data-dossier-tab][aria-selected="true"]')
    ?.textContent;
const visible = (id: string) =>
  (document.getElementById(id)?.getClientRects().length ?? 0) > 0;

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
  expect(section("catalog").textContent).toMatch(/^Products\s*14/u);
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
    "No spending category",
  );
  await userEvent.click(screen.getByRole("button", { name: "More" }));
  await expect
    .element(page.getByRole("menuitem", { name: /Add subcategor/iu }))
    .toBeVisible();
});

it("names a missing fact once in its row and once in Gaps", async () => {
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
  const about = section("about");
  expect(about.textContent?.match(/Description/gu)).toHaveLength(2);
  const mark = about.querySelector('[data-quality-state="gap"]');
  expect(mark).toHaveTextContent("Description · Missing data");
  expect(
    mark?.querySelector("[data-quality-label]")?.getBoundingClientRect().width,
  ).toBeLessThanOrEqual(1);
  expect(screen.getByRole("link", { name: "Description" })).toBeVisible();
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
  await waitFor(() => expect(selected()).toBe("Activity"));

  await userEvent.click(tab(/^Photos/u));
  await waitFor(() => expect(selected()).toMatch(/^Photos/u));
  harness.router.history.back();
  await waitFor(() => expect(selected()).toBe("Activity"));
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

it("edits a fact where it is read, on click and by keyboard", async () => {
  open(fullCategory());
  const about = section("about");
  await userEvent.click(within(about).getByText("Couplings kept for repairs."));
  const editor = await screen.findByRole("textbox");
  await waitFor(() => expect(editor).toHaveFocus());
  // Page keys are only text inside a field.
  await userEvent.keyboard("je");
  expect(editor).toHaveValue("jeCouplings kept for repairs.");
  expect(document.querySelector("[data-row-cursor]")).toBeNull();
  await userEvent.keyboard("{Escape}");
  await within(about).findByText("Couplings kept for repairs.");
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
  await screen.findByRole("table", { name: /Elbows/u });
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
});

it("draws one record on a page and in an inspector without sharing ids", async () => {
  const record = fullCategory();
  render(
    <div className="bg-canvas text-foreground">
      <RecordPageBody
        entity="productCategory"
        record={record}
        onEdit={() => {}}
        surface="page"
      />
      <div style={{ width: 420 }}>
        <RecordPageBody
          entity="productCategory"
          record={record}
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
  const manyChildren = Array.from({ length: 10 }, (_, index) =>
    testShortcode("productCategory", `many-child-${index}`),
  );
  // Simulate an overridden relation that countedDetailRelations skips.
  const metaKey = entityMetadataQueryOptions("productCategory").queryKey;
  const originalMeta =
    harness.queryClient.getQueryData<
      import("~/entity/metadata").EntityMetadataBundle
    >(metaKey);
  if (originalMeta) {
    harness.queryClient.setQueryData(metaKey, {
      ...originalMeta,
      primary: {
        ...originalMeta.primary,
        summary: {
          ...originalMeta.primary.summary,
          detail: {
            ...originalMeta.primary.summary.detail,
            relationFilterOverrides: { children: { descriptor: "parentId" } },
          },
        },
      },
    });
  }
  const listPageSizes: number[] = [];
  answers["entity.list"] = (input) => {
    const { entity, fields, pagination } = input as {
      entity: string;
      fields?: string[];
      pagination: { pageIndex: number; pageSize: number };
    };
    if (entity !== "productCategory") return never();
    listPageSizes.push(pagination.pageSize);
    const start = pagination.pageIndex * pagination.pageSize;
    const slice = manyChildren.slice(start, start + pagination.pageSize);
    return {
      selectedFields: fields,
      items: slice.map((id, index) => ({
        ...mock(categoryItem, {
          seed: start + index + 1,
          overrides: { id, name: `Synthetic branch ${start + index + 1}` },
        }),
        actions: [],
      })),
      meta: {
        hasNextPage: start + slice.length < manyChildren.length,
        pageIndex: pagination.pageIndex,
        pageSize: pagination.pageSize,
        totalCount: manyChildren.length,
        sums: {},
      },
    };
  };

  open(fullCategory());
  const viewAll = await within(section("subcategories")).findByRole("button", {
    name: /view all subcategories/iu,
  });
  expect(listPageSizes[0]).toBe(6);

  await userEvent.click(viewAll);
  await waitFor(() => expect(selected()).toMatch(/^Subcategories/u));
  await waitFor(() =>
    expect(listPageSizes.some((size) => size > 6)).toBe(true),
  );
  await within(section("subcategories")).findByRole("link", {
    name: "Synthetic branch 10",
  });
});

it("links Category's missing spending category gap to its Spending section, not to itself in Gaps", async () => {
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

  const spending = section("spending-classification");
  const gapsBlock = document.querySelector("[data-side-gaps]");
  expect(gapsBlock).not.toBeNull();

  // The gap evidence row lives inside Spending, not on the Gaps list item.
  const gapLink = within(gapsBlock as HTMLElement).getByRole("link", {
    name: "Spending category",
  });
  const targetId = gapLink.getAttribute("href")?.replace(/^#/u, "");
  expect(targetId).toBeTruthy();
  const targetEl = targetId ? document.getElementById(targetId) : null;
  expect(targetEl).not.toBeNull();
  expect(spending.contains(targetEl)).toBe(true);
  expect(gapsBlock!.contains(targetEl)).toBe(false);

  await userEvent.click(gapLink);
  await waitFor(() =>
    expect(spending.contains(document.activeElement)).toBe(true),
  );
});

it("gates More Add actions on member permission and executes edit/create actions", async () => {
  const onEdit = vi.fn();
  const sparse = sparseCategory();
  // Read-only member (onEdit = null): no Add actions offered in More.
  const first = render(
    <div className="min-h-screen bg-canvas text-foreground">
      <RecordPageBody
        entity="productCategory"
        record={sparse}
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
        record={sparse}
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
  let resolveChildren: ((value: unknown) => void) | undefined;
  const listRead = answers["entity.list"];
  answers["entity.list"] = (input) =>
    new Promise((resolve) => {
      resolveChildren = () => resolve(listRead?.(input));
    });
  await harness.router.navigate({ to: ".", hash: "late-target" });
  open(fullCategory());

  // Mount the delayed target inside the workspace after initial render.
  const late = document.createElement("div");
  late.id = "late-target";
  late.tabIndex = -1;
  late.textContent = "Delayed target";
  document.querySelector("[data-record-workspace]")?.append(late);

  await waitFor(() => expect(document.activeElement).toBe(late));
  resolveChildren?.(undefined);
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
  const metaKey = entityMetadataQueryOptions("productCategory").queryKey;
  const originalMeta =
    harness.queryClient.getQueryData<
      import("~/entity/metadata").EntityMetadataBundle
    >(metaKey);
  if (originalMeta) {
    harness.queryClient.setQueryData(metaKey, {
      ...originalMeta,
      primary: {
        ...originalMeta.primary,
        summary: {
          ...originalMeta.primary.summary,
          page: {
            ...originalMeta.primary.summary.page,
            sections: originalMeta.primary.summary.page.sections.map((sec) =>
              sec.id === "spending-classification" && sec.body.kind === "custom"
                ? {
                    ...sec,
                    tab: true,
                    body: { ...sec.body, workflow: true },
                  }
                : sec,
            ),
          },
        },
      },
    });
  }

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

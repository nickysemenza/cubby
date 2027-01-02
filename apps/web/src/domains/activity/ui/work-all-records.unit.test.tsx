import { dataQuality, type DataQuality } from "@cubby/schemas/data-quality";
import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { testShortcode } from "@cubby/schemas/testing";
import { usdaFoodListRow } from "@cubby/schemas/usda";
import { ENTITY_KEYS } from "@cubby/schemas/values/entity-identities";
import { workLedgerRow } from "@cubby/schemas/work-ledger";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  WorkRecordBrowseOut,
  WorkRecordCountsOut,
} from "~/domains/work/work-records.contract";
import { listEntities } from "~/entity/model/list-contracts";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { mock } from "~/lib/test/mock-schema";

import {
  WorkAllRecords,
  WORK_RECORD_ORDER,
  type WorkAllRecordsSearch,
} from "./work-all-records";
import {
  directListSearchFilter,
  listProjectionFields,
  parsePeekRecord,
  recordChecksSummary,
  recordScoreSummary,
  typeChecklistRows,
} from "./work-all-records-model";

const now = "2026-12-30T17:00:00.000Z";
const purchaseId = testShortcode("purchase", "all-records-purchase");
const productId = testShortcode("product", "all-records-product");
const runId = testShortcode("run", "all-records-run");

const purchaseQuality: DataQuality = dataQuality.parse({
  status: "needs_data",
  score: 84,
  passed: 6,
  missing: 1,
  exempt: 0,
  earnedWeight: 11,
  totalWeight: 13,
  halved: false,
  facets: [],
  gaps: [
    {
      check: "purchase_primary_evidence",
      facet: "paperwork",
      kind: "missing",
      targetType: "purchase",
      targetId: purchaseId,
      message: "Attach a receipt or order email.",
    },
  ],
  exceptions: [],
  relatedGaps: [],
  relatedExceptions: [],
});

const healthyProductQuality: DataQuality = dataQuality.parse({
  status: "complete",
  score: 100,
  passed: 8,
  missing: 0,
  exempt: 0,
  earnedWeight: 16,
  totalWeight: 16,
  halved: false,
  facets: [],
  gaps: [],
  exceptions: [],
  relatedGaps: [],
  relatedExceptions: [],
});

const blankRunQuality: DataQuality = dataQuality.parse({
  status: "not_assessed",
  score: null,
  passed: 0,
  missing: 0,
  exempt: 0,
  earnedWeight: 0,
  totalWeight: 0,
  halved: false,
  facets: [],
  gaps: [],
  exceptions: [],
  relatedGaps: [],
  relatedExceptions: [],
});

function makeCounts(overrides?: {
  usdaAvailable?: boolean;
  usdaCount?: number | null;
}): WorkRecordCountsOut {
  const counts = Object.fromEntries(
    listEntities.map((entity) => [entity, 0]),
  ) as WorkRecordCountsOut["counts"];
  counts.purchase = 2;
  counts.product = 3;
  counts.run = 1;
  const available = overrides?.usdaAvailable ?? true;
  const usdaCount = available ? (overrides?.usdaCount ?? 1) : null;
  return {
    observedAt: now,
    counts,
    usdaLinked: {
      available,
      count: usdaCount,
      error: available ? null : "Synthetic USDA timeout",
    },
    totalKnown: 6 + (usdaCount ?? 0),
  };
}

const mockPurchaseListRow = mock(entityFieldEnvelopeSchemas.purchase.list, {
  seed: 5,
  overrides: {
    id: purchaseId,
    displayName: "Synthetic kettle order",
    orderId: "ORD-1001",
  },
});

const mockLinkedProduct = mock(entityFieldEnvelopeSchemas.product.output, {
  seed: 3,
  overrides: {
    id: productId,
    name: "Synthetic ceramic mug",
  },
});

const mockLinkedUsdaRow = usdaFoodListRow.parse({
  fdc_id: 900501,
  description: "Synthetic rolled oats",
  brandedFoodInfo: null,
  legacyFoodInfo: null,
  foodInfo: {
    data_type: "foundation_food",
    description: "Synthetic rolled oats",
  },
  nutritionInfo: { nutrientsPer100: { "208": 389 } },
  portionInfoRaw: [],
  inferredUnitMappings: [],
  linkedProducts: [mockLinkedProduct],
});

const mockUnlinkedUsdaRow = usdaFoodListRow.parse({
  fdc_id: 900502,
  description: "Synthetic catalog buckwheat",
  brandedFoodInfo: null,
  legacyFoodInfo: null,
  foodInfo: {
    data_type: "sr_legacy_food",
    description: "Synthetic catalog buckwheat",
  },
  nutritionInfo: { nutrientsPer100: { "208": 343 } },
  portionInfoRaw: [],
  inferredUnitMappings: [],
  linkedProducts: [],
});

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
});

function mountAllRecords(options?: {
  initial?: WorkAllRecordsSearch;
  usdaAvailable?: boolean;
  emptyEntityList?: boolean;
  usdaDetailFail?: boolean;
  privateBrowseItems?: WorkRecordBrowseOut["items"];
  onOpenInQueue?: (target: { entity: string; id: string }) => void;
}) {
  harness = createBrowserTestHarness();
  const calls: Array<{ operation: string; input: OperationWireValue }> = [];
  const onOpenInQueue = options?.onOpenInQueue ?? vi.fn();
  const onTotalCountChange = vi.fn();

  const browseOut: WorkRecordBrowseOut = {
    observedAt: now,
    items: [
      {
        entity: "purchase",
        id: purchaseId,
        name: "Synthetic kettle order",
        qualifier: "ORD-1001",
        keyFact: "$42.50",
        displayImage: { url: "https://images.example/synthetic-vendor.png" },
        dataQuality: purchaseQuality,
      },
      {
        entity: "product",
        id: productId,
        name: "Synthetic ceramic mug",
        qualifier: null,
        keyFact: null,
        displayImage: null,
        dataQuality: healthyProductQuality,
      },
      {
        entity: "run",
        id: runId,
        name: "Synthetic import run",
        qualifier: null,
        keyFact: "Dec 30",
        displayImage: null,
        iconEntity: "purchase",
        dataQuality: blankRunQuality,
      },
      {
        entity: "usda-food",
        id: "900501",
        name: "Synthetic rolled oats",
        qualifier: "Foundation",
        keyFact: "Foundation · FDC 900501 · 1 linked product",
        dataQuality: null,
        usdaMeta: {
          fdcId: 900501,
          dataType: "foundation_food",
          linkedProductCount: 1,
          linkedProducts: [{ id: productId, name: "Synthetic ceramic mug" }],
        },
      },
    ],
    totalCount: 7,
    pageIndex: 0,
    pageSize: 50,
    hasNextPage: true,
    partialWarnings:
      options?.usdaAvailable === false
        ? [
            "Linked USDA foods could not be loaded right now; local records are shown below.",
          ]
        : [],
  };

  restore = overrideOperationDispatch(async (operation, input) => {
    calls.push({ operation, input });
    switch (operation) {
      case "workRecords.counts":
        return {
          ok: true,
          data: makeCounts({ usdaAvailable: options?.usdaAvailable }),
        };
      case "workRecords.browse": {
        const req = (input ?? {}) as {
          pageIndex?: number;
          type?: string;
          query?: string;
        };
        const pageIndex = req.pageIndex ?? 0;
        if (options?.privateBrowseItems && req.type && req.query) {
          return {
            ok: true,
            data: {
              ...browseOut,
              items: options.privateBrowseItems,
              pageIndex,
              hasNextPage: false,
            },
          };
        }
        return {
          ok: true,
          data: {
            ...browseOut,
            pageIndex,
            hasNextPage: pageIndex === 0,
          },
        };
      }
      case "usda-food.detail": {
        if (options?.usdaDetailFail) {
          return {
            ok: false,
            error: {
              code: "INTERNAL",
              message: "Synthetic USDA detail failure",
            },
          };
        }
        return { ok: true, data: mockLinkedUsdaRow };
      }
      case "entity.list": {
        const req = input as {
          entity: string;
          fields?: string[];
          filters?: Record<string, unknown>;
        };
        if (options?.emptyEntityList) {
          return {
            ok: true,
            data: {
              items: [],
              meta: {
                totalCount: 0,
                pageIndex: 0,
                pageSize: 50,
                hasNextPage: false,
              },
              selectedFields: req.fields ?? ["id"],
            },
          };
        }
        return {
          ok: true,
          data: {
            items: [
              {
                id: mockPurchaseListRow.id,
                displayName: mockPurchaseListRow.displayName,
                orderId: mockPurchaseListRow.orderId,
                fields: {
                  expenseTotal: mockPurchaseListRow.fields.expenseTotal,
                  dataQuality: mockPurchaseListRow.fields.dataQuality,
                },
              },
            ],
            meta: {
              totalCount: 2,
              pageIndex: 0,
              pageSize: 50,
              hasNextPage: false,
            },
            selectedFields: req.fields ?? ["id"],
          },
        };
      }
      case "usda-food.list": {
        const req = input as {
          filters?: { linkedProductsOnly?: boolean; nameFilter?: string };
        };
        const linkedOnly = req.filters?.linkedProductsOnly === true;
        const rows = linkedOnly
          ? [mockLinkedUsdaRow]
          : [mockLinkedUsdaRow, mockUnlinkedUsdaRow];
        return {
          ok: true,
          data: {
            items: rows,
            meta: {
              totalCount: rows.length,
              pageIndex: 0,
              pageSize: 50,
              hasNextPage: false,
            },
          },
        };
      }
      case "workQueue.ledger":
        return {
          ok: true,
          data: {
            observedAt: now,
            items: [
              workLedgerRow.parse({
                key: `${purchaseId}:purchase_primary_evidence`,
                entity: "purchase",
                id: purchaseId,
                name: "Synthetic kettle order",
                family: "research",
                executor: "automatic",
                reason: "Attach primary receipt evidence.",
                reasonKeys: ["purchase_primary_evidence"],
                owners: [],
                shared: true,
                gaps: [
                  {
                    check: "purchase_primary_evidence",
                    message: "Attach a receipt or order email.",
                  },
                ],
                dataQuality: purchaseQuality,
                amount: 42.5,
                date: "2026-12-15",
                link: { kind: "record" },
                actions: [],
                displayImages: [],
                check: "purchase_primary_evidence",
                priority: null,
                rankReason: "Recent purchase",
                resource: "Mail",
                scoreAfter: 100,
              }),
            ],
            nextCursor: null,
            partial: [],
          },
        };
      default:
        throw new Error(`Unexpected test operation: ${operation}`);
    }
  });

  function Harness() {
    const [search, setSearch] = useState<WorkAllRecordsSearch>(
      options?.initial ?? {},
    );
    return (
      <WorkAllRecords
        search={search}
        onSearch={(patch) => setSearch((prev) => ({ ...prev, ...patch }))}
        onOpenInQueue={onOpenInQueue}
        onTotalCountChange={onTotalCountChange}
      />
    );
  }

  render(<Harness />, { wrapper: harness.wrapper });
  return { calls, onOpenInQueue, onTotalCountChange };
}

describe("work-all-records model", () => {
  it("covers all 39 canonical entities with zero duplicates", () => {
    expect(WORK_RECORD_ORDER.length).toBe(ENTITY_KEYS.length);
    expect(new Set(WORK_RECORD_ORDER)).toEqual(new Set(ENTITY_KEYS));
  });

  it("maps native text search filters and falls back for entities without one", () => {
    expect(directListSearchFilter("product", "kettle")).toEqual({
      searchQuery: "kettle",
    });
    expect(directListSearchFilter("email", "receipt")).toEqual({
      search: "receipt",
    });
    expect(directListSearchFilter("purchase", purchaseId)).toEqual({
      ids: [purchaseId],
    });
    expect(directListSearchFilter("place", "bakery")).toBeNull();
  });

  it("parses peekRecord tokens and summarizes checks and scores", () => {
    expect(parsePeekRecord(`purchase:${purchaseId}`)).toEqual({
      entity: "purchase",
      id: purchaseId,
    });
    expect(parsePeekRecord("usda-food:900501")).toEqual({
      entity: "usda-food",
      id: "900501",
    });
    expect(parsePeekRecord("invalid:123")).toBeNull();

    expect(
      recordChecksSummary({
        entity: "product",
        id: productId,
        name: "Synthetic ceramic mug",
        qualifier: null,
        keyFact: null,
        dataQuality: healthyProductQuality,
      }),
    ).toEqual({ tone: "ok", label: "All checked" });

    expect(
      recordScoreSummary({
        entity: "run",
        id: runId,
        name: "Synthetic import run",
        qualifier: null,
        keyFact: null,
        dataQuality: blankRunQuality,
      }),
    ).toEqual({ score: null, words: "Score left blank" });

    expect(typeChecklistRows("purchase").length).toBeGreaterThan(0);
    expect(
      typeChecklistRows("usda-food")
        .map((row) => row.check)
        .sort(),
    ).toEqual([
      "usda_food_nutrient_basis",
      "usda_food_release",
      "usda_food_revision",
    ]);
  });

  it("projects displayCover and identity mark fields for entities that carry them", () => {
    expect(listProjectionFields("purchase")).toContain("displayCover");
    expect(listProjectionFields("email")).not.toContain("displayCover");
    expect(listProjectionFields("project")).toContain("emoji");
    expect(listProjectionFields("productCategory")).toEqual(
      expect.arrayContaining(["emoji", "effectiveFeature", "displayCover"]),
    );
    expect(listProjectionFields("run")).toEqual(
      expect.arrayContaining(["iconEntity", "displayCover"]),
    );
  });
});

describe("WorkAllRecords UI", () => {
  it("renders per-type counts, layered record marks without Key fact column, permitted scores, and linked USDA foods", async () => {
    const { onTotalCountChange } = mountAllRecords();

    await screen.findByText("Synthetic kettle order");
    expect(screen.getByText("Synthetic ceramic mug")).toBeTruthy();
    expect(screen.getByText("Synthetic import run")).toBeTruthy();
    expect(screen.getByText("Synthetic rolled oats")).toBeTruthy();

    // Key fact column is omitted from the table; Score, Checks, and Work remain.
    expect(screen.queryByRole("columnheader", { name: "Key fact" })).toBeNull();
    expect(screen.getByRole("columnheader", { name: "Record" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Score" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Checks" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Work" })).toBeTruthy();

    // Records with a cover or foreign entity icon layer an entity-type badge;
    // records without custom imagery render the bare entity icon without a duplicate badge.
    const purchaseButton = screen.getByRole("button", {
      name: /Synthetic kettle order/,
    });
    expect(
      purchaseButton.querySelector('[data-entity-badge="purchase"]'),
    ).not.toBeNull();
    const productButton = screen.getByRole("button", {
      name: /Synthetic ceramic mug/,
    });
    expect(productButton.querySelector("[data-entity-badge]")).toBeNull();
    const runButton = screen.getByRole("button", {
      name: /Synthetic import run/,
    });
    expect(runButton.querySelector('[data-entity-badge="run"]')).not.toBeNull();

    // Permitted scores show directly for Purchase (84) and healthy Product (100).
    expect(screen.getByText("84")).toBeTruthy();
    expect(screen.getByText("100")).toBeTruthy();
    expect(screen.getByText("All checked")).toBeTruthy();
    expect(screen.getByText("Linked · 1 product")).toBeTruthy();

    // Sidebar lists all types with verified total count.
    const nav = screen.getByRole("navigation", { name: "Record types" });
    expect(within(nav).getByText("All types")).toBeTruthy();
    expect(within(nav).getByText("USDA foods (linked)")).toBeTruthy();
    await waitFor(() => {
      expect(onTotalCountChange).toHaveBeenCalledWith(7);
    });
  });

  it("reuses owning generic entity.list with narrow fields when filtering to a single type", async () => {
    const { calls } = mountAllRecords();
    await screen.findByText("Synthetic kettle order");

    const nav = screen.getByRole("navigation", { name: "Record types" });
    fireEvent.click(within(nav).getByRole("button", { name: /Purchases/ }));

    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.operation === "entity.list" &&
            (call.input as { entity?: string }).entity === "purchase",
        ),
      ).toBe(true);
    });

    const entityListCall = calls.find(
      (call) => call.operation === "entity.list",
    );
    expect(
      (entityListCall?.input as { fields?: string[] } | undefined)?.fields,
    ).toContain("dataQuality");

    // Expandable per-type checklist disclosure renders declared checks.
    const checklistBtn = await screen.findByRole("button", {
      name: /Purchases checklist/,
    });
    fireEvent.click(checklistBtn);
    expect(screen.getByText("Counts as")).toBeTruthy();
  });

  it("separates linked USDA foods from the full USDA catalog", async () => {
    const { calls } = mountAllRecords();
    await screen.findByText("Synthetic kettle order");

    // Linked USDA foods view calls usda-food.list with linkedProductsOnly: true.
    const nav = screen.getByRole("navigation", { name: "Record types" });
    fireEvent.click(
      within(nav).getByRole("button", { name: /USDA foods \(linked\)/ }),
    );
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.operation === "usda-food.list" &&
            (call.input as { filters?: { linkedProductsOnly?: boolean } })
              .filters?.linkedProductsOnly === true,
        ),
      ).toBe(true);
    });
    expect(screen.queryByText("Synthetic catalog buckwheat")).toBeNull();

    // Full USDA catalog button opens separate catalog view (linkedProductsOnly: false).
    fireEvent.click(screen.getByRole("button", { name: "USDA catalog" }));
    await screen.findByText("Synthetic catalog buckwheat");
    expect(screen.getByText("Not linked")).toBeTruthy();
    expect(screen.getByText("Linked")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Back to All records" }),
    );
    await screen.findByText("Synthetic rolled oats");
    expect(screen.queryByText("Synthetic catalog buckwheat")).toBeNull();
  });

  it("opens Record Peek with live single-record Work, checklist, and queue jump", async () => {
    const onOpenInQueue = vi.fn();
    mountAllRecords({ onOpenInQueue });

    const rowButton = await screen.findByRole("button", {
      name: /Synthetic kettle order/,
    });
    fireEvent.click(rowButton);

    const aside = await screen.findByRole("complementary", {
      name: "Record details",
    });
    expect(within(aside).getByText("ORD-1001 · $42.50")).toBeTruthy();
    expect(within(aside).getByText("84 of 100")).toBeTruthy();
    const taskButton = await within(aside).findByRole("button", {
      name: /Attach primary receipt evidence/,
    });
    fireEvent.click(taskButton);
    expect(onOpenInQueue).toHaveBeenCalledWith({
      entity: "purchase",
      id: purchaseId,
      item: `record:${purchaseId}:purchase_primary_evidence:purchase_primary_evidence`,
    });

    // Escape closes the peek inspector.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(
        screen.queryByRole("complementary", { name: "Record details" }),
      ).toBeNull();
    });
  });

  it("distinguishes an unavailable USDA source from zero linked foods", async () => {
    mountAllRecords({ usdaAvailable: false });
    await screen.findByText("Synthetic kettle order");
    const warning = screen.getByText(
      /Linked USDA foods could not be loaded right now/,
    );
    expect(warning).toBeTruthy();
    const banner = warning.closest("output");
    expect(banner?.className).toContain("border-warning/30");
    expect(banner?.className).not.toContain("border-warning-border");
    const nav = screen.getByRole("navigation", { name: "Record types" });
    expect(within(nav).getByText("Unavailable")).toBeTruthy();
  });

  it("toggles the Type shelf from the omnibar scope token and clears the type filter", async () => {
    mountAllRecords();
    await screen.findByText("Synthetic kettle order");

    const nav = screen.getByRole("navigation", { name: "Record types" });
    fireEvent.click(within(nav).getByRole("button", { name: /Purchases/ }));

    // Picking a type auto-collapses the unpinned shelf and updates the omnibar scope token.
    await waitFor(() => {
      expect(
        screen.queryByRole("navigation", { name: "Record types" }),
      ).toBeNull();
    });
    const scopeToken = screen.getByRole("button", { name: "Type: Purchases" });
    expect(scopeToken.getAttribute("aria-expanded")).toBe("false");

    // Clicking the omnibar scope token reopens the 4-column record types shelf.
    fireEvent.click(scopeToken);
    expect(
      screen.getByRole("navigation", { name: "Record types" }),
    ).toBeTruthy();
    expect(scopeToken.getAttribute("aria-expanded")).toBe("true");

    // Clearing via the scope token's clear button returns to All types.
    fireEvent.click(screen.getByRole("button", { name: "Clear Type filter" }));
    await screen.findByRole("button", { name: "Type: All types" });
  });

  it("offers Show all types recovery in type-filtered empty states", async () => {
    mountAllRecords({
      initial: { recordType: "purchase" },
      emptyEntityList: true,
    });

    expect(await screen.findByText("No purchases yet.")).toBeTruthy();
    const showAllBtn = screen.getByRole("button", { name: "Show all types" });
    fireEvent.click(showAllBtn);
    expect(await screen.findByText("Synthetic kettle order")).toBeTruthy();
  });

  it("offers both Show all types and Clear filters when type and query are both empty", async () => {
    mountAllRecords({
      initial: { recordType: "purchase", recordQuery: "nonexistent" },
      emptyEntityList: true,
    });

    expect(
      await screen.findByText("No record matches “nonexistent”."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show all types" })).toBeTruthy();
    const clearFiltersBtn = screen.getByRole("button", {
      name: "Clear filters",
    });
    fireEvent.click(clearFiltersBtn);
    expect(await screen.findByText("Synthetic kettle order")).toBeTruthy();
  });

  it("paginates without hydrating all pages eagerly", async () => {
    const { calls } = mountAllRecords();
    await screen.findByText("Synthetic kettle order");

    const nextBtn = screen.getByRole("button", { name: "Next" });
    fireEvent.click(nextBtn);
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.operation === "workRecords.browse" &&
            (call.input as { pageIndex?: number }).pageIndex === 1,
        ),
      ).toBe(true);
    });
  });

  it("ignores non-exact browse matches when peeking a private record without a rowItem", async () => {
    const missingRunId = testShortcode("run", "all-records-missing-run");
    const otherRunId = testShortcode("run", "all-records-other-run");
    mountAllRecords({
      initial: { peekRecord: `run:${missingRunId}` },
      privateBrowseItems: [
        {
          entity: "run",
          id: otherRunId,
          name: "Synthetic unrelated run",
          qualifier: null,
          keyFact: "Dec 29",
          displayImage: null,
          dataQuality: blankRunQuality,
        },
      ],
    });

    const panel = await screen.findByRole("complementary", {
      name: "Record details",
    });
    await waitFor(() => {
      expect(within(panel).queryByText("Synthetic unrelated run")).toBeNull();
    });
    expect(within(panel).getByRole("heading", { name: "Run" })).toBeTruthy();
  });

  it("skips usda-food.detail when rowItem is present and surfaces errors when absent", async () => {
    const { calls } = mountAllRecords();
    const usdaButton = await screen.findByRole("button", {
      name: /Synthetic rolled oats/,
    });
    fireEvent.click(usdaButton);

    const panel = await screen.findByRole("complementary", {
      name: "Record details",
    });
    await within(panel).findByRole("heading", {
      name: "Synthetic rolled oats",
    });
    expect(calls.some((call) => call.operation === "usda-food.detail")).toBe(
      false,
    );

    restore?.();
    harness?.dispose();

    mountAllRecords({
      initial: { peekRecord: "usda-food:900999" },
      usdaDetailFail: true,
    });
    const errPanel = await screen.findByRole("complementary", {
      name: "Record details",
    });
    await waitFor(() => {
      expect(
        within(errPanel).queryByText(/Not linked to a Cubby product/i),
      ).toBeNull();
    });
    expect(
      await within(errPanel).findByText(/Synthetic USDA detail failure/i),
    ).toBeTruthy();
  });
});

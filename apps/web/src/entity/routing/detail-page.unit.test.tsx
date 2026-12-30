import { getMealPreparationsOut, mealNutritionOut } from "@cubby/schemas/meal";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  createEditorBrowserTestHarness,
  createEditorTestQueryClient,
} from "#web/tests/editor-metadata.fixtures.ts";
import { usePageLoads } from "~/entity/entity-detail/page/page-loads";
import { connectedViews } from "~/entity/entity-detail/plan/plan-detail-page";
import { entityMetadata } from "~/entity/metadata";
import { getEntityDetailOutputSchema } from "~/entity/model/read-schemas/detail-contracts";
import { ensureEntityWebPlugin } from "~/entity/plugin-registry";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { mock } from "~/lib/test/mock-schema";

import {
  connectionsPreviewQueryOptions,
  countedDetailRelations,
  detailPageSidecarPlan,
  ensureDetailRecord,
  findCachedListRow,
  relationCountsQueryOptions,
  reportBatchSidecarQueryOptions,
} from "./detail-loader";
import { detailPage } from "./detail-page";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

function stubSidecarDispatch(
  dispatched: Array<{ operation: string; input: unknown }>,
) {
  return overrideOperationDispatch(async (operation, input) => {
    dispatched.push({ operation, input });
    if (operation === "entity.graph") {
      return {
        ok: true,
        data: {
          roots: [],
          nodes: [],
          edges: [],
          branches: [],
          truncated: false,
        },
      };
    }
    if (operation === "entity.connectedRecordsPreview") {
      return { ok: true, data: { views: [] } };
    }
    if (operation === "entity.connectedRecords") {
      return { ok: true, data: { items: [], totalCount: 0 } };
    }
    if (operation === "entity.monthlyExpenseSpend") {
      return { ok: true, data: [] };
    }
    if (operation === "entityReport.getMany") {
      const { slots } = input as { slots: string[] };
      return {
        ok: true,
        data: {
          reports: slots.map((slot) => ({
            slot,
            report: { blocks: [{ kind: "note", text: `Report ${slot}` }] },
          })),
        },
      };
    }
    throw new Error(`Unexpected operation ${operation}`);
  });
}

describe("detailPage", () => {
  it("finishes route loading when the inspector releases its in-flight detail read", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const gate = Promise.withResolvers<{ id: string }>();
    const started = Promise.withResolvers<void>();
    const options = {
      queryKey: ["synthetic-detail"],
      queryFn: ({ signal }: { signal: AbortSignal }) => {
        signal.throwIfAborted();
        started.resolve();
        return gate.promise;
      },
    };
    const inspector = new QueryObserver(client, options);
    const closeInspector = inspector.subscribe(() => undefined);
    await started.promise;
    const navigation = ensureDetailRecord(client, options);
    const completed = navigation.catch((error: unknown) => error);
    closeInspector();
    gate.resolve({ id: "PRD-AAAA" });
    try {
      expect(await completed).toBeUndefined();
    } finally {
      client.clear();
    }
  });
  it("sends another entity's shortcode to its own page before querying", async () => {
    const client = new QueryClient();
    const queryFn = async () => {
      throw new Error("the purchase query must not see a Shop Order code");
    };
    const options = { queryKey: ["synthetic-purchase"], queryFn };
    const outcome = await ensureDetailRecord(client, options, {
      entity: "purchase",
      shortcode: "SHO-XKPEC",
      href: "/purchases/SHO-XKPEC?tab=lines#top",
    }).catch((error: unknown) => error);
    expect(outcome).toMatchObject({
      options: { href: "/SHO-XKPEC?tab=lines#top", replace: true },
    });
    expect(
      await ensureDetailRecord(client, options, {
        entity: "purchase",
        shortcode: "PUR-TOOLONG7",
        href: "/purchases/PUR-TOOLONG7",
      }).catch((error: unknown) => error),
    ).toMatchObject({ isNotFound: true });
  });
  it("transitions a refetched missing record into route not-found", async () => {
    const Detail = detailPage({
      query: () => ({
        queryKey: ["record"] as const,
        queryFn: async () => null,
      }),
      render: () => <div>record</div>,
      title: () => "Record",
    });
    const browserHarness = createBrowserTestHarness({
      initialPath: "/products/PRD-TEST",
      route: {
        path: "/products/$shortcode",
        component: Detail,
        notFoundComponent: () => <div>Record not found</div>,
      },
    });
    harness = browserHarness;
    browserHarness.queryClient.setQueryData(["record"], null);
    await act(async () => {
      await browserHarness.loadRouter();
    });

    render(<div />, { wrapper: browserHarness.wrapper });

    expect(screen.getByText("Record not found")).toBeVisible();
  });

  it("prefetches meal preparations and nutrition in parallel with ensureDetailRecord", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const gate = Promise.withResolvers<{ id: string }>();
    const dispatched: string[] = [];
    const restore = overrideOperationDispatch(async (operation) => {
      dispatched.push(operation);
      if (operation === "meal.getPreparations") {
        return {
          ok: true,
          data: mock(getMealPreparationsOut, {
            overrides: { mealId: "MEL-Q7WR2", preparations: [] },
          }),
        };
      }
      if (operation === "meal.getNutrition") {
        return {
          ok: true,
          data: mock(mealNutritionOut, {
            overrides: { people: [] },
          }),
        };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });
    try {
      const load = ensureDetailRecord(
        client,
        {
          queryKey: ["synthetic-meal-detail", "MEL-Q7WR2"],
          queryFn: () => gate.promise,
        },
        {
          entity: "meal",
          shortcode: "MEL-Q7WR2",
          href: "/meals/MEL-Q7WR2",
        },
      );
      // Both sidecars start before the detail record resolves.
      await Promise.resolve();
      expect(dispatched).toContain("meal.getPreparations");
      expect(dispatched).toContain("meal.getNutrition");
      expect(
        client.getQueryState(
          meal.getPreparations.queryOptions({ mealId: "MEL-Q7WR2" }).queryKey,
        ),
      ).toBeDefined();
      expect(
        client.getQueryState(
          meal.getNutrition.queryOptions({ mealId: "MEL-Q7WR2" }).queryKey,
        ),
      ).toBeDefined();
      gate.resolve({ id: "MEL-Q7WR2" });
      await load;
      await Promise.all([
        client.ensureQueryData(
          meal.getPreparations.queryOptions({ mealId: "MEL-Q7WR2" }),
        ),
        client.ensureQueryData(
          meal.getNutrition.queryOptions({ mealId: "MEL-Q7WR2" }),
        ),
      ]);
    } finally {
      restore();
      client.clear();
    }
  });

  it("prefetches row-independent Wave 2 sidecars in parallel with entity.detail while keeping loadOnOpen and recipe reports deferred", async () => {
    const client = createEditorTestQueryClient([
      "purchase",
      "run",
      "recipe",
      "product",
    ]);
    const gate = Promise.withResolvers<{ id: string }>();
    const dispatched: Array<{ operation: string; input: unknown }> = [];
    const restore = stubSidecarDispatch(dispatched);
    try {
      const expectedRelations = countedDetailRelations(client, "purchase");
      const purchasePage = entityMetadata(client, "purchase").summary.page;
      const purchasePlan = detailPageSidecarPlan(purchasePage, "page");
      expect(expectedRelations.length).toBeGreaterThan(0);
      expect(purchasePlan.reportBatches.some((batch) => !batch.onOpening)).toBe(
        true,
      );

      const load = ensureDetailRecord(
        client,
        {
          queryKey: ["synthetic-purchase-detail", "PUR-XAXCJ"],
          queryFn: () => gate.promise,
        },
        {
          entity: "purchase",
          shortcode: "PUR-XAXCJ",
          href: "/purchases/PUR-XAXCJ",
        },
      );
      // All row-independent Wave 2 sidecars start BEFORE entity.detail resolves.
      await Promise.resolve();
      const operations = dispatched.map((entry) => entry.operation);
      expect(operations).toContain("entity.graph");
      expect(operations).toContain("entityReport.getMany");
      expect(
        client.getQueryState(
          relationCountsQueryOptions("purchase", "PUR-XAXCJ", expectedRelations)
            .queryKey,
        ),
      ).toBeDefined();
      for (const batch of purchasePlan.reportBatches) {
        const key = reportBatchSidecarQueryOptions(
          "PUR-XAXCJ",
          batch.slots,
          undefined,
        ).queryKey;
        expect(client.getQueryState(key) !== undefined).toBe(!batch.onOpening);
      }
      const expectsPreview = purchasePlan.viaPreview.size > 0;
      expect(operations.includes("entity.connectedRecordsPreview")).toBe(
        expectsPreview,
      );
      expect(
        client.getQueryState(
          connectionsPreviewQueryOptions(
            "purchase",
            "PUR-XAXCJ",
            purchasePage.remainder.page.relations,
            connectedViews(purchasePage, "page"),
          ).queryKey,
        ) !== undefined,
      ).toBe(expectsPreview);

      gate.resolve({ id: "PUR-XAXCJ" });
      await load;

      // Run: eager report slots prefetch, but loadOnOpen slots stay deferred.
      dispatched.length = 0;
      const runId = testShortcode("run", "wave-1c");
      await ensureDetailRecord(
        client,
        {
          queryKey: ["synthetic-run-detail", runId],
          queryFn: async () => ({ id: runId }),
        },
        {
          entity: "run",
          shortcode: runId,
          href: `/runs/${runId}`,
        },
      );
      const runSlotsPrefetched = dispatched.flatMap((entry) =>
        entry.operation === "entityReport.getMany"
          ? (entry.input as { slots: string[] }).slots
          : [],
      );
      expect(runSlotsPrefetched).toContain("run.results");
      expect(runSlotsPrefetched).toContain("run.open-work");
      expect(runSlotsPrefetched).not.toContain("run.import-timeline");
      expect(runSlotsPrefetched).not.toContain("run.diagnostics");
      expect(runSlotsPrefetched).not.toContain("run.import-debug-log");

      // Recipe: row-dependent report setting (`useRecipeReportSetting`) skips report prefetch.
      dispatched.length = 0;
      const recipeId = testShortcode("recipe", "wave-1c");
      await ensureDetailRecord(
        client,
        {
          queryKey: ["synthetic-recipe-detail", recipeId],
          queryFn: async () => ({ id: recipeId }),
        },
        {
          entity: "recipe",
          shortcode: recipeId,
          href: `/recipes/${recipeId}`,
        },
      );
      expect(
        dispatched.filter(
          (entry) => entry.operation === "entityReport.getMany",
        ),
      ).toHaveLength(0);
    } finally {
      restore();
      client.clear();
    }
  });

  it("shares prefetched Wave 2 sidecar cache entries with usePageLoads without duplicate requests", async () => {
    const editorHarness = createEditorBrowserTestHarness();
    harness = editorHarness;
    const dispatched: Array<{ operation: string; input: unknown }> = [];
    const restore = stubSidecarDispatch(dispatched);
    try {
      const id = testShortcode("purchase", "cache-hit");
      const record = mock(getEntityDetailOutputSchema("purchase"), {
        seed: 7,
        overrides: { id },
      });
      await ensureDetailRecord(
        editorHarness.queryClient,
        {
          queryKey: ["synthetic-purchase-detail", id],
          queryFn: async () => record,
        },
        {
          entity: "purchase",
          shortcode: id,
          href: `/purchases/${id}`,
        },
      );
      await waitFor(() =>
        expect(editorHarness.queryClient.isFetching()).toBe(0),
      );
      const prefetchedCount = dispatched.length;
      expect(prefetchedCount).toBeGreaterThan(0);

      const page = entityMetadata(editorHarness.queryClient, "purchase").summary
        .page;
      await ensureEntityWebPlugin("purchase");
      function MountedPageLoads() {
        const { loadOf } = usePageLoads({
          entity: "purchase",
          record,
          page,
          surface: "page",
          quality: null,
          operations: {},
          isOpen: () => false,
        });
        return (
          <output>
            {loadOf("report:purchase.financial-settlement")?.state}
          </output>
        );
      }

      render(<MountedPageLoads />, { wrapper: editorHarness.wrapper });
      await screen.findByText("ready");
      await waitFor(() =>
        expect(editorHarness.queryClient.isFetching()).toBe(0),
      );
      // Mounting usePageLoads reused the exact cache entries prefetched in Wave 1.
      expect(dispatched).toHaveLength(prefetchedCount);
    } finally {
      restore();
    }
  });

  it("returns without blocking on client navigation when a list row is cached and renders a mutation-free provisional hero until detail resolves", async () => {
    const productId = testShortcode("product", "provisional-hero");
    const detailGate = Promise.withResolvers<Record<string, unknown> | null>();
    const Detail = detailPage({
      entity: "product",
      query: (shortcode) => ({
        queryKey: ["synthetic-product-detail", shortcode] as const,
        queryFn: () => detailGate.promise as never,
      }),
      render: (record) => (
        <div data-testid="authoritative-detail">
          <h1>{String((record as { name?: string }).name ?? "")}</h1>
          <button type="button">Edit Product</button>
        </div>
      ),
      title: (record) => String((record as { name?: string }).name ?? ""),
    });
    const browserHarness = createEditorBrowserTestHarness({
      initialPath: `/products/${productId}`,
      route: {
        path: "/products/$shortcode",
        component: Detail,
        notFoundComponent: () => <div>Product not found</div>,
      },
    });
    harness = browserHarness;
    const dispatched: Array<{ operation: string; input: unknown }> = [];
    const restore = stubSidecarDispatch(dispatched);
    try {
      // Seed list cache with a partial list row (no detail-only fields).
      browserHarness.queryClient.setQueryData(
        [
          "operation",
          "entity.list",
          "infinite",
          { entity: "product", input: {} },
        ],
        {
          pages: [
            {
              items: [{ id: productId, name: "Synthetic Olive Oil" }],
              meta: { pageIndex: 0, pageSize: 25, hasNextPage: false },
            },
          ],
          pageParams: [0],
        },
      );
      expect(
        findCachedListRow(browserHarness.queryClient, "product", productId),
      ).toMatchObject({ id: productId, name: "Synthetic Olive Oil" });

      // Client loader returns immediately while detailGate is still pending.
      await ensureDetailRecord(
        browserHarness.queryClient,
        {
          queryKey: ["synthetic-product-detail", productId],
          queryFn: () => detailGate.promise,
        },
        {
          entity: "product",
          shortcode: productId,
          href: `/products/${productId}`,
        },
      );
      // Detail cache was NOT polluted with the partial list row.
      expect(
        browserHarness.queryClient.getQueryData([
          "synthetic-product-detail",
          productId,
        ]),
      ).toBeUndefined();

      await act(async () => {
        await browserHarness.loadRouter();
      });
      render(<div />, { wrapper: browserHarness.wrapper });

      // Provisional hero renders immediately with title + spec plate and ZERO edit controls.
      expect(screen.getByTestId("detail-spec-plate")).toBeVisible();
      expect(
        screen.getByRole("heading", { name: "Synthetic Olive Oil" }),
      ).toBeVisible();
      expect(
        document.querySelector('[data-provisional-detail="true"]'),
      ).not.toBeNull();
      expect(screen.queryByRole("button", { name: /edit/i })).toBeNull();

      // Once authoritative entity.detail resolves, the authoritative view + edit control appear.
      await act(async () => {
        detailGate.resolve({
          id: productId,
          name: "Synthetic Olive Oil Authoritative",
        });
      });
      await screen.findByTestId("authoritative-detail");
      expect(
        screen.getByText("Synthetic Olive Oil Authoritative"),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Edit Product" }),
      ).toBeVisible();
      expect(
        document.querySelector('[data-provisional-detail="true"]'),
      ).toBeNull();
    } finally {
      restore();
    }
  });

  it("cancels unobserved detail and sidecar prefetches when navigation aborts before mount", async () => {
    const client = createEditorTestQueryClient(["purchase"]);
    const purchaseId = testShortcode("purchase", "abort-prefetch");
    let detailAborted = false;
    let sidecarAborted = false;
    const restore = overrideOperationDispatch(
      async (_operation, _input, options) => {
        return await new Promise((_resolve, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => {
              sidecarAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    );
    try {
      client.setQueryData(
        [
          "operation",
          "entity.list",
          "infinite",
          { entity: "purchase", input: {} },
        ],
        {
          pages: [
            {
              items: [{ id: purchaseId, name: "Synthetic Purchase" }],
              meta: { pageIndex: 0, pageSize: 25, hasNextPage: false },
            },
          ],
          pageParams: [0],
        },
      );
      const controller = new AbortController();
      await ensureDetailRecord(
        client,
        {
          queryKey: ["synthetic-purchase-detail", purchaseId],
          queryFn: ({ signal }) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener(
                "abort",
                () => {
                  detailAborted = true;
                  reject(new Error("aborted"));
                },
                { once: true },
              );
            }),
        },
        {
          entity: "purchase",
          shortcode: purchaseId,
          href: `/purchases/${purchaseId}`,
          signal: controller.signal,
        },
      );
      controller.abort();
      await waitFor(() => {
        expect(detailAborted).toBe(true);
        expect(sidecarAborted).toBe(true);
      });
    } finally {
      restore();
      client.clear();
    }
  });

  it("cancels still-pending unobserved sidecars when navigation aborts after entity.detail settles", async () => {
    const client = createEditorTestQueryClient(["purchase"]);
    const purchaseId = testShortcode("purchase", "abort-after-detail");
    let startedSidecars = 0;
    let abortedSidecars = 0;
    const restore = overrideOperationDispatch(
      async (_operation, _input, options) => {
        startedSidecars += 1;
        return await new Promise((_resolve, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => {
              abortedSidecars += 1;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    );
    try {
      const controller = new AbortController();
      await ensureDetailRecord(
        client,
        {
          queryKey: ["synthetic-purchase-detail", purchaseId],
          queryFn: async () => ({ id: purchaseId }),
        },
        {
          entity: "purchase",
          shortcode: purchaseId,
          href: `/purchases/${purchaseId}`,
          signal: controller.signal,
        },
      );
      expect(startedSidecars).toBeGreaterThan(0);
      expect(abortedSidecars).toBe(0);

      controller.abort();
      await waitFor(() => {
        expect(abortedSidecars).toBe(startedSidecars);
      });
    } finally {
      restore();
      client.clear();
    }
  });

  it("cancels unobserved detail and sidecar prefetches when non-provisional navigation aborts", async () => {
    const client = createEditorTestQueryClient(["purchase"]);
    const purchaseId = testShortcode("purchase", "abort-non-provisional");
    expect(findCachedListRow(client, "purchase", purchaseId)).toBeUndefined();

    const detailStarted = Promise.withResolvers<void>();
    let detailAborted = false;
    let startedSidecars = 0;
    let abortedSidecars = 0;
    const restore = overrideOperationDispatch(
      async (_operation, _input, options) => {
        startedSidecars += 1;
        return await new Promise((_resolve, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => {
              abortedSidecars += 1;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    );
    try {
      const controller = new AbortController();
      const load = ensureDetailRecord(
        client,
        {
          queryKey: ["synthetic-purchase-detail", purchaseId],
          queryFn: ({ signal }) =>
            new Promise((_resolve, reject) => {
              detailStarted.resolve();
              signal.addEventListener(
                "abort",
                () => {
                  detailAborted = true;
                  reject(new Error("aborted"));
                },
                { once: true },
              );
            }),
        },
        {
          entity: "purchase",
          shortcode: purchaseId,
          href: `/purchases/${purchaseId}`,
          signal: controller.signal,
        },
      );
      await detailStarted.promise;
      await waitFor(() => expect(startedSidecars).toBeGreaterThan(0));
      expect(detailAborted).toBe(false);
      expect(abortedSidecars).toBe(0);

      controller.abort();
      await expect(load).resolves.toBeUndefined();
      await waitFor(() => {
        expect(detailAborted).toBe(true);
        expect(abortedSidecars).toBe(startedSidecars);
      });

      const failedId = testShortcode("purchase", "non-aborted-error");
      await expect(
        ensureDetailRecord(
          client,
          {
            queryKey: ["synthetic-purchase-detail", failedId],
            queryFn: async () => {
              throw new Error("Synthetic detail failure");
            },
          },
          {
            entity: "purchase",
            shortcode: failedId,
            href: `/purchases/${failedId}`,
            signal: new AbortController().signal,
          },
        ),
      ).rejects.toThrow("Synthetic detail failure");
    } finally {
      restore();
      client.clear();
    }
  });
});

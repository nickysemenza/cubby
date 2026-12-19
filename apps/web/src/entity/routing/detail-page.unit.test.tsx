import { getMealPreparationsOut, mealNutritionOut } from "@cubby/schemas/meal";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createEditorTestQueryClient } from "#web/tests/editor-metadata.fixtures.ts";
import { registerFeaturePluginLoader } from "~/domains/plugin-loader";
import {
  getPreloadedDetailSummary,
  preloadEntityWebPlugin,
} from "~/entity/plugin-loader-core";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { mock } from "~/lib/test/mock-schema";

import {
  countedDetailRelations,
  ensureDetailRecord,
  relationCountsQueryOptions,
} from "./detail-loader";
import { detailPage } from "./detail-page";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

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

    render(<div />, { wrapper: browserHarness.routerWrapper });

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

  it("prefetches entityGraph.graph relation counts alongside purchase detail when metadata is cached", async () => {
    const client = createEditorTestQueryClient(["purchase", "inventory"]);
    const gate = Promise.withResolvers<{ id: string }>();
    const dispatched: Array<{ operation: string; input: unknown }> = [];
    const restore = overrideOperationDispatch(async (operation, input) => {
      dispatched.push({ operation, input });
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
    });
    try {
      const expectedRelations = countedDetailRelations(client, "purchase");
      expect(expectedRelations.length).toBeGreaterThan(0);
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
      await Promise.resolve();
      expect(dispatched).toEqual([
        {
          operation: "entity.graph",
          input: {
            roots: [{ entityKind: "purchase", entityId: "PUR-XAXCJ" }],
            relationshipKeys: expectedRelations,
            limit: 0,
            offset: 0,
          },
        },
      ]);
      expect(
        client.getQueryState(
          relationCountsQueryOptions("purchase", "PUR-XAXCJ", expectedRelations)
            .queryKey,
        ),
      ).toBeDefined();
      gate.resolve({ id: "PUR-XAXCJ" });
      await load;
      // Wait for the background prefetch to finish settling before clearing the test client.
      await client.ensureQueryData(
        relationCountsQueryOptions("purchase", "PUR-XAXCJ", expectedRelations),
      );

      // Inventory has no counted relation sections, so no graph prefetch fires.
      dispatched.length = 0;
      await ensureDetailRecord(
        client,
        {
          queryKey: ["synthetic-inventory-detail", "INV-3QA9Z"],
          queryFn: async () => ({ id: "INV-3QA9Z" }),
        },
        {
          entity: "inventory",
          shortcode: "INV-3QA9Z",
          href: "/inventory/INV-3QA9Z",
        },
      );
      expect(dispatched).toEqual([]);
    } finally {
      restore();
      client.clear();
    }
  });

  it("preloads MealSummary synchronously when preloadEntityWebPlugin('meal') resolves", async () => {
    registerFeaturePluginLoader();
    await preloadEntityWebPlugin("meal");
    expect(typeof getPreloadedDetailSummary("meal")).toBe("function");
  });
});

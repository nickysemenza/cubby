import { QueryClient } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";
import { attachRouterServerSsrUtils } from "@tanstack/react-router/ssr/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import { registerFeaturePluginLoader } from "~/domains/plugin-loader";
import { productCategoryListReadProjection } from "~/domains/product-category/ui/list-read";
import { productListReadProjection } from "~/domains/product/ui/list-read";
import { spendingCategoryListReadProjection } from "~/domains/spending-category/ui/list-read";
import { compileEntityListInput, entityListFor } from "~/entity/entity-list";
import { declaredListReadProjection } from "~/entity/entity-list/list-read-demand";
import { entityMetadata, entityMetadataQueryOptions } from "~/entity/metadata";
import { publicEntityMetadataLoaders } from "~/entity/metadata-loader";
import { installEntityMetadataTransport } from "~/entity/metadata-transport";
import { getEntityWebPlugin } from "~/entity/plugin-registry";
import { entityListDefaultSort } from "~/entity/sortable-fields";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { infiniteOperationQueryKey } from "~/integrations/tanstack-query/operation-catalog";
import { loadEntityMetadata } from "~/server/entity-kernel/metadata/loader.server";

import {
  ensureEntityListSsr,
  entityListLoader,
  searchWithInitialFilter,
} from "./entity-list-ssr";

const metadataClient = await metadataQueryClient();

afterEach(() => vi.restoreAllMocks());

describe("searchWithInitialFilter", () => {
  it("opens the Run list on its declared default until the URL names a filter or clears it", () => {
    expect(searchWithInitialFilter(metadataClient, "run", {})).toMatchObject({
      trigger: "foreground,discovery,manual,backfill,scheduled",
      routine: "false",
    });
    expect(
      searchWithInitialFilter(metadataClient, "run", { filters: "none" }),
    ).toEqual({
      filters: "none",
    });
    expect(
      searchWithInitialFilter(metadataClient, "run", { trigger: "ephemeral" }),
    ).toEqual({
      trigger: "ephemeral",
    });
    expect(
      searchWithInitialFilter(metadataClient, "run", { status: "failed" }),
    ).toEqual({
      status: "failed",
    });
  });
});

it("opens shipments on Everyone and preserves an explicit member", () => {
  expect(searchWithInitialFilter(metadataClient, "shipment", {})).toEqual({});
  const filter = { purchaser: "LPY-2345" };
  expect(searchWithInitialFilter(metadataClient, "shipment", filter)).toEqual(
    filter,
  );
});

describe("lists that open on Mine", () => {
  // Failure: a household total linking to a list that hides part of it.
  it.each([
    ["purchase", "purchaser", "@me,__none__"],
    ["expense", "purchaser", "@me,__none__"],
    ["financialTransaction", "cardholder", "@me,__none__"],
    ["email", "ledgerPartyId", "@me"],
    ["shopOrder", "ledgerPartyId", "@me"],
  ] as const)(
    "opens %s on Mine until cleared or filtered",
    (entity, key, mine) => {
      const open = (search: Record<string, string>) =>
        searchWithInitialFilter(metadataClient, entity, search);
      expect(open({})[key]).toBe(mine);
      expect(open({ filters: "none" })).toEqual({ filters: "none" });
      expect(open({ [key]: "LPY-2345" })).toEqual({ [key]: "LPY-2345" });
      expect(open({ dataQuality: "none" })[key]).toBeUndefined();
    },
  );
});

describe("ensureEntityListSsr", () => {
  it("loads by default and skips only an explicitly inactive alternate view", async () => {
    const queryClient = await metadataQueryClient();
    const ensure = vi
      .spyOn(queryClient, "ensureInfiniteQueryData")
      .mockResolvedValue({ pages: [], pageParams: [] });

    await ensureEntityListSsr({
      queryClient,
      entity: "product",
      search: {},
      readProjection: productListReadProjection,
    });
    await ensureEntityListSsr({
      queryClient,
      entity: "location",
      search: {},
      active: false,
    });

    expect(ensure).toHaveBeenCalledOnce();
    const mountedPlan = entityListFor("product").selectedListQueryPlan(
      compileEntityListInput(
        queryClient,
        "product",
        {},
        {
          defaultSort: entityListDefaultSort(queryClient, "product"),
          fields: productListReadProjection(queryClient, "product", {
            createdAt: false,
            updatedAt: false,
          }),
          includeTotals: true,
          foldGroups: true,
        },
      ),
    );
    expect(ensure.mock.calls[0]?.[0].queryKey).toEqual(
      infiniteOperationQueryKey(mountedPlan.queryKey),
    );

    await ensureEntityListSsr({
      queryClient,
      entity: "run",
      search: { status: "failed" },
    });
    const filteredPlan = entityListFor("run").selectedListQueryPlan(
      compileEntityListInput(
        queryClient,
        "run",
        { status: "failed" },
        {
          fields: declaredListReadProjection(queryClient, "run", {
            createdAt: false,
            updatedAt: false,
          }),
          includeCount: true,
          includeTotals: true,
          // A list that declares `presentation.state` opens grouped by phase.
          groupBy: [{ key: "phase" }],
        },
      ),
    );
    expect(ensure.mock.calls[1]?.[0].queryKey).toEqual(
      infiniteOperationQueryKey(filteredPlan.queryKey),
    );
    for (const [entity, readProjection] of [
      ["productCategory", productCategoryListReadProjection],
      ["spendingCategory", spendingCategoryListReadProjection],
    ] as const) {
      await ensureEntityListSsr({
        queryClient,
        entity,
        search: {},
        nested: true,
        readProjection,
      });
      const mounted = entityListFor(entity).selectedListQueryPlan(
        compileEntityListInput(
          queryClient,
          entity,
          {},
          {
            defaultSort: entityListDefaultSort(queryClient, entity),
            fields: readProjection(queryClient, entity),
            includeTotals: true,
          },
        ),
      );
      expect(ensure.mock.lastCall?.[0].queryKey).toEqual(
        infiniteOperationQueryKey(mounted.queryKey),
      );
    }
  });

  it("shares the operation infinite key and suspends retained grouping in Timeline", async () => {
    const groupBy = [
      { key: "tags" },
      { key: "createdAt", bucket: "month" },
    ] as const;
    const input = compileEntityListInput(metadataClient, "product", {
      groupBy: [...groupBy],
    });
    expect(input.groupBy).toEqual(groupBy);
    const finite = entityListFor("product").queryOptions(input);
    const ssr = entityListFor("product").infiniteQueryOptions(input);

    expect(ssr.queryKey).toEqual(infiniteOperationQueryKey(finite.queryKey));
    const queryClient = await metadataQueryClient();
    const ensure = vi
      .spyOn(queryClient, "ensureInfiniteQueryData")
      .mockResolvedValue({ pages: [], pageParams: [] });
    await ensureEntityListSsr({
      queryClient,
      entity: "task",
      search: { view: "timeline", groupBy: [{ key: "status" }] },
    });
    const ungrouped = entityListFor("task").browserInfiniteQueryOptions(
      compileEntityListInput(
        metadataClient,
        "task",
        {},
        {
          defaultSort: entityListDefaultSort(metadataClient, "task"),
          fields: declaredListReadProjection(metadataClient, "task"),
          includeTotals: true,
        },
      ),
    );
    expect(ensure.mock.calls[0]?.[0].queryKey).toEqual(ungrouped.queryKey);
  });

  it("does not start a route preload that is already abandoned", async () => {
    const queryClient = await metadataQueryClient();
    const ensure = vi.spyOn(queryClient, "ensureInfiniteQueryData");
    const abortController = new AbortController();
    abortController.abort();

    await ensureEntityListSsr({
      queryClient,
      entity: "product",
      search: {},
      signal: abortController.signal,
    });

    expect(ensure).not.toHaveBeenCalled();
  });

  it("short-circuits aborted loaders before loading metadata or decoding filters", async () => {
    const coldClient = new QueryClient();
    const ensureMetadataSpy = vi.spyOn(coldClient, "ensureQueryData");
    const ensureListSpy = vi.spyOn(coldClient, "ensureInfiniteQueryData");
    const abortController = new AbortController();
    abortController.abort();

    const load = entityListLoader("product");
    await load({
      context: { queryClient: coldClient },
      deps: {},
      abortController,
      preload: true,
    });
    await ensureEntityListSsr({
      queryClient: coldClient,
      entity: "product",
      search: {},
      signal: abortController.signal,
    });

    expect(ensureMetadataSpy).not.toHaveBeenCalled();
    expect(ensureListSpy).not.toHaveBeenCalled();
  });

  it("skips redundant ensureQueryData calls when primary metadata is already admitted", async () => {
    const queryClient = await metadataQueryClient();
    const ensureMetadataSpy = vi.spyOn(queryClient, "ensureQueryData");
    const ensureListSpy = vi
      .spyOn(queryClient, "ensureInfiniteQueryData")
      .mockResolvedValue({ pages: [], pageParams: [] });

    const load = entityListLoader("product", productListReadProjection);
    await load({
      context: { queryClient },
      deps: {},
      abortController: new AbortController(),
    });

    expect(ensureMetadataSpy).not.toHaveBeenCalled();
    expect(ensureListSpy).toHaveBeenCalledOnce();
  });

  it("cancels a route preload abandoned after it starts", async () => {
    const queryClient = await metadataQueryClient();
    let finishPreload: (() => void) | undefined;
    const ensure = vi
      .spyOn(queryClient, "ensureInfiniteQueryData")
      .mockReturnValue(
        new Promise((resolve) => {
          finishPreload = () => resolve({ pages: [], pageParams: [] });
        }),
      );
    const cancel = vi
      .spyOn(queryClient, "cancelQueries")
      .mockResolvedValue(undefined);
    const abortController = new AbortController();

    const preload = ensureEntityListSsr({
      queryClient,
      entity: "product",
      search: {},
      signal: abortController.signal,
    });
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
    abortController.abort();
    finishPreload?.();
    await preload;

    expect(cancel).toHaveBeenCalledOnce();
  });

  it("marks hover preloads speculative and batched while keeping direct navigations unbatched", async () => {
    const queryClient = await metadataQueryClient();
    const calls: Array<{ batch: boolean | undefined; entity: unknown }> = [];
    const restore = overrideOperationDispatch(
      async (_operation, input, transport) => {
        calls.push({
          batch: transport.batch,
          entity:
            typeof input === "object" && input !== null && "entity" in input
              ? input.entity
              : undefined,
        });
        return {
          ok: false,
          error: {
            code: "INTERNAL_SERVER_ERROR",
            message: "Timed out while waiting for an open slot in the pool.",
          },
        };
      },
    );
    try {
      const load = entityListLoader("email");
      await load({
        context: { queryClient },
        deps: {},
        abortController: new AbortController(),
        preload: true,
      }).catch(() => undefined);
      const preloadQuery = queryClient.getQueryCache().getAll().at(-1);
      expect(preloadQuery?.meta?.speculative).toBe(true);
      expect(calls.at(-1)).toEqual({ batch: undefined, entity: "email" });

      queryClient.clear();
      const freshClient = await metadataQueryClient();
      await load({
        context: { queryClient: freshClient },
        deps: {},
        abortController: new AbortController(),
        preload: false,
      }).catch(() => undefined);
      const navQuery = freshClient.getQueryCache().getAll().at(-1);
      expect(navQuery?.meta?.speculative).not.toBe(true);
      expect(calls.at(-1)).toEqual({ batch: false, entity: "email" });
    } finally {
      restore();
    }
  });
});

describe("metadata SSR admission", () => {
  it("keeps failed initial, streamed and pending metadata imports inside their queries", async () => {
    const server = new QueryClient();
    const browser = new QueryClient();
    const makeRouter = (isServer: boolean, queryClient: QueryClient) => {
      const router = createRouter({
        routeTree: createRootRoute(),
        history: createMemoryHistory(),
        origin: "https://synthetic.invalid",
        isServer,
      });
      setupRouterSsrQueryIntegration({ router, queryClient });
      installEntityMetadataTransport(router);
      return router;
    };
    const serverRouter = makeRouter(true, server);
    const browserRouter = makeRouter(false, browser);
    attachRouterServerSsrUtils({ router: serverRouter, manifest: undefined });
    const product = await loadEntityMetadata("product");
    const inventory = await loadEntityMetadata("inventory");
    const expense = await loadEntityMetadata("expense");
    const failure = new Error("Synthetic metadata chunk failure");
    const mocks = (["product", "inventory", "expense"] as const).map((entity) =>
      vi.spyOn(publicEntityMetadataLoaders, entity).mockRejectedValue(failure),
    );
    const pending = Promise.withResolvers<typeof inventory>();
    try {
      server.setQueryData(
        entityMetadataQueryOptions("product").queryKey,
        product,
      );
      server.setQueryData(["ordinary", "initial"], "initial value");
      const pendingRead = server.fetchQuery({
        ...entityMetadataQueryOptions("inventory"),
        queryFn: () => pending.promise,
      });
      const state = await serverRouter.options.dehydrate?.();
      if (!state) throw new Error("Missing Query dehydration state");
      await browserRouter.options.hydrate?.(state);
      expect(
        browser.getQueryState(entityMetadataQueryOptions("product").queryKey)
          ?.error,
      ).toBe(failure);
      expect(browser.getQueryData(["ordinary", "initial"])).toBe(
        "initial value",
      );
      await server.fetchQuery({
        ...entityMetadataQueryOptions("expense"),
        queryFn: async () => expense,
      });
      await server.fetchQuery({
        queryKey: ["ordinary", "streamed"],
        queryFn: async () => "streamed value",
      });
      pending.resolve(inventory);
      await pendingRead;
      await server.fetchQuery({
        queryKey: ["ordinary", "later"],
        queryFn: async () => "later value",
      });
      serverRouter.serverSsr?.setRenderFinished();
      await vi.waitFor(() => {
        for (const entity of ["product", "inventory", "expense"] as const) {
          const query = browser.getQueryState(
            entityMetadataQueryOptions(entity).queryKey,
          );
          expect(query?.status).toBe("error");
          expect(query?.error).toBe(failure);
          expect(query?.data).toBeUndefined();
        }
        expect(browser.getQueryData(["ordinary", "streamed"])).toBe(
          "streamed value",
        );
        expect(browser.getQueryData(["ordinary", "later"])).toBe("later value");
      });
    } finally {
      for (const mock of mocks) mock.mockRestore();
      serverRouter.serverSsr?.cleanup();
      server.clear();
      browser.clear();
    }
  });

  it("observes mapped pending rejections when SSR cancels before transport consumption", async () => {
    const server = new QueryClient();
    const router = createRouter({
      routeTree: createRootRoute(),
      history: createMemoryHistory(),
      origin: "https://synthetic.invalid",
      isServer: true,
    });
    setupRouterSsrQueryIntegration({ router, queryClient: server });
    installEntityMetadataTransport(router);
    attachRouterServerSsrUtils({ router, manifest: undefined });
    const pending = server.fetchQuery({
      ...entityMetadataQueryOptions("product"),
      queryFn: () => new Promise<never>(() => {}),
    });
    void pending.catch(() => {});
    try {
      const state = await router.options.dehydrate?.();
      if (!state) throw new Error("Missing Query dehydration state");
      await server.cancelQueries();
      // Leave the mapped transport promise unconsumed for one event-loop turn.
      // Vitest reports an unhandled rejection if the adapter drops its observer.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await expect(state.query.initial[0]?.promise).rejects.toBeDefined();
    } finally {
      router.serverSsr?.cleanup();
      server.clear();
    }
  });

  it("reconstructs initial, streamed and pending bundles before successful publication without refetching", async () => {
    const server = new QueryClient();
    const browser = new QueryClient();
    const unrelated = new QueryClient();
    const serverRouter = createRouter({
      routeTree: createRootRoute(),
      history: createMemoryHistory(),
      origin: "https://synthetic.invalid",
      isServer: true,
    });
    const browserRouter = createRouter({
      routeTree: createRootRoute(),
      history: createMemoryHistory(),
      origin: "https://synthetic.invalid",
      isServer: false,
    });
    setupRouterSsrQueryIntegration({
      router: serverRouter,
      queryClient: server,
    });
    setupRouterSsrQueryIntegration({
      router: browserRouter,
      queryClient: browser,
    });
    installEntityMetadataTransport(serverRouter);
    installEntityMetadataTransport(browserRouter);
    attachRouterServerSsrUtils({ router: serverRouter, manifest: undefined });
    const product = await loadEntityMetadata("product");
    const inventory = await loadEntityMetadata("inventory");
    const expense = await loadEntityMetadata("expense");
    const pending = Promise.withResolvers<typeof inventory>();
    const invalidSuccesses: unknown[] = [];
    const unsubscribe = browser.getQueryCache().subscribe(({ query }) => {
      if (
        query.queryKey[0] === "entity-metadata" &&
        query.state.status === "success"
      ) {
        if (
          query.state.data instanceof Promise ||
          typeof query.state.data === "string"
        )
          invalidSuccesses.push(query.state.data);
      }
    });
    try {
      server.setQueryData(
        entityMetadataQueryOptions("product").queryKey,
        product,
      );
      const pendingRead = server.fetchQuery({
        ...entityMetadataQueryOptions("inventory"),
        queryFn: () => pending.promise,
      });
      const state = await serverRouter.options.dehydrate?.();
      if (!state) throw new Error("Missing Query dehydration state");
      expect(JSON.stringify(state.query.initial)).not.toContain(
        "structuredSchemas",
      );
      await browserRouter.options.hydrate?.(state);
      expect(entityMetadata(browser, "product")).toEqual(product.primary);
      for (const dependency of product.dependencies)
        expect(entityMetadata(browser, dependency.entity)).toEqual({
          entity: dependency.entity,
          descriptor: dependency.descriptor,
          summary: dependency.summary,
          fields: dependency.fields,
        });
      expect(() => entityMetadata(unrelated, "product")).toThrow(
        "must be loaded before use",
      );
      // A dependency is readable, but is not itself an admitted complete bundle.
      expect(
        browser.getQueryData(entityMetadataQueryOptions("inventory").queryKey),
      ).toBeUndefined();
      await server.fetchQuery({
        ...entityMetadataQueryOptions("expense"),
        queryFn: async () => expense,
      });
      pending.resolve(inventory);
      await pendingRead;
      serverRouter.serverSsr?.setRenderFinished();
      await vi.waitFor(
        () => {
          expect(entityMetadata(browser, "inventory")).toEqual(
            inventory.primary,
          );
          expect(entityMetadata(browser, "expense")).toEqual(expense.primary);
        },
        { timeout: 10_000 },
      );
      const refetch = vi.fn(async () => {
        throw new Error("Unexpected metadata refetch");
      });
      for (const entity of ["product", "inventory", "expense"] as const) {
        const bundle = await browser.ensureQueryData({
          ...entityMetadataQueryOptions(entity),
          queryFn: refetch,
        });
        expect(bundle.primary.entity).toBe(entity);
      }
      expect(refetch).not.toHaveBeenCalled();
      expect(invalidSuccesses).toEqual([]);
    } finally {
      unsubscribe();
      serverRouter.serverSsr?.cleanup();
      server.clear();
      browser.clear();
      unrelated.clear();
    }
  });

  it("preloads each entity web plugin alongside its metadata during SSR hydration", async () => {
    registerFeaturePluginLoader();
    const server = new QueryClient();
    const browser = new QueryClient();
    const serverRouter = createRouter({
      routeTree: createRootRoute(),
      history: createMemoryHistory(),
      origin: "https://synthetic.invalid",
      isServer: true,
    });
    const browserRouter = createRouter({
      routeTree: createRootRoute(),
      history: createMemoryHistory(),
      origin: "https://synthetic.invalid",
      isServer: false,
    });
    setupRouterSsrQueryIntegration({
      router: serverRouter,
      queryClient: server,
    });
    setupRouterSsrQueryIntegration({
      router: browserRouter,
      queryClient: browser,
    });
    installEntityMetadataTransport(serverRouter);
    installEntityMetadataTransport(browserRouter);
    attachRouterServerSsrUtils({ router: serverRouter, manifest: undefined });
    const product = await loadEntityMetadata("product");
    try {
      server.setQueryData(
        entityMetadataQueryOptions("product").queryKey,
        product,
      );
      const state = await serverRouter.options.dehydrate?.();
      if (!state) throw new Error("Missing Query dehydration state");
      await browserRouter.options.hydrate?.(state);
      const plugin = getEntityWebPlugin("product");
      expect(plugin?.entity).toBe("product");
      expect(plugin?.detailSlots).toBeDefined();
      expect(plugin?.listRenderers).toBeDefined();
      expect(plugin?.controlRenderers).toBeDefined();
      expect(plugin?.editorMedia).toBeDefined();
      expect(plugin?.entityActions?.length).toBeGreaterThan(0);
    } finally {
      serverRouter.serverSsr?.cleanup();
      server.clear();
      browser.clear();
    }
  });
});

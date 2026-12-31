import type { SearchHit, SearchResultGroup } from "@cubby/schemas/search";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  subscribeDatabaseChanges,
  subscribeHouseholdChangeWake,
} from "~/integrations/tanstack-query/database-changes";
import { lexicalSearch } from "~/integrations/tanstack-query/generated/domains/lexicalSearch.gen";
import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";
import { CatalogSearchIndex } from "~/lib/catalog-sync/catalog-search-index";
import {
  bindCatalogSearchProvider,
  type CatalogSearchProvider,
} from "~/lib/catalog-sync/catalog-sync-runtime";
import type { CatalogRecord } from "~/lib/catalog-sync/catalog-types";

import {
  mergeCatalogAndServerCounts,
  mergeCatalogAndServerGroups,
  useGlobalSearch,
} from "./use-global-search";

function makeHit(
  overrides: Partial<SearchHit> &
    Pick<SearchHit, "id" | "entityKind" | "title">,
): SearchHit {
  return {
    subtitle: null,
    emoji: null,
    typeHint: null,
    imageUrl: null,
    facts: [],
    matchField: "title",
    matchKind: "prefix",
    matchReason: "Title prefix match",
    matchTerms: ["olive"],
    scores: { tier: 3 },
    ...overrides,
  };
}

function makeProviderFromRecords(
  records: readonly CatalogRecord[],
): CatalogSearchProvider {
  const index = new CatalogSearchIndex();
  for (const record of records) {
    index.upsert(record);
  }
  const snapshot = {
    phase: "ready" as const,
    backend: "opfs-sqlite" as const,
    scopeKey: "test-scope",
    itemCount: index.size,
    bootstrapped: true,
    cursor: "cur-1",
    serverRevision: "1",
    lastError: null,
    version: 1,
  };
  return {
    getSnapshot: () => snapshot,
    search: (query, options) => index.search(query, options),
    triggerSync: async () => {},
    dispose: async () => {
      index.clear();
    },
  };
}

describe("mergeCatalogAndServerGroups", () => {
  it("upgrades matching local rows in place, deduplicates folded siblings, and keeps non-catalog server hits", () => {
    const prod1 = testShortcode("product", "PRD-M001");
    const prod2 = testShortcode("product", "PRD-M002");
    const recipe1 = testShortcode("recipe", "RCP-M001");
    const purchase1 = testShortcode("purchase", "PUR-M001");

    const localGroups: SearchResultGroup[] = [
      {
        kind: "entity",
        key: `product:${prod1}`,
        primary: makeHit({
          id: prod1,
          entityKind: "product",
          title: "Olive Oil 500ml",
        }),
        linkedProduct: null,
      },
      {
        kind: "entity",
        key: `product:${prod2}`,
        primary: makeHit({
          id: prod2,
          entityKind: "product",
          title: "Olive Oil 1L",
        }),
        linkedProduct: null,
      },
      {
        kind: "entity",
        key: `recipe:${recipe1}`,
        primary: makeHit({
          id: recipe1,
          entityKind: "recipe",
          title: "Olive Oil Cake",
        }),
        linkedProduct: null,
      },
    ];

    const prod1Hit = makeHit({
      id: prod1,
      entityKind: "product",
      title: "Olive Oil 500ml",
    });
    const prod2Hit = makeHit({
      id: prod2,
      entityKind: "product",
      title: "Olive Oil 1L",
    });
    const serverGroups: SearchResultGroup[] = [
      {
        kind: "product",
        key: `product:${prod1}`,
        primary: prod1Hit,
        bestMatch: prod1Hit,
        placementCount: 2,
        componentPlacementCount: 0,
        locationPaths: ["Pantry"],
        placements: [],
        componentPlacements: [],
        matchedActivity: [],
        foldedKind: "sizes",
        foldedSiblings: [
          {
            primary: prod2Hit,
            bestMatch: prod2Hit,
            factSummary: "1 L",
          },
        ],
      },
      {
        kind: "entity",
        key: `purchase:${purchase1}`,
        primary: makeHit({
          id: purchase1,
          entityKind: "purchase",
          title: "Olive Oil Order",
        }),
        linkedProduct: null,
      },
    ];

    const merged = mergeCatalogAndServerGroups({
      localGroups,
      serverGroups,
      limit: 12,
    });

    // Row 0 upgraded in place to rich product group; prod2 deduplicated via foldedSiblings;
    // recipe stays in place; purchase appended cleanly.
    expect(merged?.map((g) => `${g.kind}:${g.primary.id}`)).toEqual([
      `product:${prod1}`,
      `entity:${recipe1}`,
      `entity:${purchase1}`,
    ]);
    expect(
      merged?.[0]?.kind === "product" ? merged[0].locationPaths : [],
    ).toEqual(["Pantry"]);
  });

  it("reserves tail space for non-catalog server hits when local catalog fills the limit", () => {
    const localGroups: SearchResultGroup[] = Array.from(
      { length: 12 },
      (_, i) => {
        const code = testShortcode(
          "product",
          `PRD-L${String(i).padStart(3, "0")}`,
        );
        return {
          kind: "entity" as const,
          key: `product:${code}`,
          primary: makeHit({
            id: code,
            entityKind: "product",
            title: `Coffee Bean ${i}`,
          }),
          linkedProduct: null,
        };
      },
    );
    const purchaseCode = testShortcode("purchase", "PUR-C001");
    const serverGroups: SearchResultGroup[] = [
      {
        kind: "entity",
        key: `purchase:${purchaseCode}`,
        primary: makeHit({
          id: purchaseCode,
          entityKind: "purchase",
          title: "Coffee Roasters Order",
        }),
        linkedProduct: null,
      },
    ];

    const merged = mergeCatalogAndServerGroups({
      localGroups,
      serverGroups,
      limit: 12,
    });
    expect(merged).toHaveLength(12);
    expect(merged?.some((g) => g.primary.id === purchaseCode)).toBe(true);
    // Top local rows remain anchored without jumping.
    expect(merged?.[0]?.primary.title).toBe("Coffee Bean 0");
  });

  it("fills remaining unused slots up to limit with unconsumed non-catalog server groups (1 local product + 12 server expenses -> 12 rows)", () => {
    const productCode = testShortcode("product", "PRD-EX01");
    const localGroups: SearchResultGroup[] = [
      {
        kind: "entity",
        key: `product:${productCode}`,
        primary: makeHit({
          id: productCode,
          entityKind: "product",
          title: "Coffee Grinder",
        }),
        linkedProduct: null,
      },
    ];

    const expenseCodes = Array.from({ length: 12 }, (_, i) =>
      testShortcode("expense", `EXP-E${String(i).padStart(3, "0")}`),
    );
    const serverGroups: SearchResultGroup[] = expenseCodes.map((code, i) => ({
      kind: "entity",
      key: `expense:${code}`,
      primary: makeHit({
        id: code,
        entityKind: "expense",
        title: `Coffee Shop Expense ${i}`,
      }),
      linkedProduct: null,
    }));

    const merged = mergeCatalogAndServerGroups({
      localGroups,
      serverGroups,
      limit: 12,
    });

    expect(merged).toHaveLength(12);
    expect(merged?.map((g) => g.primary.id)).toEqual([
      productCode,
      ...expenseCodes.slice(0, 11),
    ]);
    // Verify no duplicate keys.
    expect(new Set(merged?.map((g) => g.primary.id)).size).toBe(12);
  });

  it("redistributes unused slots across mixed unconsumed non-catalog and server-only catalog hits without duplicates", () => {
    const localProdCode = testShortcode("product", "PRD-MX01");
    const localGroups: SearchResultGroup[] = [
      {
        kind: "entity",
        key: `product:${localProdCode}`,
        primary: makeHit({
          id: localProdCode,
          entityKind: "product",
          title: "Matcha Whisk",
        }),
        linkedProduct: null,
      },
    ];

    const serverGroups: SearchResultGroup[] = [];
    for (let i = 0; i < 6; i += 1) {
      const expCode = testShortcode(
        "expense",
        `EXP-M${String(i).padStart(3, "0")}`,
      );
      const recCode = testShortcode(
        "recipe",
        `RCP-M${String(i).padStart(3, "0")}`,
      );
      serverGroups.push(
        {
          kind: "entity",
          key: `expense:${expCode}`,
          primary: makeHit({
            id: expCode,
            entityKind: "expense",
            title: `Matcha Cafe ${i}`,
          }),
          linkedProduct: null,
        },
        {
          kind: "entity",
          key: `recipe:${recCode}`,
          primary: makeHit({
            id: recCode,
            entityKind: "recipe",
            title: `Matcha Recipe ${i}`,
          }),
          linkedProduct: null,
        },
      );
    }

    const merged = mergeCatalogAndServerGroups({
      localGroups,
      serverGroups,
      limit: 12,
    });

    expect(merged).toHaveLength(12);
    expect(merged?.[0]?.primary.id).toBe(localProdCode);
    expect(new Set(merged?.map((g) => g.primary.id)).size).toBe(12);
  });

  it("merges countsByKind without losing catalog or non-catalog counts", () => {
    const merged = mergeCatalogAndServerCounts({
      localCounts: { product: 5, recipe: 2 },
      serverCounts: {
        countsByKind: { product: 4, purchase: 3 },
        cappedKinds: [],
      },
    });
    expect(merged).toEqual({
      countsByKind: { product: 5, recipe: 2, purchase: 3 },
      cappedKinds: [],
    });
  });
});

describe("useGlobalSearch with local catalog index", () => {
  it("returns instant (<5ms, zero-debounce) local hits and respects catalog vs non-catalog scopes", () => {
    const prodCode = testShortcode("product", "PRD-INST1");
    const recipeCode = testShortcode("recipe", "RCP-INST1");
    const purchaseCode = testShortcode("purchase", "PUR-SERV1");

    const provider = makeProviderFromRecords([
      {
        entityId: "u-inst-1",
        entityKind: "product",
        id: prodCode,
        title: "Saffron Threads",
        subtitle: "Spanish spice",
        typeHint: "spice",
        aliases: [],
        keywords: [],
        notesPreview: "",
        emoji: "🌺",
        coverImageKey: null,
        facts: ["1 g tin"],
        revision: "1",
      },
      {
        entityId: "u-inst-2",
        entityKind: "recipe",
        id: recipeCode,
        title: "Saffron Risotto",
        subtitle: null,
        typeHint: null,
        aliases: [],
        keywords: [],
        notesPreview: "",
        emoji: "🍚",
        coverImageKey: null,
        facts: [],
        revision: "2",
      },
    ]);

    const restore = bindCatalogSearchProvider(provider);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => new Promise(() => {}));

    try {
      // Unscoped query: instant local results BEFORE debounce fires!
      const hook = renderHook(
        ({ query, scope }) => useGlobalSearch(query, scope),
        {
          initialProps: {
            query: "saffron",
            scope: undefined as "product" | "purchase" | undefined,
          },
          wrapper: ({ children }) => (
            <QueryClientProvider client={client}>
              {children}
            </QueryClientProvider>
          ),
        },
      );

      expect(hook.result.current.results?.map((g) => g.primary.id)).toEqual([
        recipeCode,
        prodCode,
      ]);
      expect(hook.result.current.isLoading).toBe(false);
      expect(hook.result.current.counts?.countsByKind).toEqual({
        product: 1,
        recipe: 1,
      });

      // Typing a refined query updates local results synchronously without waiting for debounce.
      hook.rerender({ query: "saffron thr", scope: undefined });
      expect(hook.result.current.results?.map((g) => g.primary.id)).toEqual([
        prodCode,
      ]);
      expect(hook.result.current.isLoading).toBe(false);

      // Scoped to catalog kind (`product`): instant local hit.
      hook.rerender({ query: "saffron", scope: "product" });
      expect(hook.result.current.results?.map((g) => g.primary.id)).toEqual([
        prodCode,
      ]);

      // Scoped to non-catalog kind (`purchase`): skips local catalog and defers to server.
      client.setQueryData(
        lexicalSearch.grouped.queryKey({
          query: "saffron",
          entityKinds: ["purchase"],
          limit: 12,
        }),
        {
          groups: [
            {
              kind: "entity",
              key: `purchase:${purchaseCode}`,
              primary: makeHit({
                id: purchaseCode,
                entityKind: "purchase",
                title: "Saffron Order",
              }),
              linkedProduct: null,
            },
          ],
          countsByKind: { purchase: 1 },
          cappedKinds: [],
          diagnostics: {
            totalMs: 4,
            readPolicy: "cached",
            returnedCount: 1,
            stages: [],
          },
        },
      );
      client.setQueryData(
        search.relatedGrouped.queryKey({
          query: "saffron",
          entityKinds: ["purchase"],
          limit: 6,
          rerank: false,
        }),
        { status: "ready", groups: [] },
      );

      hook.rerender({ query: "saffron", scope: "purchase" });
      // Local product/recipe hits MUST NOT leak into `purchase` scope.
      expect(
        hook.result.current.results?.every(
          (g) => g.primary.entityKind === "purchase",
        ) ?? true,
      ).toBe(true);

      hook.unmount();
    } finally {
      restore();
      fetchSpy.mockRestore();
      client.clear();
    }
  });
});

describe("household.changed doorbell wake signal", () => {
  it("notifies wake subscribers on household entity changes without exposing payloads and skips image-only work", () => {
    const sockets: FakeSocket[] = [];
    class FakeSocket extends EventTarget {
      static readonly OPEN = 1;
      static readonly CONNECTING = 0;
      readyState = FakeSocket.OPEN;
      constructor(readonly url: string) {
        super();
        sockets.push(this);
      }
      close() {}
    }

    vi.stubGlobal("WebSocket", FakeSocket);
    const client = new QueryClient();
    const wakes = vi.fn();
    const unsubWake = subscribeHouseholdChangeWake(wakes);
    const stopDoorbell = subscribeDatabaseChanges(client);

    const rev1 = "00000000-0000-4000-8000-000000000001";
    const rev2 = "00000000-0000-4000-8000-000000000002";
    const rev3 = "00000000-0000-4000-8000-000000000003";

    try {
      const socket = sockets[0]!;
      socket.dispatchEvent(new Event("open"));
      // Initial greeting does not wake (initial mount pulls catalog itself).
      socket.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "greeting",
            topic: "household.changed",
            revision: rev1,
          }),
        }),
      );
      expect(wakes).toHaveBeenCalledTimes(0);

      // Image-processing-only live frame skips catalog wake.
      socket.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "ring",
            topic: "household.changed",
            revision: rev2,
            previous: rev1,
            changes: {
              imageStatus: ["IMG-0001"],
            },
          }),
        }),
      );
      expect(wakes).toHaveBeenCalledTimes(0);

      // Catalog entity change fires wake signal with zero payload args.
      socket.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "ring",
            topic: "household.changed",
            revision: rev3,
            previous: rev2,
            changes: {
              product: ["PRD-0001"],
            },
          }),
        }),
      );
      expect(wakes).toHaveBeenCalledTimes(1);
      expect(wakes).toHaveBeenLastCalledWith();
    } finally {
      stopDoorbell();
      unsubWake();
      client.clear();
    }
  });
});

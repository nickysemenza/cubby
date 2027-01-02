import type { SearchHit, SearchResultGroup } from "@cubby/schemas/search";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import { useGlobalSearch } from "~/domains/command-menu/ui/use-global-search";
import { lexicalSearch } from "~/integrations/tanstack-query/generated/domains/lexicalSearch.gen";
import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";
import { work } from "~/integrations/tanstack-query/generated/domains/work.gen";

import { SearchPage } from "./search-page";

const query = "sample";
const hit: SearchHit = {
  id: testShortcode("product", "PRD-2222"),
  entityKind: "product",
  title: "Sample wrench",
  subtitle: "Sample brand",
  facts: ["Steel"],
  typeHint: "hand-tool",
  imageUrl: null,
  matchField: "title",
  matchKind: "prefix",
  matchTerms: [query],
  matchReason: "Title prefix match",
  scores: { tier: 3 },
};
const product: SearchResultGroup = {
  kind: "product",
  key: "sample-product",
  primary: hit,
  bestMatch: hit,
  placementCount: 1,
  componentPlacementCount: 0,
  locationPaths: ["Sample shelf"],
  placements: [],
  componentPlacements: [],
  matchedActivity: [],
};
const recipe: SearchResultGroup = {
  kind: "entity",
  key: "sample-recipe",
  linkedProduct: null,
  primary: {
    ...hit,
    id: testShortcode("recipe", "RCP-2222"),
    entityKind: "recipe",
    title: "Sample soup",
  },
};
const diagnostics = {
  totalMs: 15,
  returnedCount: 2,
  readPolicy: "cached",
  stages: [{ name: "sql", durationMs: 10 }],
};

it("filters inspected results in inventory and toggles search timings", async () => {
  const client = new QueryClient();
  client.setQueryData(lexicalSearch.grouped.queryKey({ query, limit: 50 }), {
    groups: [product, recipe],
    diagnostics,
    countsByKind: { product: 100, recipe: 1 },
    cappedKinds: ["product"],
  });
  client.setQueryData(search.relatedGrouped.queryKey({ query, limit: 24 }), {
    status: "ready",
    groups: [],
  });
  client.setQueryData(search.productFamily.queryKey({ productId: hit.id }), {
    placements: [],
    componentPlacements: [],
  });
  for (const operation of [search.photos, search.documents]) {
    client.setQueryData(operation.queryKey({ query, limit: 12 }), {
      status: "ready",
      results: [],
    });
  }
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute({
      component: () => <SearchPage query={query} type="all" />,
    }),
  });
  const ui = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const shellShortcut = (event: KeyboardEvent) => {
    if (event.key === "/" || event.key === "ArrowUp") event.preventDefault();
  };
  document.addEventListener("keydown", shellShortcut);
  try {
    expect(await screen.findByText("Showing 2 of 101+ matches")).toBeVisible();
    // A capped kind may have more; a complete one shows its exact count.
    expect(screen.getByText("100+")).toBeVisible();
    expect(screen.getByText("1", { selector: "span" })).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Inspect Sample soup" }),
    );
    const searchInput = screen.getByRole("searchbox", { name: "Search Cubby" });
    fireEvent.keyDown(document.body, { key: "/" });
    expect(searchInput).not.toHaveFocus();

    for (const shortcut of [
      { key: "k", metaKey: true },
      { key: "ArrowDown", altKey: true },
      { key: "ArrowUp" },
      { key: "ArrowDown", shiftKey: true },
    ]) {
      fireEvent.keyDown(document.body, shortcut);
      expect(
        screen.getByRole("complementary", { name: "Sample soup preview" }),
      ).toBeVisible();
    }
    fireEvent.keyDown(document.body, { key: "ArrowDown" });
    expect(
      screen.getByRole("complementary", { name: "Sample wrench preview" }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Inspect Sample soup" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "In inventory (1)" }));
    expect(
      screen.queryByRole("button", { name: "Inspect Sample soup" }),
    ).toBeNull();
    expect(screen.getByText("1 direct match")).toBeVisible();
    expect(screen.queryByText(/Showing 1 of 101/)).toBeNull();
    expect(
      screen.getByRole("complementary", { name: "Sample wrench preview" }),
    ).toBeVisible();
    // Arrow keys inside an unrelated textarea must not hijack selection.
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    try {
      fireEvent.click(screen.getByRole("button", { name: "In inventory (1)" }));
      fireEvent.click(
        screen.getByRole("button", { name: "Inspect Sample soup" }),
      );
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(
        screen.getByRole("complementary", { name: "Sample soup preview" }),
      ).toBeVisible();
    } finally {
      textarea.remove();
    }
    fireEvent.click(screen.getByRole("button", { name: "Timings" }));
    expect(screen.getByLabelText("Search timings")).toBeVisible();
  } finally {
    document.removeEventListener("keydown", shellShortcut);
    ui.unmount();
    scroll.mockRestore();
    client.clear();
  }
});

it.each([
  [3, "ready"],
  [4, "skipped"],
] as const)(
  "with %i direct Command-K results optional lanes are %s",
  (count, state) => {
    const client = new QueryClient();
    client.setQueryData(lexicalSearch.grouped.queryKey({ query, limit: 12 }), {
      groups: ["PRD-2222", "PRD-3333", "PRD-4444", "PRD-5555"]
        .slice(0, count)
        .map((code) => ({
          kind: "entity",
          key: code,
          primary: { ...hit, id: testShortcode("product", code) },
          linkedProduct: null,
        })),
      diagnostics: { ...diagnostics, returnedCount: count },
      countsByKind: { product: count },
      cappedKinds: [],
    });
    client.setQueryData(
      search.relatedGrouped.queryKey({ query, limit: 6, rerank: false }),
      {
        status: "ready",
        groups: [],
      },
    );
    client.setQueryData(search.photos.queryKey({ query, limit: 5 }), {
      status: "ready",
      results: [],
    });
    client.setQueryData(
      search.documents.queryKey({ query, limit: 5, mode: "keyword" }),
      {
        status: "ready",
        results: [],
      },
    );
    const hook = renderHook(() => useGlobalSearch(query), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    try {
      expect(
        hook.result.current.laneMetrics.map((lane) => [lane.id, lane.state]),
      ).toEqual([
        ["lexical", "ready"],
        ["semantic", state],
        ["photos", state],
        ["documents", state],
      ]);
      expect(client.isFetching()).toBe(0);
    } finally {
      hook.unmount();
      client.clear();
    }
  },
);

it("shows the capture receipt before a Purchase exists without requesting unrelated photos", async () => {
  const orderId = "111-0000000-0000001";
  const externalKey = "amazon:" + orderId;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(
    lexicalSearch.grouped.queryKey({ query: orderId, limit: 50 }),
    {
      groups: [],
      diagnostics,
      countsByKind: {},
      cappedKinds: [],
    },
  );
  client.setQueryData(
    work.captureConvergence.queryKey({
      externalKeys: [externalKey],
      includeItems: true,
    }),
    {
      items: [
        {
          orderId,
          externalKey,
          status: "pending_reconcile",
          purchaseId: null,
          itemized: false,
          itemLines: 0,
          paymentSettled: false,
        },
      ],
    },
  );
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute({
      component: () => <SearchPage query={orderId} type="all" />,
    }),
  });
  const ui = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  try {
    expect(
      await screen.findByText("Waiting for a Purchase link"),
    ).toBeVisible();
    expect(screen.getByText("Payment unconfirmed")).toBeVisible();
    expect(
      client.getQueryState(
        search.photos.queryKey({ query: orderId, limit: 12 }),
      )?.fetchStatus,
    ).not.toBe("fetching");
  } finally {
    ui.unmount();
    client.clear();
  }
});

it("keeps direct image filenames visible while visual suggestions are collapsed", async () => {
  const client = new QueryClient();
  const direct = {
    ...hit,
    id: testShortcode("image", "IMG-2222"),
    entityKind: "image" as const,
    title: "sample-photo.jpg",
  };
  const similar = {
    ...direct,
    id: testShortcode("image", "IMG-3333"),
    title: "other-photo.jpg",
    matchKind: "semantic" as const,
    scores: { vectorSimilarity: 0.1 },
  };
  const highScore = {
    ...similar,
    id: testShortcode("image", "IMG-4444"),
    title: "positive.jpg",
    scores: { vectorSimilarity: 0.99 },
  };
  const missingScore = {
    ...similar,
    id: testShortcode("image", "IMG-5555"),
    title: "unknown.jpg",
    scores: undefined,
  };
  // The mixed page omits the image even though the image-scoped query finds it.
  client.setQueryData(lexicalSearch.grouped.queryKey({ query, limit: 50 }), {
    groups: [product],
    diagnostics,
    countsByKind: { image: 1, product: 1 },
    cappedKinds: [],
  });
  client.setQueryData(
    lexicalSearch.grouped.queryKey({
      query,
      entityKinds: ["image"],
      limit: 50,
    }),
    {
      groups: [
        {
          kind: "entity",
          key: "image-one",
          linkedProduct: null,
          primary: direct,
        },
      ],
      diagnostics,
      countsByKind: { image: 2 },
      cappedKinds: [],
    },
  );
  client.setQueryData(search.relatedGrouped.queryKey({ query, limit: 24 }), {
    status: "ready",
    groups: [],
  });
  client.setQueryData(search.photos.queryKey({ query, limit: 12 }), {
    status: "ready",
    results: [direct, similar, highScore, missingScore],
  });
  client.setQueryData(search.documents.queryKey({ query, limit: 12 }), {
    status: "ready",
    results: [],
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute({
      component: () => <SearchPage query={query} type="all" />,
    }),
  });
  const ui = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  try {
    await screen.findByText("Sample wrench");
    // Before opening Photos, truncated direct images present in media.photos must not be double-counted.
    expect(screen.getByRole("button", { name: /Photos/ })).toHaveTextContent(
      "Photos4",
    );
    fireEvent.click(screen.getByRole("button", { name: /Photos/ }));
    expect(
      screen.getByText("Showing 1 of 2 direct photos · 3 similar suggestions"),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: /sample-photo\.jpg/ }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: "Explore similar images (3 suggestions)",
      }),
    ).toBeVisible();
    expect(screen.queryByRole("link", { name: /other-photo\.jpg/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /positive\.jpg/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /unknown\.jpg/ })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Explore similar images (3 suggestions)",
      }),
    );
    expect(
      screen.getByRole("link", { name: /other-photo\.jpg/ }),
    ).toBeVisible();
  } finally {
    ui.unmount();
    client.clear();
  }
});

it("hides a previous command result immediately when the query changes", () => {
  const client = new QueryClient();
  client.setQueryData(lexicalSearch.grouped.queryKey({ query, limit: 12 }), {
    groups: [product],
    diagnostics,
    countsByKind: { product: 1 },
    cappedKinds: [],
  });
  client.setQueryData(
    search.relatedGrouped.queryKey({ query, limit: 6, rerank: false }),
    {
      status: "ready",
      groups: [],
    },
  );
  for (const operation of [search.photos, search.documents]) {
    client.setQueryData(operation.queryKey({ query, limit: 5 }), {
      status: "ready",
      results: [],
    });
  }
  const hook = renderHook(({ term }) => useGlobalSearch(term), {
    initialProps: { term: query },
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  try {
    expect(hook.result.current.results).toHaveLength(1);
    hook.rerender({ term: "different" });
    expect(hook.result.current.results).toBeUndefined();
    expect(hook.result.current.isLoading).toBe(true);
  } finally {
    hook.unmount();
    client.clear();
  }
});

it("loads image-scoped matches when Photos overrides another type scope", async () => {
  const client = new QueryClient();
  const direct = {
    ...hit,
    id: testShortcode("image", "IMG-6666"),
    entityKind: "image" as const,
    title: "scoped-photo.jpg",
  };
  client.setQueryData(
    lexicalSearch.grouped.queryKey({
      query,
      entityKinds: ["product"],
      limit: 50,
    }),
    {
      groups: [product],
      diagnostics,
      countsByKind: { product: 1 },
      cappedKinds: [],
    },
  );
  client.setQueryData(
    lexicalSearch.grouped.queryKey({
      query,
      entityKinds: ["image"],
      limit: 50,
    }),
    {
      groups: [
        {
          kind: "entity",
          key: "image-six",
          linkedProduct: null,
          primary: direct,
        },
      ],
      diagnostics,
      countsByKind: { image: 1 },
      cappedKinds: [],
    },
  );
  client.setQueryData(
    search.relatedGrouped.queryKey({
      query,
      entityKinds: ["product"],
      limit: 24,
    }),
    { status: "ready", groups: [] },
  );
  client.setQueryData(search.photos.queryKey({ query, limit: 12 }), {
    status: "ready",
    results: [direct, direct],
  });
  client.setQueryData(search.documents.queryKey({ query, limit: 12 }), {
    status: "ready",
    results: [],
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute({
      component: () => <SearchPage query={query} type="product" />,
    }),
  });
  const ui = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  try {
    await screen.findByText("Sample wrench");
    fireEvent.click(screen.getByRole("button", { name: /Photos/ }));
    expect(
      await screen.findByRole("link", { name: /scoped-photo\.jpg/ }),
    ).toBeVisible();
    expect(screen.getByText("1 photo")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /Explore similar images/ }),
    ).toBeNull();
  } finally {
    ui.unmount();
    client.clear();
  }
});

it("batches Command-K related, photos and keyword documents into one streaming request", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(lexicalSearch.grouped.queryKey({ query, limit: 12 }), {
    groups: [product],
    diagnostics,
    countsByKind: { product: 1 },
    cappedKinds: [],
  });
  const encoder = new TextEncoder();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const requests: Array<{ url: string; body: unknown }> = [];
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, body });
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          },
        }),
        {
          status: 200,
          headers: { "content-type": "application/x-ndjson; charset=utf-8" },
        },
      );
    });
  const hook = renderHook(() => useGlobalSearch(query), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  try {
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.url).toBe(
      "/api/operations/batch~search.photos,search.documents,search.relatedGrouped",
    );
    expect(requests[0]?.body).toEqual({
      batch: [
        { operation: "search.photos", input: { query, limit: 5 } },
        {
          operation: "search.documents",
          input: { query, limit: 5, mode: "keyword" },
        },
        {
          operation: "search.relatedGrouped",
          input: { query, limit: 6, rerank: false },
        },
      ],
    });
    // Related arrives first on the NDJSON stream while Photos and Documents stay open.
    streamController?.enqueue(
      encoder.encode(
        `${JSON.stringify({
          i: 2,
          r: {
            ok: true,
            value: { ok: true, data: { status: "ready", groups: [recipe] } },
          },
        })}\n`,
      ),
    );
    await vi.waitFor(() =>
      expect(hook.result.current.relatedResults).toEqual([recipe]),
    );
    expect(hook.result.current.media.photosPending).toBe(true);
    expect(hook.result.current.media.documentsPending).toBe(true);

    streamController?.enqueue(
      encoder.encode(
        `${JSON.stringify({
          i: 0,
          r: {
            ok: true,
            value: { ok: true, data: { status: "ready", results: [] } },
          },
        })}\n${JSON.stringify({
          i: 1,
          r: {
            ok: true,
            value: { ok: true, data: { status: "ready", results: [] } },
          },
        })}\n`,
      ),
    );
    streamController?.close();
    await vi.waitFor(() =>
      expect(hook.result.current.media.pending).toBe(false),
    );
  } finally {
    hook.unmount();
    fetchSpy.mockRestore();
    client.clear();
  }
});

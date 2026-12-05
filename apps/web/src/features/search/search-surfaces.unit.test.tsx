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
import { expect, it, vi } from "vitest";

import { useGlobalSearch } from "~/features/command-menu/use-global-search";
import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";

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

it("filters inspected results in inventory and toggles row and inspector provenance together", async () => {
  const client = new QueryClient();
  client.setQueryData(search.grouped.queryKey({ query, limit: 50 }), {
    groups: [product, recipe],
    diagnostics,
    countsByKind: { product: 5, recipe: 1 },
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
  try {
    expect(await screen.findByText("Showing 2 of 6 matches")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Inspect Sample soup" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "In inventory (1)" }));
    expect(
      screen.queryByRole("button", { name: "Inspect Sample soup" }),
    ).toBeNull();
    expect(
      screen.getByRole("complementary", { name: "Sample wrench preview" }),
    ).toBeVisible();
    expect(screen.queryByLabelText("Search provenance")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Timings" }));
    expect(screen.getByLabelText("Search timings")).toBeVisible();
    expect(screen.getByLabelText("Search provenance")).toHaveTextContent(
      "Title prefix match",
    );
    expect(screen.getAllByText("T3")).toHaveLength(2);
  } finally {
    ui.unmount();
    scroll.mockRestore();
    client.clear();
  }
});

it("reports skipped fallback lanes when Command-K already has four lexical results", () => {
  const client = new QueryClient();
  client.setQueryData(search.grouped.queryKey({ query, limit: 12 }), {
    groups: ["PRD-2222", "PRD-3333", "PRD-4444", "PRD-5555"].map((code) => ({
      kind: "entity",
      key: code,
      primary: { ...hit, id: testShortcode("product", code) },
      linkedProduct: null,
    })),
    diagnostics: { ...diagnostics, returnedCount: 4 },
    countsByKind: { product: 4 },
  });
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
      ["semantic", "skipped"],
      ["photos", "skipped"],
      ["documents", "skipped"],
    ]);
    expect(client.isFetching()).toBe(0);
  } finally {
    hook.unmount();
    client.clear();
  }
});

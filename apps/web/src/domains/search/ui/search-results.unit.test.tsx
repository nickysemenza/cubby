import {
  type SearchFoldedSibling,
  type SearchHit,
  type SearchResultGroup,
  searchDestinationSchema,
} from "@cubby/schemas/search";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useSearch,
} from "@tanstack/react-router";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { GlobalCommandMenu } from "~/domains/command-menu/ui/command-menu";
import { lexicalSearch } from "~/integrations/tanstack-query/generated/domains/lexicalSearch.gen";
import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";

import { SearchPage } from "./search-page";
import {
  findSearchSelection,
  withoutShownItems,
  withoutShownResults,
} from "./search-results";

const query = "sample";
const hit = (code: string, title: string): SearchHit => ({
  id: testShortcode("product", code),
  entityKind: "product",
  title,
  subtitle: null,
  facts: [],
  typeHint: null,
  imageUrl: null,
  matchField: "title",
  matchKind: "prefix",
  matchTerms: [query],
  matchReason: "Title prefix match",
});
const sibling = (code: string, title: string): SearchFoldedSibling => ({
  primary: searchDestinationSchema.parse(hit(code, title)),
  bestMatch: hit(code, title),
});
const group = (
  code: string,
  title: string,
  foldedSiblings?: SearchFoldedSibling[],
): SearchResultGroup => ({
  kind: "entity",
  key: `product:${code}`,
  primary: hit(code, title),
  linkedProduct: null,
  ...(foldedSiblings ? { foldedSiblings, foldedKind: "sizes" } : {}),
});
const ids = (groups: readonly SearchResultGroup[]) =>
  groups.map((item) => [
    item.primary.id,
    ...(item.foldedSiblings ?? []).map((member) => member.primary.id),
  ]);

it("drops only records already shown, folded siblings included", () => {
  const shown = [
    group("PRD-2222", "Leader", [sibling("PRD-3333", "Folded")]),
    group("PRD-4444", "Alone"),
  ];
  expect(
    ids(
      withoutShownResults(
        [
          group("PRD-3333", "Folded"),
          group("PRD-5555", "New", [sibling("PRD-4444", "Alone")]),
          group("PRD-2222", "Leader", [
            sibling("PRD-6666", "Unseen"),
            sibling("PRD-7777", "Also unseen"),
          ]),
        ],
        shown,
      ),
    ),
  ).toEqual([["PRD-5555"], ["PRD-6666", "PRD-7777"]]);
  expect(
    withoutShownItems([{ id: "a" }, { id: "b" }, { id: "b" }], [{ id: "a" }]),
  ).toEqual([{ id: "b" }]);
});

it("selects a folded sibling as its own record when an expense matched best", () => {
  const folded: SearchFoldedSibling = {
    ...sibling("PRD-3333", "Folded"),
    bestMatch: {
      ...hit("PRD-3333", "Receipt line"),
      id: testShortcode("expense", "EXP-2222"),
      entityKind: "expense",
      matchReason: "Body text match",
    },
  };
  const found = findSearchSelection(
    [group("PRD-2222", "Leader", [folded])],
    "PRD-3333",
  );
  expect(found?.result.primary).toMatchObject({
    id: "PRD-3333",
    entityKind: "product",
    title: "Folded",
    matchReason: "Body text match",
  });
  expect(found?.row.primary.id).toBe("PRD-2222");
});

const family = [
  group("PRD-4444", "Sample first"),
  group("PRD-2222", "Sample leader", [sibling("PRD-3333", "Sample sibling")]),
];

function seededClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const lexical = {
    groups: family,
    countsByKind: { product: 3 },
    cappedKinds: [],
    diagnostics: {
      totalMs: 1,
      returnedCount: 2,
      readPolicy: "cached",
      stages: [],
    },
  };
  client.setQueryData(
    lexicalSearch.grouped.queryKey({ query, limit: 50 }),
    lexical,
  );
  client.setQueryData(search.relatedGrouped.queryKey({ query, limit: 24 }), {
    status: "ready",
    groups: [group("PRD-3333", "Sample sibling")],
  });
  for (const lane of [search.photos, search.documents])
    client.setQueryData(lane.queryKey({ query, limit: 12 }), {
      status: "ready",
      results: [],
    });
  client.setQueryData(
    lexicalSearch.grouped.queryKey({ query, limit: 12 }),
    lexical,
  );
  client.setQueryData(
    search.relatedGrouped.queryKey({ query, limit: 6, rerank: false }),
    { status: "ready", groups: [group("PRD-3333", "Sample sibling")] },
  );
  client.setQueryData(search.photos.queryKey({ query, limit: 5 }), {
    status: "ready",
    results: [],
  });
  client.setQueryData(
    search.documents.queryKey({ query, limit: 5, mode: "keyword" }),
    { status: "ready", results: [] },
  );
  return client;
}

const searchParams = z.object({
  q: z.string().optional(),
  selected: z.string().optional(),
});

const scrolled = vi.fn();
beforeEach(() => {
  const original = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollIntoView",
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: scrolled,
  });
  return () => {
    if (original)
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  };
});

function renderApp(path: string) {
  window.history.replaceState(null, "", path);
  const history = createBrowserHistory();
  const root = createRootRoute({ component: Outlet });
  const searchRoute = createRoute({
    getParentRoute: () => root,
    path: "/search",
    validateSearch: searchParams,
    component: function SearchTestRoute() {
      const params = searchParams.parse(useSearch({ strict: false }));
      return (
        <SearchPage query={params.q} type="all" selected={params.selected} />
      );
    },
  });
  const menuRoute = createRoute({
    getParentRoute: () => root,
    path: "/menu",
    component: () => <GlobalCommandMenu open onOpenChange={() => {}} />,
  });
  const productRoute = createRoute({
    getParentRoute: () => root,
    path: "/products/$shortcode",
    component: () => <h1>Product page</h1>,
  });
  const router = createRouter({
    history,
    routeTree: root.addChildren([searchRoute, menuRoute, productRoute]),
  });
  const client = seededClient();
  const ui = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  cleanup = () => {
    ui.unmount();
    client.clear();
    history.destroy();
  };
  return router;
}
let cleanup = () => {};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("lands on a folded sibling and returns to it after opening a record", async () => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  renderApp("/search?q=sample&selected=PRD-3333");

  const link = await screen.findByRole("link", { name: /Sample sibling/ });
  expect(link).toHaveAttribute("aria-current", "true");
  expect(
    screen.getByRole("complementary", { name: "Sample sibling preview" }),
  ).toBeVisible();
  // Scrolling runs in a passive effect after the selected link renders.
  await waitFor(() => expect(scrolled.mock.contexts).toContain(link));
  // The related lane found the same sibling; it is not listed twice.
  expect(screen.queryByText(/Related by meaning/)).toBeNull();

  // Open another result at once, before the delayed URL sync could run.
  fireEvent.click(await screen.findByRole("link", { name: "Sample first" }));
  await screen.findByRole("heading", { name: "Product page" });
  act(() => window.history.back());
  await screen.findByRole("complementary", { name: "Sample first preview" });
  expect(window.location.search).toBe("?q=sample&selected=PRD-4444");
  expect(screen.getByLabelText("Search Cubby")).toHaveValue(query);
});

it("clears a handed-off selection when the search text changes", async () => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  renderApp("/search?q=sample&selected=PRD-3333");
  await screen.findByRole("complementary", { name: "Sample sibling preview" });
  const input = screen.getByLabelText("Search Cubby");
  fireEvent.change(input, { target: { value: "sample " } });
  await screen.findByRole("complementary", { name: "Sample first preview" });
  await waitFor(() =>
    expect(window.location.search).not.toContain("selected="),
  );
});

it("adopts a new query and result while Search is already open", async () => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const router = renderApp("/search?q=other");
  const input = await screen.findByLabelText("Search Cubby");
  await act(() =>
    router.navigate({ href: "/search?q=sample&selected=PRD-3333" }),
  );
  await screen.findByRole("complementary", { name: "Sample sibling preview" });
  expect(input).toHaveValue(query);
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
  expect(window.location.search).toBe("?q=sample&selected=PRD-3333");
  act(() => window.history.back());
  await waitFor(() => expect(input).toHaveValue("other"));
});

it("closes the family of a selected sibling onto its leader", async () => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  renderApp("/search?q=sample&selected=PRD-3333");
  await screen.findByRole("link", { name: /Sample sibling/ });
  fireEvent.click(screen.getByRole("button", { name: "2 sizes" }));
  expect(screen.queryByRole("link", { name: /Sample sibling/ })).toBeNull();
  expect(
    screen.getByRole("complementary", { name: "Sample leader preview" }),
  ).toBeVisible();
});

it("hands the highlighted sibling from the command menu to Search", async () => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  renderApp("/menu");
  const input = await screen.findByRole("combobox");
  fireEvent.change(input, { target: { value: query } });
  const option = await screen.findByRole("option", { name: /Sample sibling/ });
  fireEvent.pointerMove(option);
  await screen.findByRole("complementary", { name: "Sample sibling preview" });
  fireEvent.keyDown(input, { key: "Enter", metaKey: true });
  await waitFor(() => expect(window.location.pathname).toBe("/search"));
  expect(window.location.search).toBe("?q=sample&selected=PRD-3333");
});

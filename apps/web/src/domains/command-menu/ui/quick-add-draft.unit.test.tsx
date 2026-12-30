import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen } from "@testing-library/react";
import { Command as CommandPrimitive } from "cmdk";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { lexicalSearch } from "~/integrations/tanstack-query/generated/domains/lexicalSearch.gen";
import { CommandList } from "~/ui/primitives/command";

import { QuickAddDraftGroup } from "./quick-add-draft";

const originalResizeObserver = globalThis.ResizeObserver;
const originalScrollIntoView = Element.prototype.scrollIntoView;

beforeEach(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  globalThis.ResizeObserver = originalResizeObserver;
  Element.prototype.scrollIntoView = originalScrollIntoView;
});

describe("QuickAddDraftGroup", () => {
  it("renders resolved entity links outside the interactive command option and preserves editor activation", async () => {
    const productCode = testShortcode("product", "oats");
    const locationCode = testShortcode("location", "pantry");
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(
      lexicalSearch.grouped.queryKey({
        query: "rolled oats",
        entityKinds: ["product"],
        limit: 1,
      }),
      {
        groups: [
          {
            kind: "entity",
            key: productCode,
            primary: {
              id: productCode,
              entityKind: "product",
              title: "Rolled Oats",
              subtitle: null,
              facts: [],
              typeHint: null,
              imageUrl: null,
              matchField: "title",
              matchKind: "lexical",
              matchSnippet: null,
            },
            linkedProduct: null,
          },
        ],
        diagnostics: { returnedCount: 1, totalMs: 1, query: "rolled oats" },
        countsByKind: { product: 1 },
      },
    );
    client.setQueryData(
      lexicalSearch.grouped.queryKey({
        query: "pantry",
        entityKinds: ["location"],
        limit: 1,
      }),
      {
        groups: [
          {
            kind: "entity",
            key: locationCode,
            primary: {
              id: locationCode,
              entityKind: "location",
              title: "Pantry Shelf",
              subtitle: null,
              facts: [],
              typeHint: null,
              imageUrl: null,
              matchField: "title",
              matchKind: "lexical",
              matchSnippet: null,
            },
            linkedProduct: null,
          },
        ],
        diagnostics: { returnedCount: 1, totalMs: 1, query: "pantry" },
        countsByKind: { location: 1 },
      },
    );

    const onOpenEditor = vi.fn();
    const onNavigate = vi.fn();
    const router = createRouter({
      history: createMemoryHistory(),
      routeTree: createRootRoute({
        component: () => (
          <CommandPrimitive>
            <CommandList>
              <QuickAddDraftGroup
                draft={{
                  verb: "add",
                  thing: "rolled oats",
                  amount: { value: 2, unit: "bag" },
                  place: "pantry",
                }}
                onOpenEditor={onOpenEditor}
                onFindWhere={vi.fn()}
                onDropReceipt={vi.fn()}
                onNavigate={onNavigate}
              />
            </CommandList>
          </CommandPrimitive>
        ),
      }),
    });

    const ui = render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    try {
      const option = await screen.findByRole("option");
      expect(option).not.toHaveTextContent(productCode);
      expect(option).not.toHaveTextContent(locationCode);

      const productLink = await screen.findByRole("link", {
        name: /Rolled Oats/u,
      });
      const locationLink = await screen.findByRole("link", {
        name: /Pantry Shelf/u,
      });
      expect(option.contains(productLink)).toBe(false);
      expect(option.contains(locationLink)).toBe(false);

      fireEvent.click(productLink);
      expect(onNavigate).toHaveBeenCalledTimes(1);
      expect(onOpenEditor).not.toHaveBeenCalled();

      fireEvent.click(option);
      expect(onOpenEditor).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
      client.clear();
    }
  });

  it("handles both recount and where drafts with distinct copy and shared inventory search", () => {
    const onFindWhere = vi.fn();
    const { rerender } = render(
      <QueryClientProvider client={new QueryClient()}>
        <CommandPrimitive>
          <CommandList>
            <QuickAddDraftGroup
              draft={{ verb: "recount", term: "rice" }}
              onOpenEditor={vi.fn()}
              onFindWhere={onFindWhere}
              onDropReceipt={vi.fn()}
            />
          </CommandList>
        </CommandPrimitive>
      </QueryClientProvider>,
    );

    expect(
      screen.getByText("Searches Inventory · Space peeks to recount"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("option"));
    expect(onFindWhere).toHaveBeenCalledWith("rice");

    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <CommandPrimitive>
          <CommandList>
            <QuickAddDraftGroup
              draft={{ verb: "where", term: "flour" }}
              onOpenEditor={vi.fn()}
              onFindWhere={onFindWhere}
              onDropReceipt={vi.fn()}
            />
          </CommandList>
        </CommandPrimitive>
      </QueryClientProvider>,
    );

    expect(screen.getByText("Searches Inventory")).toBeVisible();
    fireEvent.click(screen.getByRole("option"));
    expect(onFindWhere).toHaveBeenLastCalledWith("flour");
  });
});

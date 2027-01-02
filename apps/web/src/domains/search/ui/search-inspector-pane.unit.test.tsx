import type {
  SearchInventoryPlacement,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as clipboard from "~/lib/clipboard";

import { SearchInspectorPane } from "./search-inspector-pane";

function makeGroup(seed: string, title: string): SearchResultGroup {
  const id = testShortcode("plant", seed);
  return {
    kind: "entity",
    key: `plant:${id}`,
    primary: {
      id,
      entityKind: "plant",
      title,
      subtitle: null,
      facts: [],
      typeHint: null,
      imageUrl: null,
      matchField: "title",
      matchKind: "exact",
      matchReason: "Exact title match",
      matchTerms: [title],
      matchSnippet: null,
    },
    linkedProduct: null,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SearchInspectorPane clipboard feedback", () => {
  it("ignores a deferred copy that resolves after switching to another result", async () => {
    let resolveCopy!: (copied: boolean) => void;
    vi.spyOn(clipboard, "copyText").mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCopy = resolve;
        }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const first = makeGroup("first-bin", "First Bin");
    const second = makeGroup("second-bin", "Second Bin");

    const { rerender, unmount } = render(
      <QueryClientProvider client={client}>
        <SearchInspectorPane group={first} onSelect={vi.fn()} />
      </QueryClientProvider>,
    );

    try {
      fireEvent.click(
        screen.getByRole("button", { name: `Copy ${first.primary.id}` }),
      );

      rerender(
        <QueryClientProvider client={client}>
          <SearchInspectorPane group={second} onSelect={vi.fn()} />
        </QueryClientProvider>,
      );

      await act(async () => {
        resolveCopy(true);
        await Promise.resolve();
      });

      const copyButton = screen.getByRole("button", {
        name: `Copy ${second.primary.id}`,
      });
      expect(copyButton).toHaveTextContent(second.primary.id);
      expect(copyButton).not.toHaveTextContent("Copied");
    } finally {
      unmount();
      client.clear();
    }
  });

  it("cancels an earlier copy timer when the same button succeeds again", async () => {
    vi.useFakeTimers();
    const copySpy = vi.spyOn(clipboard, "copyText").mockResolvedValue(true);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const item = makeGroup("repeat-bin", "Repeat Bin");
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <SearchInspectorPane group={item} onSelect={vi.fn()} />
      </QueryClientProvider>,
    );

    try {
      const copyButton = screen.getByRole("button", {
        name: `Copy ${item.primary.id}`,
      });

      await act(async () => {
        fireEvent.click(copyButton);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(copySpy).toHaveBeenCalledTimes(1);
      expect(copyButton).toHaveTextContent("Copied");

      act(() => {
        vi.advanceTimersByTime(1000);
      });

      await act(async () => {
        fireEvent.click(copyButton);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(copySpy).toHaveBeenCalledTimes(2);
      expect(copyButton).toHaveTextContent("Copied");

      // 600ms after the second copy (1600ms after the first): first timer must not clear it.
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(copyButton).toHaveTextContent("Copied");

      // After the full 1500ms window from the second copy, feedback clears.
      act(() => {
        vi.advanceTimersByTime(900);
      });
      expect(
        screen.getByRole("button", { name: `Copy ${item.primary.id}` }),
      ).toHaveTextContent(item.primary.id);
    } finally {
      unmount();
      client.clear();
    }
  });
});

describe("SearchInspectorPane product family projection", () => {
  it("renders placements, kit component placements, and matched activity via productFamilyChildren", () => {
    const productId = testShortcode("product", "family-kit");
    const placementId = testShortcode("inventory", "family-bin-1");
    const componentProductId = testShortcode("product", "family-part");
    const componentPlacementId = testShortcode("inventory", "family-bin-2");
    const purchaseId = testShortcode("purchase", "family-order");

    const primaryHit = {
      id: productId,
      entityKind: "product" as const,
      title: "Synthetic Tool Kit",
      subtitle: "Brand Example",
      facts: [],
      typeHint: null,
      imageUrl: null,
      matchField: "title" as const,
      matchKind: "exact" as const,
      matchReason: "Exact title match",
      matchTerms: ["Synthetic"],
      matchSnippet: null,
    };

    const group: SearchResultGroup = {
      kind: "product",
      key: `product:${productId}`,
      primary: primaryHit,
      bestMatch: primaryHit,
      placements: [
        fromPartial<SearchInventoryPlacement>({
          id: placementId,
          locationPath: "Garage / Shelf A",
          placement: "stock",
          fields: {
            amount: {
              result: {
                kind: "live",
                decision: {
                  outcome: { kind: "value", value: { value: 2, unit: "box" } },
                },
              },
            },
          },
        }),
      ],
      componentPlacements: [
        {
          component: {
            id: componentProductId,
            entityKind: "product",
            title: "Synthetic Hex Bit",
            subtitle: null,
            facts: [],
            typeHint: null,
            imageUrl: null,
          },
          componentQuantity: 3,
          placement: fromPartial<SearchInventoryPlacement>({
            id: componentPlacementId,
            locationPath: "Garage / Drawer B",
            placement: "stock",
            fields: {
              amount: {
                result: {
                  kind: "live",
                  decision: {
                    outcome: {
                      kind: "value",
                      value: { value: 1, unit: "each" },
                    },
                  },
                },
              },
            },
          }),
        },
      ],
      matchedActivity: [
        {
          id: purchaseId,
          entityKind: "purchase",
          title: "Synthetic Order Receipt",
          subtitle: null,
          facts: [],
          typeHint: null,
          imageUrl: null,
          matchField: "title",
          matchKind: "prefix",
          matchReason: "Matched receipt note",
          matchTerms: ["Synthetic"],
          matchSnippet: "Contains synthetic tool kit",
        },
      ],
      foldedSiblings: [],
      placementCount: 1,
      componentPlacementCount: 1,
      locationPaths: ["Garage / Shelf A", "Garage / Drawer B"],
    };

    const onSelect = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(["entity-metadata", "inventory"], {
      primary: { entity: "inventory", fields: { fields: [] } },
      dependencies: {},
    });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <SearchInspectorPane group={group} onSelect={onSelect} />
      </QueryClientProvider>,
    );

    try {
      const placementBtn = screen.getByRole("button", {
        name: /Garage \/ Shelf A/,
      });
      expect(placementBtn).toHaveTextContent(placementId);
      fireEvent.click(placementBtn);
      expect(onSelect).toHaveBeenLastCalledWith({
        id: placementId,
        entityKind: "inventory",
        title: "Synthetic Tool Kit",
        subtitle: "Garage / Shelf A",
        facts: ["Garage / Shelf A"],
        typeHint: null,
        imageUrl: null,
      });

      const kitBtn = screen.getByRole("button", {
        name: /Synthetic Hex Bit/,
      });
      expect(kitBtn).toHaveTextContent("3× kit content");
      expect(kitBtn).toHaveTextContent(componentPlacementId);
      fireEvent.click(kitBtn);
      expect(onSelect).toHaveBeenLastCalledWith({
        id: componentPlacementId,
        entityKind: "inventory",
        title: "Synthetic Hex Bit",
        subtitle: "Garage / Drawer B",
        facts: ["Garage / Drawer B"],
        typeHint: null,
        imageUrl: null,
      });

      const activityBtn = screen.getByRole("button", {
        name: /Synthetic Order Receipt/,
      });
      expect(activityBtn).toHaveTextContent("Matched receipt note");
      expect(activityBtn).toHaveTextContent("Contains synthetic tool kit");
      fireEvent.click(activityBtn);
      expect(onSelect).toHaveBeenLastCalledWith(group.matchedActivity[0]);
    } finally {
      unmount();
      client.clear();
    }
  });
});

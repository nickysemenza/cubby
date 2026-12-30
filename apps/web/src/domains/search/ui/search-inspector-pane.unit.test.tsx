import type { SearchResultGroup } from "@cubby/schemas/search";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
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

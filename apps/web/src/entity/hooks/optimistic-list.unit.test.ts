import { describe, expect, it } from "vite-plus/test";

import { removeCachedListItems } from "./optimistic-list";

type Row = { id: string; name: string; acquiredAt: Date | null };

const row = (id: string, name = id): Row => ({ id, name, acquiredAt: null });

describe("removeCachedListItems", () => {
  it("removes matching rows from a raw array", () => {
    expect(removeCachedListItems([row("a"), row("b")], new Set(["a"]))).toEqual(
      [row("b")],
    );
  });

  it("removes rows through infinite envelopes and decrements both totals", () => {
    const cached = {
      pages: [
        {
          items: [row("a"), row("b")],
          count: 5,
          meta: { totalCount: 5, cursor: "next" },
        },
        { data: [row("c")], count: 5, meta: { totalCount: 5 } },
      ],
      pageParams: [0, 1],
    };

    expect(removeCachedListItems(cached, new Set(["b", "c"]))).toEqual({
      pages: [
        {
          items: [row("a")],
          count: 3,
          meta: { totalCount: 3, cursor: "next" },
        },
        { data: [], count: 3, meta: { totalCount: 3 } },
      ],
      pageParams: [0, 1],
    });
  });

  it("keeps count in sync with meta.totalCount on untouched pages of an infinite envelope", () => {
    const cached = {
      pages: [
        {
          items: [row("a"), row("b")],
          count: 3,
          meta: { totalCount: 3, cursor: "next" },
        },
        { data: [row("c")], count: 3, meta: { totalCount: 3 } },
      ],
      pageParams: [0, 1],
    };

    expect(removeCachedListItems(cached, new Set(["c"]))).toEqual({
      pages: [
        {
          items: [row("a"), row("b")],
          count: 2,
          meta: { totalCount: 2, cursor: "next" },
        },
        { data: [], count: 2, meta: { totalCount: 2 } },
      ],
      pageParams: [0, 1],
    });
  });

  it("hands back non-list cache entries untouched", () => {
    const detail = row("a");
    expect(removeCachedListItems(detail, new Set(["a"]))).toBe(detail);
    expect(removeCachedListItems(undefined, new Set(["a"]))).toBeUndefined();
    expect(removeCachedListItems(null, new Set(["a"]))).toBeNull();
  });

  it("preserves identity when no row matches and safely ignores unrelated arrays", () => {
    const list = { items: [row("a")], count: 1 };
    const infinite = { pages: [list], pageParams: [0] };
    expect(removeCachedListItems(list, new Set(["zzz"]))).toBe(list);
    expect(removeCachedListItems(infinite, new Set(["zzz"]))).toBe(infinite);
    expect(removeCachedListItems([null, "text"], new Set(["a"]))).toEqual([
      null,
      "text",
    ]);
  });
});

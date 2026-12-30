import { describe, expect, it } from "vite-plus/test";

import { expenseFilters } from "./16-expense/filters";
import {
  buildFiltersFromManifest,
  compileFilterCodec,
  decodeFilters,
  encodeFilters,
  summarizeListState,
  type FilterSpecCore,
} from "./list-filters";
import { FILTER_ANY, FILTER_NONE } from "../filter-sentinel-fields";

describe("Expense text filter persistence", () => {
  it.each([
    "__exact__",
    "__subtree__",
    "__not__:literal",
    "__not__:one,two\\three",
  ])("preserves the literal search %s in a saved URL", (value) => {
    const searchDescriptor = expenseFilters.descriptors.find(
      (descriptor) => descriptor.columnId === "name",
    );
    if (searchDescriptor?.kind !== "text") {
      throw new Error("Expected the Expense name filter to be a text filter");
    }
    const descriptors = [searchDescriptor];
    const codec = compileFilterCodec(descriptors);
    const encoded = codec.encode((columnId) =>
      columnId === "name" ? value : undefined,
    );
    const query = new URLSearchParams();
    for (const [key, param] of Object.entries(encoded)) {
      if (param !== undefined) query.set(key, param);
    }
    const restored = codec.decode(
      Object.fromEntries(new URLSearchParams(query.toString())),
    );

    expect(restored).toEqual([{ id: "name", value }]);
    expect(
      buildFiltersFromManifest(
        descriptors,
        (columnId) => restored.find((filter) => filter.id === columnId)?.value,
      ),
    ).toEqual({ search: value });
  });
});

describe("folded subtree controls", () => {
  it("keeps a companion with a legacy URL key out of independent filter state", () => {
    const specs = [
      { columnId: "category", kind: "multiselect", subtree: "toggle" },
      { columnId: "toggle", kind: "boolean", urlKey: "legacyToggle" },
    ] satisfies FilterSpecCore[];
    const codec = compileFilterCodec(specs);
    const search = {
      category: "forest",
      toggle: "false",
      legacyToggle: "true",
    };
    const decoded = codec.decode(search);
    expect(decoded).toHaveLength(1);
    expect(decodeFilters(specs, search)).toEqual(decoded);
    const get = (columnId: string) =>
      columnId === "toggle"
        ? "true"
        : decoded.find(({ id }) => id === columnId)?.value;
    expect(encodeFilters(specs, get)).toEqual({
      category: "forest",
      toggle: "false",
    });
    expect(codec.encode(get)).toEqual(encodeFilters(specs, get));
    expect(
      buildFiltersFromManifest(
        specs,
        (columnId) => decoded.find(({ id }) => id === columnId)?.value,
      ),
    ).toEqual({ category: ["forest"], toggle: false });
  });
});

describe("nullable filter summaries", () => {
  const spec = {
    columnId: "category",
    kind: "multiselect",
    nullable: { field: "categoryPresence", label: "category" },
  } satisfies FilterSpecCore;

  it("omits picks covered by Any value and hides an unconstrained include", () => {
    expect(
      summarizeListState([spec], { category: `forest,${FILTER_ANY}` }),
    ).toContain("Has category");
    expect(
      summarizeListState([spec], { category: `forest,${FILTER_ANY}` }),
    ).not.toContain("forest");
    expect(
      summarizeListState([spec], {
        category: `forest,${FILTER_ANY},${FILTER_NONE}`,
      }),
    ).toBeUndefined();
  });
});

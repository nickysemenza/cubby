import { describe, expect, it } from "vite-plus/test";

import { expenseFilters } from "./16-expense/filters";
import {
  decodeFilterLiteral,
  encodeFilterLiteral,
  FILTER_ALL,
  FILTER_ANY,
  FILTER_EXACT,
  FILTER_LITERAL_PREFIX,
  FILTER_NONE,
  FILTER_NOT_PREFIX,
  FILTER_SUBTREE,
} from "../filter-sentinel-fields";
import {
  buildFiltersFromManifest,
  compileFilterCodec,
  decodeFilters,
  encodeFilters,
  multiSelectFilterFn,
  sectionExclusion,
  summarizeListState,
  type FilterSpecCore,
} from "./list-filters";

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
    if (
      !searchDescriptor ||
      !("kind" in searchDescriptor) ||
      searchDescriptor.kind !== "text"
    ) {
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

describe("literal tag values colliding with filter control sentinels", () => {
  const tagSpec = {
    columnId: "tags",
    field: "tagFilters",
    kind: "multiselect",
    nullable: { field: "tagsPresenceFilter", label: "tags" },
    match: { field: "tagsMatch" },
    exclude: { field: "tagsExclude" },
  } satisfies FilterSpecCore;

  it.each([
    "__not__:blue",
    FILTER_ANY,
    FILTER_NONE,
    FILTER_ALL,
    FILTER_EXACT,
    FILTER_SUBTREE,
    `${FILTER_LITERAL_PREFIX}nested`,
  ])(
    "round-trips literal tag %s on include and exclude sides without colliding with sentinels",
    (rawTag) => {
      const encoded = encodeFilterLiteral(rawTag);
      expect(encoded.startsWith(FILTER_LITERAL_PREFIX)).toBe(true);
      expect(decodeFilterLiteral(encoded)).toBe(rawTag);

      // Include side: URL round-trip + manifest query patch.
      const codec = compileFilterCodec([tagSpec]);
      const incParams = codec.encode((id) =>
        id === "tags" ? [encoded] : undefined,
      );
      const incRestored = codec.decode(incParams);
      expect(incRestored).toEqual([{ id: "tags", value: [encoded] }]);
      expect(
        buildFiltersFromManifest(
          [tagSpec],
          (id) => incRestored.find((f) => f.id === id)?.value,
        ),
      ).toEqual({ tagFilters: [rawTag] });

      // Exclude side: URL round-trip + manifest query patch.
      const excludedToken = `${FILTER_NOT_PREFIX}${encoded}`;
      const excParams = codec.encode((id) =>
        id === "tags" ? [excludedToken] : undefined,
      );
      const excRestored = codec.decode(excParams);
      expect(excRestored).toEqual([{ id: "tags", value: [excludedToken] }]);
      const expectedExcludeWire =
        rawTag === FILTER_NONE || rawTag.startsWith(FILTER_LITERAL_PREFIX)
          ? encodeFilterLiteral(rawTag)
          : rawTag;
      expect(
        buildFiltersFromManifest(
          [tagSpec],
          (id) => excRestored.find((f) => f.id === id)?.value,
        ),
      ).toEqual({ tagsExclude: [expectedExcludeWire] });

      // Client-side multiselect predicate matches the literal tag, not empty cells.
      const rowOf = (val: string | null) => ({ getValue: () => val });
      expect(multiSelectFilterFn(rowOf(rawTag), "tags", [encoded])).toBe(true);
      expect(multiSelectFilterFn(rowOf(null), "tags", [encoded])).toBe(false);
      expect(multiSelectFilterFn(rowOf(rawTag), "tags", [excludedToken])).toBe(
        false,
      );
      expect(multiSelectFilterFn(rowOf(null), "tags", [excludedToken])).toBe(
        true,
      );

      // Human-readable summary shows the raw tag text without the escape prefix.
      expect(summarizeListState([tagSpec], incParams)).toContain(rawTag);
    },
  );

  it("preserves legacy control sentinels and ordinary tags unchanged", () => {
    expect(encodeFilterLiteral("winter")).toBe("winter");
    expect(decodeFilterLiteral("winter")).toBe("winter");

    const codec = compileFilterCodec([tagSpec]);
    const legacy = codec.decode({
      tags: `winter,${FILTER_ALL}`,
      tagsExclude: `blue,${FILTER_NONE}`,
    });
    expect(
      buildFiltersFromManifest(
        [tagSpec],
        (id) => legacy.find((f) => f.id === id)?.value,
      ),
    ).toEqual({
      tagFilters: ["winter"],
      tagsMatch: "all",
      tagsExclude: ["blue", FILTER_NONE],
    });

    // Hiding a group section whose key is a literal sentinel tag encodes it.
    const hidden = sectionExclusion(tagSpec, { key: "__not__:blue" }, []);
    expect(hidden).toEqual({
      values: [`${FILTER_NOT_PREFIX}${FILTER_LITERAL_PREFIX}__not__:blue`],
      reason: null,
    });
  });
});

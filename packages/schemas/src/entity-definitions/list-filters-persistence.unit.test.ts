import { describe, expect, it } from "vite-plus/test";

import { expenseFilters } from "./16-expense/filters";
import { buildFiltersFromManifest, compileFilterCodec } from "./list-filters";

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

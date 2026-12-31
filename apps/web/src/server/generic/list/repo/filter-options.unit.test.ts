import { drizzle } from "drizzle-orm/node-postgres";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { Database } from "~/server/db";
import { createDatabase } from "~/server/db/database-runtime";
import * as plugins from "~/server/entity-kernel/plugins";
import * as displayImage from "~/server/entity-kernel/repo/entity-display-image";
import * as scaffoldLoader from "~/server/entity-kernel/scaffold-loader";

import { getFilterOptions } from "./filter-options";

function createRowReturningDb(rowsByCall: Array<Array<unknown[]>>): {
  db: Database;
  queries: string[];
} {
  const queries: string[] = [];
  let callIndex = 0;
  const fakePool = {
    query: async (config: { text: string; rowMode?: string }) => {
      queries.push(config.text);
      const rows = rowsByCall[callIndex++] ?? [];
      return { rows, rowCount: rows.length };
    },
  };
  const client = drizzle({ client: fakePool as never });
  const db = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));
  return { db, queries };
}

afterEach(() => vi.restoreAllMocks());

describe("getFilterOptions lookahead slicing and empty-page guards", () => {
  it("slices the +1 lookahead row before resolveEntityDisplayImages and skips on empty results", async () => {
    vi.spyOn(scaffoldLoader, "loadKernelScaffold").mockResolvedValue(undefined);
    const resolveImages = vi
      .spyOn(displayImage, "resolveEntityDisplayImages")
      .mockResolvedValue(new Map());

    // Selection order in loadEntityRows: details, entityId, id, label, count, kind, emoji
    const { db } = createRowReturningDb([
      [
        [null, "uuid-1", "VEN-4K7M", "Synthetic Alpha", null, null, null],
        [null, "uuid-2", "VEN-8R2T", "Synthetic Beta", null, null, null],
        [null, "uuid-3", "VEN-9P3Q", "Lookahead Gamma", null, null, null],
      ],
    ]);

    const result = await getFilterOptions(db, {
      source: "entity",
      entity: "vendor",
      search: "",
      limit: 2,
      selectedIds: [],
      include: ["logo"],
    });

    expect(result.nextCursor).toBe("2");
    expect(result.items.map((item) => item.id)).toEqual([
      "VEN-4K7M",
      "VEN-8R2T",
    ]);
    // Only the 2 visible rows reach resolveEntityDisplayImages (not the lookahead row).
    expect(resolveImages).toHaveBeenCalledOnce();
    expect(resolveImages.mock.calls[0]?.[1]).toEqual([
      { entityKind: "vendor", entityId: "uuid-1" },
      { entityKind: "vendor", entityId: "uuid-2" },
    ]);

    resolveImages.mockClear();
    const empty = createRowReturningDb([[]]);
    const emptyResult = await getFilterOptions(empty.db, {
      source: "entity",
      entity: "vendor",
      search: "missing",
      limit: 2,
      selectedIds: [],
      include: ["logo"],
    });
    expect(emptyResult).toEqual({ items: [], nextCursor: null });
    expect(resolveImages).not.toHaveBeenCalled();
  });

  it("slices the +1 lookahead row before locationWithInventory decoration and skips on empty results", async () => {
    vi.spyOn(scaffoldLoader, "loadKernelScaffold").mockResolvedValue(undefined);
    const loadAncestors = vi.fn(
      async (_db: unknown, _ids: readonly string[]) => new Map(),
    );
    vi.spyOn(plugins, "loadLocationTreeHooks").mockResolvedValue({
      loadLocationAncestors: loadAncestors,
    });

    // Selection order in loadRows: id, label, details, internalId
    const { db } = createRowReturningDb([
      [
        ["LOC-4K7M", "Pantry", null, "00000000-0000-4000-8000-000000000001"],
        ["LOC-8R2T", "Shelf", null, "00000000-0000-4000-8000-000000000002"],
        ["LOC-9P3Q", "Lookahead", null, "00000000-0000-4000-8000-000000000003"],
      ],
    ]);

    const result = await getFilterOptions(db, {
      source: "kind",
      kind: "locationWithInventory",
      search: "",
      limit: 2,
      selectedIds: [],
    });

    expect(result.nextCursor).toBe("2");
    expect(result.items.map((item) => item.id)).toEqual([
      "LOC-4K7M",
      "LOC-8R2T",
    ]);
    expect(loadAncestors).toHaveBeenCalledOnce();
    expect(loadAncestors.mock.calls[0]?.[1]).toEqual([
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
    ]);

    loadAncestors.mockClear();
    const empty = createRowReturningDb([[]]);
    const emptyResult = await getFilterOptions(empty.db, {
      source: "kind",
      kind: "locationWithInventory",
      search: "missing",
      limit: 2,
      selectedIds: [],
    });
    expect(emptyResult).toEqual({ items: [], nextCursor: null });
    expect(loadAncestors).not.toHaveBeenCalled();
  });
});

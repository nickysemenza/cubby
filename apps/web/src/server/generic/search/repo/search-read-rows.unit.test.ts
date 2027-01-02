import { describe, expect, it, vi } from "vite-plus/test";

import { vendor } from "~/server/db/schema";
import { searchReadRows } from "~/server/generic/search/repo/search-read-rows";

describe("searchReadRows", () => {
  it("applies where, optional limit, and maps rows into SearchableEntityText", async () => {
    const limitMock = vi.fn(async (n: number) => [
      { id: "id-1", name: `Limited ${n}` },
    ]);
    const whereMock = vi.fn(() => {
      const promise = Promise.resolve([
        { id: "id-1", name: "Acme" },
        { id: "id-2", name: "Beta" },
      ]);
      return Object.assign(promise, { limit: limitMock });
    });

    const unbounded = await searchReadRows({
      entity: "vendor",
      table: vendor,
      query: { where: whereMock },
      toEmbeddingText: (row) => row.name.toUpperCase(),
    });
    expect(unbounded).toEqual([
      { entityKind: "vendor", entityId: "id-1", embeddingText: "ACME" },
      { entityKind: "vendor", entityId: "id-2", embeddingText: "BETA" },
    ]);
    expect(limitMock).not.toHaveBeenCalled();

    const limited = await searchReadRows({
      entity: "vendor",
      table: vendor,
      query: { where: whereMock },
      options: {
        ids: ["00000000-0000-4000-8000-000000000001"],
        limit: 1,
      },
      toEmbeddingText: (row) => row.name,
    });
    expect(limitMock).toHaveBeenCalledWith(1);
    expect(limited).toEqual([
      { entityKind: "vendor", entityId: "id-1", embeddingText: "Limited 1" },
    ]);
  });
});

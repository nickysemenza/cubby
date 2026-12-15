import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vite-plus/test";

import type { Database } from "~/server/db";
import { createDatabase } from "~/server/db/database-runtime";
import * as assignmentRead from "~/server/generic/derived/repo/assignment-read";
import * as derivedRead from "~/server/generic/derived/repo/read";

import { withPageFields } from "./page-fields";
import type { ReadDemand } from "./read-demand";

function createQueryCountingDb(): {
  db: Database;
  queries: string[];
} {
  const queries: string[] = [];
  const fakePool = {
    query: async (config: { text: string }) => {
      queries.push(config.text);
      return { rows: [], rowCount: 0 };
    },
  };
  const client = drizzle({ client: fakePool as never });
  const db = createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));
  return { db, queries };
}

describe("withPageFields", () => {
  it("skips assignment and stored-derived loaders when demand has empty lists", async () => {
    const { db, queries } = createQueryCountingDb();
    const assignmentSpy = vi.spyOn(
      assignmentRead,
      "loadCurrentAssignmentFacts",
    );
    const storedSpy = vi.spyOn(derivedRead, "loadStoredDerived");

    const demand: ReadDemand = {
      projection: ["name"],
      envelope: ["name"],
      facts: {
        stored: [],
        assignments: [],
      },
    };
    const rows = [
      { id: "uuid-1", shortcode: "PRD-4K7M", name: "Synthetic item" },
      { id: "uuid-2", shortcode: "PRD-8R2T", name: "Synthetic item 2" },
    ];
    const result = await withPageFields(
      db,
      "product",
      rows,
      () => rows.map((row) => ({ id: row.shortcode, name: row.name })),
      { demand },
    );

    expect(assignmentSpy).not.toHaveBeenCalled();
    expect(storedSpy).not.toHaveBeenCalled();
    expect(queries).toHaveLength(0);
    expect(result.data).toEqual([
      { id: "PRD-4K7M", name: "Synthetic item" },
      { id: "PRD-8R2T", name: "Synthetic item 2" },
    ]);
    expect(result.fieldReads.get("PRD-4K7M")?.raw).toMatchObject({
      id: "uuid-1",
      shortcode: "PRD-4K7M",
      name: "Synthetic item",
    });
    expect(result.fieldReads.get("PRD-4K7M")?.covered).toEqual(["name"]);

    assignmentSpy.mockRestore();
    storedSpy.mockRestore();
  });

  it("still validates malformed rows missing id or shortcode", async () => {
    const { db } = createQueryCountingDb();
    await expect(
      withPageFields(db, "product", [{ id: 123 }], () => [], {
        demand: { projection: ["name"], envelope: [], facts: null },
      }),
    ).rejects.toThrow(/Invalid input|expected string/i);
  });
});

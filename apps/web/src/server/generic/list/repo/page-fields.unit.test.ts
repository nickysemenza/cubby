import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vite-plus/test";

import { shipmentRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.shipment.gen";
import type { Database } from "~/server/db";
import { createDatabase } from "~/server/db/database-runtime";
import * as assignmentRead from "~/server/generic/derived/repo/assignment-read";
import * as derivedRead from "~/server/generic/derived/repo/read";

import { listReadPlan, selectedListProjection } from "./list-projection";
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

  it("shares resolved reference shortcodes from listReadPlan with loadCurrentAssignmentFacts without querying Entity", async () => {
    const purUuid = "11111111-1111-4111-8111-111111111111";
    const venUuid = "22222222-2222-4222-8222-222222222222";
    const deletedVenUuid = "33333333-3333-4333-8333-333333333333";

    type ShipmentRow = {
      id: string;
      shortcode: string;
      purchaseId: string | null;
      carrierId: string | null;
    };

    const plan = listReadPlan<ShipmentRow>(shipmentRepositoryReadSchema, {
      references: {
        purchaseId: { kind: "lookup", missing: "null", includeDeleted: true },
        carrierId: { kind: "lookup", missing: "null", includeDeleted: false },
      },
    });
    const projection = selectedListProjection(shipmentRepositoryReadSchema, [
      "purchaseId",
      "carrierId",
    ]);

    const queries: string[] = [];
    const fakePool = {
      query: async (config: { text: string; values?: unknown[] }) => {
        queries.push(config.text);
        if (config.text.includes('FROM "Entity"')) {
          return {
            rows: [{ id: deletedVenUuid, shortcode: "VEN-9X9Z" }],
            rowCount: 1,
          };
        }
        const branches = config.text.split(" UNION ALL ");
        const out = branches.flatMap((branch, bucket) => {
          if (branch.includes('FROM "Purchase"')) {
            return [
              {
                bucket,
                id: purUuid,
                shortcode: "PUR-4K7M",
                name: null,
                emoji: null,
              },
            ];
          }
          if (branch.includes('FROM "Vendor"')) {
            return [
              {
                bucket,
                id: venUuid,
                shortcode: "VEN-4K7M",
                name: null,
                emoji: null,
              },
            ];
          }
          return [];
        });
        return { rows: out, rowCount: out.length };
      },
    };
    const client = drizzle({ client: fakePool as never });
    const db = createDatabase(() => ({
      client,
      withConnection: (fn) => fn(client),
    }));

    const demand: ReadDemand = {
      projection,
      envelope: ["purchaseId", "carrierId"],
      facts: {
        stored: [],
        assignments: ["purchaseId", "carrierId"],
      },
    };

    // 1. All references resolved by lookupReferenceBuckets -> 0 queries to "Entity".
    const liveRows: ShipmentRow[] = [
      {
        id: "44444444-4444-4444-8444-444444444444",
        shortcode: "SHIP-4K7M",
        purchaseId: purUuid,
        carrierId: venUuid,
      },
    ];
    const liveResult = await withPageFields(
      db,
      "shipment",
      liveRows,
      () => plan.read(db, liveRows, projection),
      { demand, physicalColumns: "all" },
    );
    expect(queries.filter((q) => q.includes('FROM "Entity"'))).toHaveLength(0);
    expect(queries).toHaveLength(1);
    expect(liveResult.fieldReads.get("SHIP-4K7M")?.raw).toMatchObject({
      purchaseId: "PUR-4K7M",
      carrierId: "VEN-4K7M",
    });

    // 2. Soft-deleted carrier omitted by lookupReferenceBuckets -> falls back to "Entity" only for that UUID.
    queries.length = 0;
    const withDeletedRef: ShipmentRow[] = [
      {
        id: "55555555-5555-4555-8555-555555555555",
        shortcode: "SHIP-8R2T",
        purchaseId: purUuid,
        carrierId: deletedVenUuid,
      },
    ];
    const fallbackResult = await withPageFields(
      db,
      "shipment",
      withDeletedRef,
      () => plan.read(db, withDeletedRef, projection),
      { demand, physicalColumns: "all" },
    );
    expect(queries.filter((q) => q.includes('FROM "Entity"'))).toHaveLength(1);
    expect(fallbackResult.fieldReads.get("SHIP-8R2T")?.raw).toMatchObject({
      purchaseId: "PUR-4K7M",
      carrierId: "VEN-9X9Z",
    });
  });
});

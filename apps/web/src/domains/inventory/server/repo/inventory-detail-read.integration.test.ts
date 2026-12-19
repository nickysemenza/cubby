import { Pool } from "pg";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { observePgPoolAndClientQueries } from "~/server/db/db-pg-tracing";
import { getDb } from "~/server/db/helpers/core";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { requireActor } from "~/server/http/request-context";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { inventoryScaffold } from "./crud";

describe("inventoryScaffold read hydration", () => {
  const ctx = withTestDb();

  it("avoids duplicate InventoryEntry/product list queries on detail scope while keeping list scope intact", async () => {
    const req = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const product = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Inventory Hydrate Widget" }),
      req.actorContext,
    );
    const { item: location } = await executeEntityAs(req, "create", {
      entity: "location",
      data: { name: "Hydrate Pantry", type: "room", aliases: [] },
    });
    const { item: entry } = await executeEntityAs(req, "create", {
      entity: "inventory",
      data: {
        productId: product.id,
        locationId: location.id,
        ownerLedgerPartyId: null,
        amount: { value: 2, unit: "each" },
      },
    });

    // Warm lazy loaders before recording SQL.
    await executeEntityAs(req, "get", {
      entity: "inventory",
      id: entry.id,
      missing: "null",
    });

    const detailStatements: string[] = [];
    // The write guard belongs to the entire worker. Observe only this
    // fixture's pool and restore both entry points after the detail read.
    const db = getDb(ctx.db);
    if (!("$client" in db) || !(db.$client instanceof Pool))
      throw new Error("Inventory query observation requires a pool");
    const pool = db.$client;
    const { query, connect } = pool;
    observePgPoolAndClientQueries(pool, (sqlText) => {
      detailStatements.push(sqlText);
    });
    let detailItem;
    try {
      detailItem = (
        await executeEntityAs(req, "get", {
          entity: "inventory",
          id: entry.id,
          missing: "null",
        })
      ).item;
    } finally {
      pool.query = query;
      pool.connect = connect;
    }

    expect(detailItem?.id).toBe(entry.id);
    expect(detailItem?.location.id).toBe(location.id);
    expect(detailItem?.location.name).toBe("Hydrate Pantry");
    expect(detailItem?.product.id).toBe(product.id);
    expect(detailItem?.product.name).toBe("Inventory Hydrate Widget");

    // Relational `InventoryEntry` lateral join (`relations.inventory.full`)
    // should run ONCE — never twice with `relations.inventory.list` — and
    // detail scope must not run `loadStoredDerived("product", ..., ["price"])`.
    const relationalInventoryQueries = detailStatements.filter(
      (stmt) =>
        stmt.includes('from "InventoryEntry"') &&
        stmt.includes("left join lateral"),
    );
    expect(relationalInventoryQueries).toHaveLength(1);
    const productStoredPriceQueries = detailStatements.filter(
      (stmt) =>
        stmt.includes('"DerivedDirtyTarget"') && stmt.includes("product"),
    );
    expect(productStoredPriceQueries).toHaveLength(0);

    // List scope still populates list-shaped product and location cleanly.
    const listPage = await inventoryScaffold.read(ctx.db, {
      filters: { ids: [entry.id] },
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 10 },
      readIntent: "page",
    });
    expect(listPage.data).toHaveLength(1);
    expect(listPage.data[0]?.location).toMatchObject({
      id: location.id,
      name: "Hydrate Pantry",
    });
    expect(listPage.data[0]?.product).toMatchObject({
      id: product.id,
      name: "Inventory Hydrate Widget",
    });
  });
});

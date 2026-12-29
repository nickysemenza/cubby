import { testUserId } from "@cubby/schemas/testing";
import { and, eq } from "drizzle-orm";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { scanAtLocation } from "~/domains/inventory/server/service/scan-into-location.service";
import { databaseForTransaction, getDb } from "~/server/db/helpers/core";
import { auditLog, inventoryEntry } from "~/server/db/schema";
import { findPgError } from "~/server/errors/db-errors";
import {
  createLocationFixture,
  createProductFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { insertInventoryEntry } from "./crud";
import { getProductStockRows, markInventoryEntryVerified } from "./scan";

describe("scan write integrity", () => {
  const ctx = withTestDb();
  const fixture = async () => {
    const product = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Scan fixture product" }),
      ctx.actor,
    );
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Scan fixture shelf" }),
      ctx.actor,
    );
    const input = {
      productId: product.entityId,
      locationId: shelf.entityId,
      amount: { value: 1, unit: "each" },
    };
    return { input, product, shelf };
  };

  it("rolls back the entry when the audit actor fails the foreign key", async () => {
    const { input } = await fixture();
    const outcome = await insertInventoryEntry(ctx.db, input, {
      ...ctx.actor,
      userId: testUserId("missing-scan-audit-actor"),
    }).catch((error: unknown) => error);

    expect(findPgError(outcome)).toMatchObject({
      code: "23503",
      constraint: "AuditLog_userId_user_id_fk",
    });
    expect(await getProductStockRows(ctx.db, input.productId)).toHaveLength(0);
    await insertInventoryEntry(ctx.db, input, ctx.actor);
    expect(await getProductStockRows(ctx.db, input.productId)).toHaveLength(1);
  });

  it("refuses to stamp or audit an entry moved away from the observed shelf", async () => {
    const { input } = await fixture();
    const created = await insertInventoryEntry(ctx.db, input, ctx.actor);
    const [observed] = await getProductStockRows(ctx.db, input.productId);
    const newShelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Scan fixture new shelf" }),
      ctx.actor,
    );
    if (!observed) throw new Error("Missing scan fixture stock");
    const db = getDb(ctx.db);
    await db
      .update(inventoryEntry)
      .set({ locationId: newShelf.entityId })
      .where(eq(inventoryEntry.id, created.id));

    expect(
      await markInventoryEntryVerified(
        ctx.db,
        observed,
        input.productId,
        ctx.actor,
      ),
    ).toBe(false);
    const updates = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(eq(auditLog.entityId, created.id), eq(auditLog.action, "update")),
      );
    expect(updates).toEqual([]);
  });

  it("confirms stock added under an explicit owner before the scan can create a row", async () => {
    const { input, product, shelf } = await fixture();
    const noExternalLookup = async () => {
      throw new Error("Unexpected external product lookup");
    };
    const { loser } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        getDb(ctx.db).transaction(async (tx) => {
          const created = await insertInventoryEntry(
            databaseForTransaction(tx),
            {
              ...input,
              ownershipMode: "explicit",
              ownerLedgerPartyId: null,
            },
            ctx.actor,
          );
          markWinnerReady();
          await releaseSignal;
          return created;
        }),
      loser: () =>
        scanAtLocation(
          ctx.db,
          { findFood: noExternalLookup },
          { lookup: noExternalLookup, lookupBatch: noExternalLookup },
          {
            locationId: shelf.id,
            code: { kind: "product", value: product.id },
          },
          ctx.actor,
        ),
    });
    expect(loser.outcome).toBe("confirmed");
    expect(await getProductStockRows(ctx.db, input.productId)).toHaveLength(1);
  });
});

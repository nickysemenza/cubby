import { sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { mergeVendors } from "~/domains/vendor/server/repo/vendor";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { expense, purchase } from "~/server/db/schema";
import { insertPayloadsWithIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  runLatestUndoableMerge,
  runUndoMerge,
} from "~/server/generic/merge/operations/merge-undo.server";

describe("write recorder: large merges", () => {
  const ctx = withTestDb();

  it("merges and fully undoes a Store with 1,000 Purchases", async () => {
    const PURCHASE_COUNT = 1_000;

    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Mega Store Keeper",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Mega Store Loser",
      website: "https://mega-loser.example",
    });

    await withTransaction(ctx.db, async (tx) => {
      await tx.execute(
        sql`SELECT set_config('cubby.derived_capture', ${"off"}, true)`,
      );
      const purchaseBatch = Array.from({ length: PURCHASE_COUNT }, (_, i) => ({
        vendorId: loser.entityId,
        date: "2026-08-15",
        orderId: `SYN-MEGA-${String(i).padStart(4, "0")}`,
        statedTotal: BigInt(1000 + i),
        notes: `Synthetic order ${i}`,
      }));
      const insertedPurchases = await insertPayloadsWithIdentities(
        tx,
        purchase,
        "purchase",
        purchaseBatch,
      );
      const expenseBatch = insertedPurchases.map((p, i) => ({
        purchaseId: p.id,
        name: `Synthetic item ${i}`,
        cost: BigInt(1000 + i),
        date: "2026-08-15",
        costType: "materials" as const,
        trade: "other" as const,
        lineKind: "principal" as const,
      }));
      await insertPayloadsWithIdentities(tx, expense, "expense", expenseBatch);
    });

    const merged = await mergeVendors(
      ctx.db,
      { keepId: keeper.output.id, mergeIds: [loser.output.id] },
      ctx.actor,
    );
    expect(merged.mergeSummary.purchasesRepointed).toBe(PURCHASE_COUNT);

    const inspection = await runLatestUndoableMerge(ctx.db, {
      id: keeper.output.id,
    });
    expect(inspection.status).toBe("undoable");
    const receiptId =
      inspection.status === "undoable" ? inspection.receiptId : "";
    const undone = await runUndoMerge(
      ctx.db,
      { id: keeper.output.id, receiptId },
      ctx.actor,
    );
    expect(undone.status).toBe("undone");

    const { rows: restoredCount } = await getDb(ctx.db).execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM "Purchase" WHERE "vendorId" = ${loser.entityId}::uuid AND "deletedAt" IS NULL`,
    );
    expect(Number(restoredCount[0]?.n)).toBe(PURCHASE_COUNT);
  });
});

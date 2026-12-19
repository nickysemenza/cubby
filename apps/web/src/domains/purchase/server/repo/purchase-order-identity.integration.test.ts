import { parseEntityId } from "@cubby/schemas/identifiers";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createPurchaseEventRecord,
  createPurchaseEventRecords,
  updatePurchaseEventRecords,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  assertPurchaseVendorOrderIdentity,
  updatePurchaseRowWithOrderIdentity,
} from "~/domains/purchase/server/repo/purchase-order-identity";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import type { Database } from "~/server/db/database";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { purchase } from "~/server/db/schema";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  findPgError,
  isIntegrityViolation,
  isPgDeadlock,
  isUniqueViolation,
  PURCHASE_ORDER_IDENTITY_CONSTRAINT,
  translateDatabaseError,
} from "~/server/errors/db-errors";
import { repointEdge } from "~/server/generic/merge/repo/core";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

async function dropOrderIdentityTriggerAndFunctions(
  db: Database,
): Promise<void> {
  await getDb(db).execute(
    sql.raw(`
      DROP TRIGGER IF EXISTS "Purchase_vendor_order_identity" ON "Purchase";
      DROP FUNCTION IF EXISTS cubby_guard_purchase_order_identity();
      DROP FUNCTION IF EXISTS cubby_normalized_order_id(text);
    `),
  );
}

async function countTriggerAndFunctions(db: Database): Promise<{
  triggers: number;
  functions: number;
}> {
  const [trigRes, fnRes] = await Promise.all([
    getDb(db).execute<{ count: number }>(sql`
      SELECT count(*)::int AS count
      FROM pg_trigger
      WHERE tgname = 'Purchase_vendor_order_identity'
        AND NOT tgisinternal
    `),
    getDb(db).execute<{ count: number }>(sql`
      SELECT count(*)::int AS count
      FROM pg_proc
      WHERE proname IN (
        'cubby_guard_purchase_order_identity',
        'cubby_normalized_order_id'
      )
    `),
  ]);
  return {
    triggers: trigRes.rows[0]?.count ?? 0,
    functions: fnRes.rows[0]?.count ?? 0,
  };
}

function createBarrier(parties: number) {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived >= parties) {
      release();
    }
    await gate;
  };
}

function expectOrderIdentityViolation(error: unknown): void {
  expect(isUniqueViolation(error, PURCHASE_ORDER_IDENTITY_CONSTRAINT)).toBe(
    true,
  );
  expect(isIntegrityViolation(error)).toBe(true);
  expect(translateDatabaseError(error)).toMatchObject({
    code: "CONFLICT",
    reason: "ORDER_IDENTITY_CANDIDATE",
  });
}

describe.each([
  { mode: "C2e-1 trigger active", dropLegacyTrigger: false },
  { mode: "C2e-2 trigger and functions dropped", dropLegacyTrigger: true },
])(
  "App-owned Purchase vendor+order identity guard ($mode)",
  ({ dropLegacyTrigger }) => {
    const ctx = withTestDb();

    async function setupMode() {
      if (dropLegacyTrigger) {
        await dropOrderIdentityTriggerAndFunctions(ctx.db);
      }
      expect(await countTriggerAndFunctions(ctx.db)).toEqual(
        dropLegacyTrigger
          ? { triggers: 0, functions: 0 }
          : { triggers: 1, functions: 2 },
      );
    }

    async function seedVendor(name: string) {
      return insertWithShortcode(ctx.db, "vendor", { name });
    }

    const livePurchaseRows = (vendorId: string) =>
      getDb(ctx.db)
        .select({
          id: purchase.id,
          vendorId: purchase.vendorId,
          orderId: purchase.orderId,
        })
        .from(purchase)
        .where(
          and(
            eq(purchase.vendorId, parseEntityId("vendor", vendorId)),
            isNull(purchase.deletedAt),
          ),
        );

    it("rejects equivalent normalized order IDs on insert, update, and vendor move and rolls back cleanly", async () => {
      await setupMode();
      const vendorA = await seedVendor("Synthetic Hardware A");
      const vendorB = await seedVendor("Synthetic Hardware B");

      const first = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId: vendorA.id,
          orderId: "Order #12345",
        },
        ctx.actor,
      );
      expect(first.orderId).toBe("Order #12345");

      // 1. Insert equivalent label/case variant for the same Vendor -> rejected & rolled back.
      let insertErr: unknown;
      try {
        await createPurchaseEventRecord(
          ctx.db,
          "purchase",
          {
            vendorId: vendorA.id,
            orderId: "order no: 12345",
          },
          ctx.actor,
        );
      } catch (error) {
        insertErr = error;
      }
      expectOrderIdentityViolation(insertErr);
      expect(await livePurchaseRows(vendorA.id)).toHaveLength(1);

      // 2. Unicode/ICU case-folding variant (`ß` -> `SS`, accented chars, NBSP/ZW spaces).
      await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId: vendorA.id,
          orderId: "\u2003Trip ID: 00Straße-a\uFEFF",
        },
        ctx.actor,
      );
      let icuErr: unknown;
      try {
        await createPurchaseEventRecord(
          ctx.db,
          "purchase",
          {
            vendorId: vendorA.id,
            orderId: "00STRASSE-A",
          },
          ctx.actor,
        );
      } catch (error) {
        icuErr = error;
      }
      expectOrderIdentityViolation(icuErr);
      expect(await livePurchaseRows(vendorA.id)).toHaveLength(2);

      // 3. Updating another live Purchase's orderId onto an occupied normalized key -> rejected.
      const other = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId: vendorA.id,
          orderId: "OTHER-99",
        },
        ctx.actor,
      );
      let updateErr: unknown;
      try {
        await updatePurchaseEventWhere(
          ctx.db,
          "purchase",
          { orderId: "  Order Number: 12345 " },
          eq(purchase.id, other.id),
          ctx.actor,
        );
      } catch (error) {
        updateErr = error;
      }
      expectOrderIdentityViolation(updateErr);
      const [reloadedOther] = await getDb(ctx.db)
        .select({ orderId: purchase.orderId })
        .from(purchase)
        .where(eq(purchase.id, other.id));
      expect(reloadedOther?.orderId).toBe("OTHER-99");

      // 4. Moving a Purchase from Vendor B onto Vendor A via update or repointEdge -> rejected.
      const onVendorB = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        {
          vendorId: vendorB.id,
          orderId: "12345",
        },
        ctx.actor,
      );
      let moveErr: unknown;
      try {
        await withTransaction(ctx.db, async (tx) => {
          await repointEdge(tx, "vendor", "Purchase.vendorId", {
            from: [vendorB.id],
            to: vendorA.id,
            liveOnly: true,
          });
        });
      } catch (error) {
        moveErr = error;
      }
      expectOrderIdentityViolation(moveErr);
      const [stillOnB] = await getDb(ctx.db)
        .select({ vendorId: purchase.vendorId })
        .from(purchase)
        .where(eq(purchase.id, onVendorB.id));
      expect(stillOnB?.vendorId).toBe(vendorB.id);
    });

    it("admits different Vendors, blank/prefix-only order IDs, and soft-deleted siblings", async () => {
      await setupMode();
      const vendorA = await seedVendor("Synthetic Store Alpha");
      const vendorB = await seedVendor("Synthetic Store Beta");

      // Same order ID across DIFFERENT Vendors succeeds.
      await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendorA.id, orderId: "Order #12345" },
        ctx.actor,
      );
      await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendorB.id, orderId: "order no: 12345" },
        ctx.actor,
      );

      // Blank, whitespace, and prefix-only order IDs succeed repeatedly on the same Vendor.
      for (const blankVariant of [
        null,
        "",
        "   ",
        "Order #",
        "  Trip ID:\u00a0#",
      ]) {
        await createPurchaseEventRecord(
          ctx.db,
          "purchase",
          { vendorId: vendorA.id, orderId: blankVariant },
          ctx.actor,
        );
      }

      // Soft-deleted sibling does NOT conflict with a new live Purchase.
      const doomed = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendorA.id, orderId: "SOFT-DEL-1" },
        ctx.actor,
      );
      await updatePurchaseEventWhere(
        ctx.db,
        "purchase",
        { deletedAt: new Date("2026-06-01T00:00:00Z") },
        eq(purchase.id, doomed.id),
        ctx.actor,
      );
      const replacement = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendorA.id, orderId: "Order #soft-del-1" },
        ctx.actor,
      );
      expect(replacement.id).not.toBe(doomed.id);
      expect(await livePurchaseRows(vendorA.id)).toHaveLength(7);
    });

    it("rejects restoring a soft-deleted Purchase that collides with an active Purchase", async () => {
      await setupMode();
      const vendor = await seedVendor("Synthetic Restore Merchant");

      const original = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: "Order #777" },
        ctx.actor,
      );
      await updatePurchaseEventWhere(
        ctx.db,
        "purchase",
        { deletedAt: new Date("2026-07-01T00:00:00Z") },
        eq(purchase.id, original.id),
        ctx.actor,
      );
      await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: "order no: 777" },
        ctx.actor,
      );

      // Restore via updatePurchaseEventWhere (authored deletedAt: null) -> rejected.
      let restoreViaEventErr: unknown;
      try {
        await updatePurchaseEventWhere(
          ctx.db,
          "purchase",
          { deletedAt: null },
          eq(purchase.id, original.id),
          ctx.actor,
        );
      } catch (error) {
        restoreViaEventErr = error;
      }
      expectOrderIdentityViolation(restoreViaEventErr);

      // Restore via direct tx update + assertPurchaseVendorOrderIdentity -> rejected & rolled back.
      let restoreDirectErr: unknown;
      try {
        await withTransaction(ctx.db, async (tx) => {
          await tx
            .update(purchase)
            .set({ deletedAt: null })
            .where(eq(purchase.id, original.id));
          await assertPurchaseVendorOrderIdentity(tx, [original.id]);
        });
      } catch (error) {
        restoreDirectErr = error;
      }
      expectOrderIdentityViolation(restoreDirectErr);

      const [afterRow] = await getDb(ctx.db)
        .select({ deletedAt: purchase.deletedAt })
        .from(purchase)
        .where(eq(purchase.id, original.id));
      expect(afterRow?.deletedAt).not.toBeNull();
    });

    it("admits a pair covered by a latest Member identity distinct Decision, and rejects non-member or superseded decisions", async () => {
      await setupMode();
      const vendor = await seedVendor("Synthetic Decision Merchant");

      const first = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: "DUP-500" },
        ctx.actor,
      );
      const second = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: null },
        ctx.actor,
      );

      // 1. Non-member (`agent`) distinct decision does NOT admit the pair.
      await withTransactionDatabase(ctx.db, async (tx) => {
        await appendDecisionFixtures(tx, { ...ctx.actor, channel: "system" }, [
          {
            channel: "identity",
            kind: "distinct",
            subject: recordScopeKey("purchase", first.id),
            field: recordScopeKey("purchase", second.id),
          },
        ]);
      });
      let nonMemberErr: unknown;
      try {
        await updatePurchaseEventWhere(
          ctx.db,
          "purchase",
          { orderId: "dup-500" },
          eq(purchase.id, second.id),
          ctx.actor,
        );
      } catch (error) {
        nonMemberErr = error;
      }
      expectOrderIdentityViolation(nonMemberErr);

      // 2. Member distinct decision admits the pair.
      await withTransactionDatabase(ctx.db, async (tx) => {
        await appendDecisionFixtures(tx, ctx.actor, [
          {
            channel: "identity",
            kind: "distinct",
            subject: recordScopeKey("purchase", first.id),
            field: recordScopeKey("purchase", second.id),
          },
        ]);
      });
      await updatePurchaseEventWhere(
        ctx.db,
        "purchase",
        { orderId: "dup-500" },
        eq(purchase.id, second.id),
        ctx.actor,
      );
      expect(await livePurchaseRows(vendor.id)).toHaveLength(2);

      // 3. Superseding the Member distinct decision with a newer `same` decision revokes admission.
      await updatePurchaseEventWhere(
        ctx.db,
        "purchase",
        { deletedAt: new Date("2026-08-01T00:00:00Z") },
        eq(purchase.id, second.id),
        ctx.actor,
      );
      await withTransactionDatabase(ctx.db, async (tx) => {
        await appendDecisionFixtures(tx, ctx.actor, [
          {
            channel: "identity",
            kind: "same",
            subject: recordScopeKey("purchase", first.id),
            field: recordScopeKey("purchase", second.id),
          },
        ]);
      });
      let supersededErr: unknown;
      try {
        await updatePurchaseEventWhere(
          ctx.db,
          "purchase",
          { deletedAt: null },
          eq(purchase.id, second.id),
          ctx.actor,
        );
      } catch (error) {
        supersededErr = error;
      }
      expectOrderIdentityViolation(supersededErr);
    });

    it("serializes concurrent two-connection READ COMMITTED races so exactly 1 commits and 1 fails", async () => {
      await setupMode();
      const vendor = await seedVendor("Synthetic Race Merchant");
      const bothInserted = createBarrier(2);

      const runRaceWriter = (orderId: string) =>
        withTransaction(ctx.db, async (tx) => {
          const created = await insertPayloadWithIdentity(
            tx,
            purchase,
            "purchase",
            {
              shortcode: generateShortcode("purchase"),
              vendorId: vendor.id,
              orderId,
            },
          );
          // Hold both connections open after INSERT so neither has committed yet
          // when both enter assertPurchaseVendorOrderIdentity concurrently.
          await bothInserted();
          await assertPurchaseVendorOrderIdentity(tx, [created.id]);
          return created.id;
        });

      const results = await Promise.allSettled([
        runRaceWriter("Order #RACE-101"),
        runRaceWriter("order no: race-101"),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expectOrderIdentityViolation(rejected[0]!.reason);

      const live = await livePurchaseRows(vendor.id);
      expect(live).toHaveLength(1);
      expect(live[0]?.id).toBe(fulfilled[0]!.value);
    });

    it("rejects REPEATABLE READ transactions with SQLSTATE 40001 serialization_failure", async () => {
      await setupMode();
      const vendor = await seedVendor("Synthetic Isolation Merchant");

      let isolationErr: unknown;
      try {
        await withTransaction(
          ctx.db,
          async (tx) => {
            const created = await insertPayloadWithIdentity(
              tx,
              purchase,
              "purchase",
              {
                shortcode: generateShortcode("purchase"),
                vendorId: vendor.id,
                orderId: "ISO-40001",
              },
            );
            await assertPurchaseVendorOrderIdentity(tx, [created.id]);
          },
          { isolationLevel: "repeatable read" },
        );
      } catch (error) {
        isolationErr = error;
      }

      expect(findPgError(isolationErr)).toMatchObject({
        code: "40001",
        message: "Order identity writes require read committed",
      });
      expect(isPgDeadlock(isolationErr)).toBe(true);
      expect(await livePurchaseRows(vendor.id)).toHaveLength(0);

      // Blank / prefix-only orderId exits early before isolation enforcement, matching the trigger.
      await withTransaction(
        ctx.db,
        async (tx) => {
          const created = await insertPayloadWithIdentity(
            tx,
            purchase,
            "purchase",
            {
              shortcode: generateShortcode("purchase"),
              vendorId: vendor.id,
              orderId: "Order #",
            },
          );
          await assertPurchaseVendorOrderIdentity(tx, [created.id]);
        },
        { isolationLevel: "repeatable read" },
      );
      expect(await livePurchaseRows(vendor.id)).toHaveLength(1);
    });

    it("acquires advisory locks in deterministic sorted order for multi-row batches without deadlocking and rejects intra-batch duplicates", async () => {
      await setupMode();
      const vendor = await seedVendor("Synthetic Batch Merchant");

      // 1. Intra-batch duplicate rejects and rolls back the whole batch.
      let batchDupErr: unknown;
      try {
        await createPurchaseEventRecords(
          ctx.db,
          "purchase",
          [
            { vendorId: vendor.id, orderId: "Order #BATCH-1" },
            { vendorId: vendor.id, orderId: "order no: batch-1" },
          ],
          ctx.actor,
        );
      } catch (error) {
        batchDupErr = error;
      }
      expectOrderIdentityViolation(batchDupErr);
      expect(await livePurchaseRows(vendor.id)).toHaveLength(0);

      // 2. Concurrent multi-row batches touching the same keys in opposite input order
      // acquire locks in sorted (vendorId, printed) order without deadlocking.
      const [t1A, t1B, t2A, t2B] = await createPurchaseEventRecords(
        ctx.db,
        "purchase",
        [
          { vendorId: vendor.id, orderId: null },
          { vendorId: vendor.id, orderId: null },
          { vendorId: vendor.id, orderId: null },
          { vendorId: vendor.id, orderId: null },
        ],
        ctx.actor,
      );
      await withTransactionDatabase(ctx.db, async (tx) => {
        await appendDecisionFixtures(tx, ctx.actor, [
          {
            channel: "identity",
            kind: "distinct",
            subject: recordScopeKey("purchase", t1A!.id),
            field: recordScopeKey("purchase", t2A!.id),
          },
          {
            channel: "identity",
            kind: "distinct",
            subject: recordScopeKey("purchase", t1B!.id),
            field: recordScopeKey("purchase", t2B!.id),
          },
        ]);
      });

      const ready = createBarrier(2);
      const applyReversedBatch = (
        firstRow: { id: string; orderId: string },
        secondRow: { id: string; orderId: string },
      ) =>
        withTransaction(ctx.db, async (tx) => {
          await tx
            .update(purchase)
            .set({ orderId: firstRow.orderId })
            .where(eq(purchase.id, parseEntityId("purchase", firstRow.id)));
          await tx
            .update(purchase)
            .set({ orderId: secondRow.orderId })
            .where(eq(purchase.id, parseEntityId("purchase", secondRow.id)));
          await ready();
          // Deliberately pass IDs in opposite key order across the two connections.
          await assertPurchaseVendorOrderIdentity(tx, [
            firstRow.id,
            secondRow.id,
          ]);
        });

      await Promise.all([
        applyReversedBatch(
          { id: t1B!.id, orderId: "ORD-Z" },
          { id: t1A!.id, orderId: "ORD-A" },
        ),
        applyReversedBatch(
          { id: t2A!.id, orderId: "ORD-A" },
          { id: t2B!.id, orderId: "ORD-Z" },
        ),
      ]);

      // 3. Multi-row swap via updatePurchaseEventRecords succeeds cleanly.
      const swapA = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: "SWAP-1" },
        ctx.actor,
      );
      const swapB = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: "SWAP-2" },
        ctx.actor,
      );
      await updatePurchaseEventRecords(
        ctx.db,
        "purchase",
        [
          { id: swapA.id, values: { orderId: "SWAP-2" } },
          { id: swapB.id, values: { orderId: "SWAP-1" } },
        ],
        ctx.actor,
      );
      const swapped = await getDb(ctx.db)
        .select({ id: purchase.id, orderId: purchase.orderId })
        .from(purchase)
        .where(inArray(purchase.id, [swapA.id, swapB.id]));
      const byId = new Map(swapped.map((row) => [row.id, row.orderId]));
      expect(byId.get(swapA.id)).toBe("SWAP-2");
      expect(byId.get(swapB.id)).toBe("SWAP-1");
    });

    it("matches trigger multi-peer Decision parity when a 3rd Purchase has a Member distinct decision with P1 and P2 is undecided", async () => {
      await setupMode();
      const vendor = await seedVendor("Synthetic Multi-Peer Merchant");

      const p1 = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: "MULTI-3" },
        ctx.actor,
      );
      const p2 = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: null },
        ctx.actor,
      );
      await withTransactionDatabase(ctx.db, async (txDb) => {
        await appendDecisionFixtures(txDb, ctx.actor, [
          {
            channel: "identity",
            kind: "distinct",
            subject: recordScopeKey("purchase", p1.id),
            field: recordScopeKey("purchase", p2.id),
          },
        ]);
      });
      await updatePurchaseEventWhere(
        ctx.db,
        "purchase",
        { orderId: "Order #multi-3" },
        eq(purchase.id, p2.id),
        ctx.actor,
      );

      // P3 is ruled distinct from P1 by a Member, while (P3, P2) is undecided.
      // Matches trigger's `EXISTS(peer) AND NOT EXISTS(authorized peer)` rule.
      const p3 = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: null },
        ctx.actor,
      );
      await withTransactionDatabase(ctx.db, async (txDb) => {
        await appendDecisionFixtures(txDb, ctx.actor, [
          {
            channel: "identity",
            kind: "distinct",
            subject: recordScopeKey("purchase", p3.id),
            field: recordScopeKey("purchase", p1.id),
          },
        ]);
      });

      if (!dropLegacyTrigger) {
        // Trigger-only check: bypass app guard with direct SQL inside a tx.
        await withTransaction(ctx.db, async (tx) => {
          await tx
            .update(purchase)
            .set({ orderId: "order no: MULTI-3" })
            .where(eq(purchase.id, p3.id));
        });
      } else {
        // App-guard-only check (trigger & functions dropped).
        await updatePurchaseEventWhere(
          ctx.db,
          "purchase",
          { orderId: "order no: MULTI-3" },
          eq(purchase.id, p3.id),
          ctx.actor,
        );
      }
      expect(await livePurchaseRows(vendor.id)).toHaveLength(3);

      // A 4th Purchase with NO Member distinct decision against any peer still rejects.
      let unauthErr: unknown;
      try {
        await createPurchaseEventRecord(
          ctx.db,
          "purchase",
          { vendorId: vendor.id, orderId: "MULTI-3" },
          ctx.actor,
        );
      } catch (error) {
        unauthErr = error;
      }
      expectOrderIdentityViolation(unauthErr);
      expect(await livePurchaseRows(vendor.id)).toHaveLength(3);
    });

    it("defers validation to outer transaction commit for two-call swaps and combined colliding orderId + soft-delete", async () => {
      await setupMode();
      const vendor = await seedVendor("Synthetic Deferred Merchant");

      // 1. Two successive updatePurchaseEventRecords calls in one transaction
      // swapping orderId between A and B must succeed at commit boundary.
      const swapA = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: "TWO-CALL-1" },
        ctx.actor,
      );
      const swapB = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: "TWO-CALL-2" },
        ctx.actor,
      );

      await withTransactionDatabase(ctx.db, async (txDb) => {
        await updatePurchaseEventRecords(
          txDb,
          "purchase",
          [{ id: swapA.id, values: { orderId: "TWO-CALL-2" } }],
          ctx.actor,
        );
        await updatePurchaseEventRecords(
          txDb,
          "purchase",
          [{ id: swapB.id, values: { orderId: "TWO-CALL-1" } }],
          ctx.actor,
        );
      });

      const swapped = await getDb(ctx.db)
        .select({ id: purchase.id, orderId: purchase.orderId })
        .from(purchase)
        .where(inArray(purchase.id, [swapA.id, swapB.id]));
      const swappedById = new Map(swapped.map((r) => [r.id, r.orderId]));
      expect(swappedById.get(swapA.id)).toBe("TWO-CALL-2");
      expect(swappedById.get(swapB.id)).toBe("TWO-CALL-1");

      // 2. An unresolved collision in an outer transaction still fails at commit and rolls back.
      let unresolvedErr: unknown;
      try {
        await withTransactionDatabase(ctx.db, async (txDb) => {
          await updatePurchaseEventRecords(
            txDb,
            "purchase",
            [{ id: swapA.id, values: { orderId: "TWO-CALL-1" } }],
            ctx.actor,
          );
        });
      } catch (error) {
        unresolvedErr = error;
      }
      expectOrderIdentityViolation(unresolvedErr);
      const [stillSwapA] = await getDb(ctx.db)
        .select({ orderId: purchase.orderId })
        .from(purchase)
        .where(eq(purchase.id, swapA.id));
      expect(stillSwapA?.orderId).toBe("TWO-CALL-2");

      // 3. updatePurchaseEventWhere setting BOTH a colliding orderId AND deletedAt
      // succeeds because the row's final committed state is soft-deleted.
      const peer = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: "PEER-DEL-1" },
        ctx.actor,
      );
      const retiring = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: "RETIRING-2" },
        ctx.actor,
      );
      await updatePurchaseEventWhere(
        ctx.db,
        "purchase",
        {
          orderId: "Order #peer-del-1",
          deletedAt: new Date("2026-09-01T00:00:00Z"),
        },
        eq(purchase.id, retiring.id),
        ctx.actor,
      );
      const [retiredRow] = await getDb(ctx.db)
        .select({ orderId: purchase.orderId, deletedAt: purchase.deletedAt })
        .from(purchase)
        .where(eq(purchase.id, retiring.id));
      expect(retiredRow?.orderId).toBe("Order #peer-del-1");
      expect(retiredRow?.deletedAt).not.toBeNull();
      expect(peer.orderId).toBe("PEER-DEL-1");
    });

    it("skips revalidation and REPEATABLE READ rejection on formatting-only orderId updates", async () => {
      await setupMode();
      const vendor = await seedVendor("Synthetic Formatting Merchant");

      const row = await createPurchaseEventRecord(
        ctx.db,
        "purchase",
        { vendorId: vendor.id, orderId: "ABC" },
        ctx.actor,
      );

      // 1. Formatting-only update ("ABC" -> "Order #abc") on same live Vendor
      // under REPEATABLE READ skips revalidation BEFORE the isolation check.
      await withTransactionDatabase(
        ctx.db,
        async (txDb) => {
          await updatePurchaseEventWhere(
            txDb,
            "purchase",
            { orderId: "Order #abc" },
            eq(purchase.id, row.id),
            ctx.actor,
          );
        },
        { isolationLevel: "repeatable read" },
      );

      const [reformatted] = await getDb(ctx.db)
        .select({ orderId: purchase.orderId })
        .from(purchase)
        .where(eq(purchase.id, row.id));
      expect(reformatted?.orderId).toBe("Order #abc");

      // 2. Direct guarded helper also skips under REPEATABLE READ for unchanged normalized key.
      await withTransaction(
        ctx.db,
        async (tx) => {
          await updatePurchaseRowWithOrderIdentity(
            tx,
            row.id,
            { orderId: "  order no: abc " },
            { vendorId: vendor.id, orderId: "Order #abc", deletedAt: null },
          );
        },
        { isolationLevel: "repeatable read" },
      );

      // 3. Changing to a DIFFERENT normalized orderId under REPEATABLE READ still throws 40001.
      let changedErr: unknown;
      try {
        await withTransactionDatabase(
          ctx.db,
          async (txDb) => {
            await updatePurchaseEventWhere(
              txDb,
              "purchase",
              { orderId: "XYZ-CHANGED" },
              eq(purchase.id, row.id),
              ctx.actor,
            );
          },
          { isolationLevel: "repeatable read" },
        );
      } catch (error) {
        changedErr = error;
      }
      expect(findPgError(changedErr)).toMatchObject({
        code: "40001",
        message: "Order identity writes require read committed",
      });
    });
  },
);

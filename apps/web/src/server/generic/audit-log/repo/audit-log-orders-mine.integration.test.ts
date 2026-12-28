import {
  auditLogActionSchema,
  type AuditEntityKind,
} from "@cubby/schemas/audit";
import { auditChannelSchema } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { eq, sql, type SQL } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { refreshPurchaseReadSnapshots } from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { auditLog, email, expense, purchase } from "~/server/db/schema";
import { listAuditLog } from "~/server/generic/audit-log/operations/audit-log.server";
import { buildAuditLogQuery } from "~/server/generic/audit-log/repo/audit-log-read";

function toDrizzleSql(query: { sql: string; params: unknown[] }): SQL {
  const parts = query.sql.split(/\$(\d+)/u);
  const chunks: SQL[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      if (parts[i]) chunks.push(sql.raw(parts[i]!));
    } else {
      const idx = Number(parts[i]) - 1;
      chunks.push(sql`${query.params[idx]}`);
    }
  }
  return sql.join(chunks, sql.raw(""));
}

describe("getAuditLog — orders: mine", () => {
  const ctx = withTestDb();

  it("hides only another member's order subjects, keeps unknown/tasks/other kinds, handles deleted records, and leaves unlinked logins unfiltered", async () => {
    const viewer = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic viewer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic market",
    });

    const makeOrder = (purchaserOverrideId: typeof viewer.id | null) =>
      createPurchaseEventRecord(ctx.db, "purchase", {
        date: "2026-12-01",
        vendorId: vendor.id,
        purchaserOverrideId,
      });

    const ownPurchase = await makeOrder(viewer.id);
    const otherPurchase = await makeOrder(other.id);
    const unknownPurchase = await makeOrder(null);
    const deletedPurchase = await makeOrder(other.id);

    const otherExpense = await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: otherPurchase.id,
      name: "Synthetic other expense",
      date: "2026-12-01",
      cost: 1500n,
      costType: "materials",
      trade: "other",
      economicRole: "vendor",
      lineBasis: "item_line",
      lineKind: "principal",
    });
    const softDeletedExpense = await createPurchaseEventRecord(
      ctx.db,
      "expense",
      {
        purchaseId: otherPurchase.id,
        name: "Synthetic soft-deleted other expense",
        date: "2026-12-01",
        cost: 300n,
        costType: "materials",
        trade: "other",
        economicRole: "vendor",
        lineBasis: "item_line",
        lineKind: "principal",
      },
    );
    const unknownExpense = await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: unknownPurchase.id,
      name: "Synthetic unknown expense",
      date: "2026-12-01",
      cost: 500n,
      costType: "materials",
      trade: "other",
      economicRole: "vendor",
      lineBasis: "item_line",
      lineKind: "principal",
    });
    const otherShipment = await insertFieldsFixture(ctx.db, "shipment", {
      name: "Synthetic other parcel",
      purchaseId: otherPurchase.id,
    });
    const otherCard = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic other card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: other.id,
      primaryCardholderId: other.id,
    });
    const otherCharge = await seedBankTransaction(ctx.db, {
      accountId: otherCard.id,
      merchant: "Synthetic market",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-12-01",
      postedDate: "2026-12-01",
      amount: 1500n,
    });
    const otherShopOrder = await insertFieldsFixture(ctx.db, "shopOrder", {
      ledgerPartyId: other.id,
      vendorId: vendor.id,
      shopOrderId: "synthetic-other-shop-1",
      source: "shopify",
      displayName: "#SYN-OTHER-1",
      rawPayload: {},
    });
    const ownShopOrder = await insertFieldsFixture(ctx.db, "shopOrder", {
      ledgerPartyId: viewer.id,
      vendorId: vendor.id,
      shopOrderId: "synthetic-own-shop-1",
      source: "shopify",
      displayName: "#SYN-OWN-1",
      rawPayload: {},
    });
    const ownMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: viewer.id,
      messageId: "synthetic-own-mail-retry",
      checksum: "1".repeat(64),
    });
    const otherMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: other.id,
      messageId: "synthetic-other-mail-retry",
      checksum: "2".repeat(64),
    });
    const otherTask = await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic task assigned to other",
      trade: "other",
      assigneeId: other.id,
    });

    const baseTime = new Date("2026-12-01T12:00:00.000Z").getTime();
    let offset = 0;
    const stamp = () => new Date(baseTime + ++offset * 1000);
    const logRow = async (
      entityKind: AuditEntityKind,
      entityId: string,
      provenance?: (typeof auditLog.$inferInsert)["provenance"],
    ) =>
      insertAndReturn(ctx.db, auditLog, {
        entityKind,
        entityId,
        action: "create",
        channel: "web",
        userId: ctx.actor.userId,
        createdAt: stamp(),
        provenance,
      });

    await logRow("purchase", ownPurchase.id);
    await logRow("purchase", otherPurchase.id);
    await logRow("purchase", unknownPurchase.id);
    await logRow("purchase", deletedPurchase.id);
    await logRow("expense", otherExpense.id);
    await logRow("expense", softDeletedExpense.id);
    await logRow("expense", unknownExpense.id);
    await logRow("shipment", otherShipment.id);
    await logRow("financialTransaction", otherCharge.id);
    await logRow("shopOrder", otherShopOrder.id);
    await logRow("shopOrder", ownShopOrder.id);
    const retryProvenance = {
      scope: { kind: "ask-retry", key: "synthetic-paid-quote" },
      version: 0,
      rule: "paid-retry-under-one-dollar",
      inputs: ["synthetic-ask"],
    };
    const [ownMailRow] = await getDb(ctx.db)
      .select({ shortcode: email.shortcode })
      .from(email)
      .where(eq(email.id, ownMail.emailId));
    const [otherMailRow] = await getDb(ctx.db)
      .select({ shortcode: email.shortcode })
      .from(email)
      .where(eq(email.id, otherMail.emailId));
    await logRow("email", ownMail.emailId, retryProvenance);
    await logRow("email", otherMail.emailId, retryProvenance);
    await logRow("task", otherTask.id);
    await logRow("vendor", vendor.id);

    // Hard-delete `deletedPurchase` and soft-delete `softDeletedExpense` after logging.
    await getDb(ctx.db)
      .delete(purchase)
      .where(eq(purchase.id, deletedPurchase.id));
    await getDb(ctx.db)
      .update(expense)
      .set({ deletedAt: new Date() })
      .where(eq(expense.id, softDeletedExpense.id));

    const mine = await listAuditLog(
      ctx.db,
      { orders: "mine", limit: 50 },
      viewer,
    );
    const mineIds = mine.entries.map((entry) => entry.entityId);

    // Own, unknown, deleted, task (even assigned to other), and non-order rows show.
    expect(mineIds).toContain(ownPurchase.shortcode);
    expect(mineIds).toContain(unknownPurchase.shortcode);
    expect(mineIds).toContain(deletedPurchase.shortcode);
    expect(mineIds).toContain(unknownExpense.shortcode);
    expect(mineIds).toContain(ownShopOrder.shortcode);
    expect(mineIds).toContain(ownMailRow!.shortcode);
    expect(mineIds).toContain(otherTask.shortcode);
    expect(mineIds).toContain(vendor.shortcode);

    // Every other-member order subject is hidden under mine.
    expect(mineIds).not.toContain(otherPurchase.shortcode);
    expect(mineIds).not.toContain(otherExpense.shortcode);
    expect(mineIds).not.toContain(softDeletedExpense.shortcode);
    expect(mineIds).not.toContain(otherShipment.shortcode);
    expect(mineIds).not.toContain(otherCharge.shortcode);
    expect(mineIds).not.toContain(otherShopOrder.shortcode);
    expect(mineIds).not.toContain(otherMailRow!.shortcode);

    // Under everyone (explicit or omitted), other member's orders appear
    // (email retry receipts remain gated to mailbox owner by the existing rule).
    for (const orders of ["everyone", undefined] as const) {
      const everyone = await listAuditLog(
        ctx.db,
        { orders, limit: 50 },
        viewer,
      );
      const everyoneIds = everyone.entries.map((entry) => entry.entityId);
      expect(everyoneIds).toContain(otherPurchase.shortcode);
      expect(everyoneIds).toContain(otherExpense.shortcode);
      expect(everyoneIds).toContain(otherShipment.shortcode);
      expect(everyoneIds).toContain(otherCharge.shortcode);
      expect(everyoneIds).toContain(otherShopOrder.shortcode);
      expect(everyoneIds).toContain(ownPurchase.shortcode);
      expect(everyoneIds).toContain(otherTask.shortcode);
    }

    // A login with no linked member sees everything even under orders: "mine".
    const unlinked = await listAuditLog(
      ctx.db,
      { orders: "mine", limit: 50 },
      null,
    );
    const unlinkedIds = unlinked.entries.map((entry) => entry.entityId);
    expect(unlinkedIds).toContain(otherPurchase.shortcode);
    expect(unlinkedIds).toContain(otherExpense.shortcode);
    expect(unlinkedIds).toContain(otherShipment.shortcode);
    expect(unlinkedIds).toContain(otherCharge.shortcode);
    // Without `orders: "mine"` (or with no linked member), the SQL is unchanged.
    const baselineSql = (
      await buildAuditLogQuery(ctx.db, {
        memberPartyId: viewer.id,
        memberPartyShortcode: viewer.shortcode,
        limit: 6,
      })
    ).query.toSQL().sql;
    const everyoneSql = (
      await buildAuditLogQuery(ctx.db, {
        orders: "everyone",
        memberPartyId: viewer.id,
        memberPartyShortcode: viewer.shortcode,
        limit: 6,
      })
    ).query.toSQL().sql;
    const unlinkedMineSql = (
      await buildAuditLogQuery(ctx.db, {
        orders: "mine",
        memberPartyId: viewer.id,
        memberPartyShortcode: null,
        limit: 6,
      })
    ).query.toSQL().sql;
    expect(everyoneSql).toBe(baselineSql);
    expect(unlinkedMineSql).toBe(baselineSql);
    expect(baselineSql).not.toContain("PurchaseReadSnapshot");
  });

  it("pages cleanly across hidden rows without skipping or repeating entries", async () => {
    const viewer = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic pager viewer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic pager other",
      kind: "member",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic pager shop",
    });
    const ownPurchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-12-01",
      vendorId: vendor.id,
      purchaserOverrideId: viewer.id,
    });
    const otherPurchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-12-01",
      vendorId: vendor.id,
      purchaserOverrideId: other.id,
    });
    const unknownPurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        date: "2026-12-01",
        vendorId: vendor.id,
        purchaserOverrideId: null,
      },
    );
    const task = await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic pager task",
      trade: "other",
      assigneeId: other.id,
    });

    // Clear fixture creation audit rows so this test controls the exact feed.
    await getDb(ctx.db).delete(auditLog);

    // Interleave visible and hidden rows, including ties on createdAt and a
    // run of hidden rows spanning page boundaries.
    const t0 = new Date("2026-12-02T10:00:00.000Z").getTime();
    const rows: Array<{ kind: AuditEntityKind; id: string; at: Date }> = [
      { kind: "purchase", id: ownPurchase.id, at: new Date(t0 + 1000) },
      { kind: "purchase", id: otherPurchase.id, at: new Date(t0 + 2000) },
      { kind: "purchase", id: otherPurchase.id, at: new Date(t0 + 3000) },
      { kind: "purchase", id: unknownPurchase.id, at: new Date(t0 + 4000) },
      { kind: "purchase", id: otherPurchase.id, at: new Date(t0 + 4000) },
      { kind: "task", id: task.id, at: new Date(t0 + 4000) },
      { kind: "purchase", id: otherPurchase.id, at: new Date(t0 + 5000) },
      { kind: "purchase", id: otherPurchase.id, at: new Date(t0 + 6000) },
      { kind: "purchase", id: ownPurchase.id, at: new Date(t0 + 7000) },
      { kind: "task", id: task.id, at: new Date(t0 + 8000) },
      { kind: "purchase", id: otherPurchase.id, at: new Date(t0 + 9000) },
    ];
    for (const row of rows) {
      await insertAndReturn(ctx.db, auditLog, {
        entityKind: row.kind,
        entityId: row.id,
        action: "update",
        channel: "web",
        userId: ctx.actor.userId,
        createdAt: row.at,
      });
    }

    const full = await listAuditLog(
      ctx.db,
      { orders: "mine", limit: 50 },
      viewer,
    );
    expect(full.entries).toHaveLength(5);
    expect(full.nextCursor).toBeUndefined();

    const pagedKeys: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = await listAuditLog(
        ctx.db,
        { orders: "mine", limit: 2, cursor },
        viewer,
      );
      pageSizes.push(page.entries.length);
      pagedKeys.push(...page.entries.map((entry) => entry.entryKey));
      cursor = page.nextCursor;
      if (!cursor) break;
    }

    expect(pageSizes).toEqual([2, 2, 1]);
    expect(pagedKeys).toEqual(full.entries.map((entry) => entry.entryKey));
    expect(new Set(pagedKeys).size).toBe(pagedKeys.length);
  });

  it("walks AuditLog in createdAt index order under EXPLAIN ANALYZE on seeded data including a long run of the other member's rows", async () => {
    const viewer = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic perf viewer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic perf other",
      kind: "member",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic perf vendor",
    });
    const ownPurchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-12-01",
      vendorId: vendor.id,
      purchaserOverrideId: viewer.id,
    });
    const otherPurchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-12-01",
      vendorId: vendor.id,
      purchaserOverrideId: other.id,
    });
    const otherExpense = await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: otherPurchase.id,
      name: "Synthetic perf expense",
      date: "2026-12-01",
      cost: 900n,
      costType: "materials",
      trade: "other",
      economicRole: "vendor",
      lineBasis: "item_line",
      lineKind: "principal",
    });
    const task = await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic perf task",
      trade: "other",
    });
    await refreshPurchaseReadSnapshots(ctx.db, [
      ownPurchase.id,
      otherPurchase.id,
    ]);

    const db = getDb(ctx.db);
    // Clear any dirty targets so snapshots represent steady-state production.
    await db.execute(sql`DELETE FROM "DerivedDirtyTarget"`);

    // Seed 4,000 older rows (mix of tasks and own purchases), then 500 newest
    // rows belonging to the other member (worst-case run at top of feed).
    await db.execute(sql`
      INSERT INTO "AuditLog" ("entityKind", "entityId", action, channel, "userId", "createdAt")
      SELECT
        CASE WHEN g % 3 = 0 THEN ${entitySchema.enum.purchase} ELSE ${entitySchema.enum.task} END,
        CASE WHEN g % 3 = 0 THEN ${ownPurchase.id}::uuid ELSE ${task.id}::uuid END,
        ${auditLogActionSchema.enum.update},
        ${auditChannelSchema.enum.web},
        ${ctx.actor.userId},
        timestamp '2026-01-01 00:00:00' + (g * interval '1 minute')
      FROM generate_series(1, 4000) AS g
    `);
    await db.execute(sql`ANALYZE "AuditLog"`);

    const planNodeSchema: ParseableSchema<{
      "Node Type": string;
      "Relation Name"?: string;
      "Index Name"?: string;
      "Actual Rows"?: number;
      "Rows Removed by Filter"?: number;
      Plans?: unknown[];
    }> = z.object({
      "Node Type": z.string(),
      "Relation Name": z.string().optional(),
      "Index Name": z.string().optional(),
      "Actual Rows": z.number().optional(),
      "Rows Removed by Filter": z.number().optional(),
      Plans: z.array(z.unknown()).optional(),
    });
    const explainJsonSchema = z.array(
      z.object({
        "QUERY PLAN": z.array(
          z.object({
            Plan: z.unknown(),
            "Planning Time": z.number(),
            "Execution Time": z.number(),
          }),
        ),
      }),
    );

    const runExplain = async () => {
      const { query } = await buildAuditLogQuery(ctx.db, {
        orders: "mine",
        memberPartyId: viewer.id,
        memberPartyShortcode: viewer.shortcode,
        limit: 6,
      });
      const built = query.toSQL();
      const result = await db.execute(
        sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${toDrizzleSql(built)}`,
        "objects",
      );
      const parsed = explainJsonSchema.parse(result);
      const top = parsed[0]!["QUERY PLAN"][0]!;
      const auditScans: Array<{
        nodeType: string;
        indexName?: string;
        rows: number;
        removed: number;
      }> = [];
      const visit = (raw: unknown) => {
        const node = planNodeSchema.parse(raw);
        if (node["Relation Name"] === "AuditLog") {
          auditScans.push({
            nodeType: node["Node Type"],
            indexName: node["Index Name"],
            rows: node["Actual Rows"] ?? 0,
            removed: node["Rows Removed by Filter"] ?? 0,
          });
        }
        node.Plans?.forEach(visit);
      };
      visit(top.Plan);
      return {
        auditScans,
        planningMs: top["Planning Time"],
        executionMs: top["Execution Time"],
      };
    };

    const typical = await runExplain();
    expect(typical.auditScans).toHaveLength(1);
    expect(typical.auditScans[0]).toMatchObject({
      nodeType: "Index Scan",
      indexName: "AuditLog_createdAt_id_idx",
      rows: 7,
    });
    expect(
      typical.auditScans[0]!.rows + typical.auditScans[0]!.removed,
    ).toBeLessThan(25);

    // Now prepend 500 consecutive rows for the other member's purchase.
    await db.execute(sql`
      INSERT INTO "AuditLog" ("entityKind", "entityId", action, channel, "userId", "createdAt")
      SELECT
        ${entitySchema.enum.purchase},
        ${otherPurchase.id}::uuid,
        ${auditLogActionSchema.enum.update},
        ${auditChannelSchema.enum.web},
        ${ctx.actor.userId},
        timestamp '2026-06-01 00:00:00' + (g * interval '1 second')
      FROM generate_series(1, 500) AS g
    `);
    await db.execute(sql`ANALYZE "AuditLog"`);

    const worstCase = await runExplain();
    expect(worstCase.auditScans).toHaveLength(1);
    expect(worstCase.auditScans[0]).toMatchObject({
      nodeType: "Index Scan",
      indexName: "AuditLog_createdAt_id_idx",
      rows: 7,
    });
    expect(
      worstCase.auditScans[0]!.rows + worstCase.auditScans[0]!.removed,
    ).toBeLessThan(520);

    // Also test a long run of 500 other-member expenses (nested purchasePartySql).
    await db.execute(sql`
      INSERT INTO "AuditLog" ("entityKind", "entityId", action, channel, "userId", "createdAt")
      SELECT
        ${entitySchema.enum.expense},
        ${otherExpense.id}::uuid,
        ${auditLogActionSchema.enum.update},
        ${auditChannelSchema.enum.web},
        ${ctx.actor.userId},
        timestamp '2026-07-01 00:00:00' + (g * interval '1 second')
      FROM generate_series(1, 500) AS g
    `);
    await db.execute(sql`ANALYZE "AuditLog"`);

    const expenseWorstCase = await runExplain();
    expect(expenseWorstCase.auditScans).toHaveLength(1);
    expect(expenseWorstCase.auditScans[0]).toMatchObject({
      nodeType: "Index Scan",
      indexName: "AuditLog_createdAt_id_idx",
      rows: 7,
    });
    expect(
      expenseWorstCase.auditScans[0]!.rows +
        expenseWorstCase.auditScans[0]!.removed,
    ).toBeLessThan(1020);

    // Also test when PurchaseReadSnapshot is dirty/missing for that purchase.
    await db.execute(
      sql`DELETE FROM "PurchaseReadSnapshot" WHERE "purchaseId" = ${otherPurchase.id}::uuid`,
    );
    const dirtyWorstCase = await runExplain();
    expect(dirtyWorstCase.auditScans).toHaveLength(1);
    expect(dirtyWorstCase.auditScans[0]).toMatchObject({
      nodeType: "Index Scan",
      indexName: "AuditLog_createdAt_id_idx",
      rows: 7,
    });
    expect(
      dirtyWorstCase.auditScans[0]!.rows +
        dirtyWorstCase.auditScans[0]!.removed,
    ).toBeLessThan(1020);
  });
});

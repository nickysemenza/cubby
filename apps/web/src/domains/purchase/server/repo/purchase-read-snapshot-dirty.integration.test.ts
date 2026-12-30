import { randomUUID } from "node:crypto";

import { parseShortcodeFor, type PurchaseId } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { runPurpose } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { syntheticEmailPurchaseLinkFixture } from "~/domains/email/server/repo/email-purchase-links.fixtures";
import { recordPartySql } from "~/domains/ledger-party/server/repo/record-party";
import { readConvergence } from "~/domains/observability/server/repo/purchases";
import { purchaseScaffold } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedDirtyTarget,
} from "~/server/db/derived-write-schema";
import { getDb } from "~/server/db/helpers/core";
import {
  dataExceptionRecord,
  expense,
  externalSource,
  ledgerSourceClaim,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";

import {
  dirtyPurchaseSnapshotIdsSql,
  purchasePurchaserStoredOrLiveSetSql,
  purchaseReadSnapshotSink,
  purchaseSnapshotOrLiveSql,
  refreshPurchaseReadSnapshots,
} from "./purchase-read-snapshot";

describe("Purchase snapshot invalidation", () => {
  const ctx = withTestDb();

  it("reaches a claim's current and prior Purchase owners", async () => {
    const db = getDb(ctx.db);
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic claim vendor",
    });
    const current = await insert(ctx.db, "purchase", { vendorId: vendor.id });
    const prior = await insert(ctx.db, "purchase", { vendorId: vendor.id });
    const currentLine = await insert(ctx.db, "expense", {
      purchaseId: current.id,
      name: "Synthetic current line",
      costType: "materials",
    });
    const priorLine = await insert(ctx.db, "expense", {
      purchaseId: prior.id,
      name: "Synthetic prior line",
      costType: "materials",
    });
    await db
      .insert(externalSource)
      .values({ slug: "snapshot-claim", label: "Synthetic claim" });
    const [claim] = await db
      .insert(ledgerSourceClaim)
      .values({
        expenseId: currentLine.id,
        source: "snapshot-claim",
        sourceKey: "synthetic-claim",
        sourceKeyVersion: 1,
        normalizedEvidence: {
          amount: -10,
          occurredOn: "2026-02-01",
          description: "Synthetic credit",
          context: null,
          disambiguator: null,
        },
        targetAmountMinor: -1_000n,
        reconciliationDecision: "amounts_match",
      })
      .returning({ id: ledgerSourceClaim.id });
    await refreshPurchaseReadSnapshots(ctx.db, [current.id, prior.id]);
    await db.delete(derivedDirtyTarget);
    await db.insert(derivedDirtyTarget).values({
      compute: "table:LedgerSourceClaim",
      entityId: claim!.id,
      op: "update",
      columns: ["expenseId"],
      previous: { expenseId: [priorLine.id] },
    });
    const dirty = await db.execute<{ id: string }>(
      dirtyPurchaseSnapshotIdsSql(),
    );
    expect(dirty.rows.map(({ id }) => id).sort()).toEqual(
      [current.id, prior.id].sort(),
    );
  });

  it("maps capture runs and cleared assignment subjects to the original observation", async () => {
    const db = getDb(ctx.db);
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic capture vendor",
    });
    const order = await insert(ctx.db, "purchase", { vendorId: vendor.id });
    const party = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic capture member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const capture = await insert(ctx.db, "run", {
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic capture member",
      actorEmail: "synthetic@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      trigger: "manual",
      agentSessionId: "synthetic-snapshot-run",
      purpose: runPurpose.parse("photo_inventory"),
      coordinatorModel: coordinatorModelFor("photo_inventory"),
      status: "running",
    });
    await db.insert(sourceOrderObservation).values({
      purchaseId: order.id,
      vendorId: vendor.id,
      runId: capture.id,
      orderKey: "synthetic-order",
      sourceKind: "vendor_export",
      sourceExternalKey: "synthetic-capture",
      checksum: "a".repeat(64),
      contentFingerprint: "b".repeat(64),
      extraction: {
        status: "ready",
        candidate: {
          orderId: "synthetic-order",
          currency: "USD",
          merchant: vendor.name,
          orderedAt: "2026-01-01",
          printedGrandTotal: 10,
          lines: [],
          payments: [],
        },
      },
      factKeys: ["synthetic-fact"],
      productBindings: [],
    });
    await refreshPurchaseReadSnapshots(ctx.db, [order.id]);
    const dirtyForOrder = async () =>
      (
        await db.execute<{ id: string }>(
          sql`SELECT id FROM (${dirtyPurchaseSnapshotIdsSql()}) dirty WHERE id = ${order.id}`,
        )
      ).rows;
    await db.delete(derivedDirtyTarget);
    expect(await dirtyForOrder()).toEqual([]);
    await db.insert(derivedDirtyTarget).values({
      compute: "table:Run",
      entityId: capture.id,
      op: "update",
      columns: ["vendorAccountId"],
    });
    expect(await dirtyForOrder()).toEqual([{ id: order.id }]);

    await db.delete(derivedDirtyTarget);
    const id = "a5ecfc6d-b7ad-4142-a8a1-3a062088b9a7";
    const subject = "purchaseEvent:synthetic-fact";
    await db.insert(derivedDirtyTarget).values({
      compute: "table:Decision",
      entityId: id,
      op: "delete",
      previous: { subject: [subject] },
    });
    expect(await dirtyForOrder()).toEqual([{ id: order.id }]);
    expect(
      await purchaseReadSnapshotSink.peers!(
        ctx.db,
        [
          {
            table: "Decision",
            ids: [id],
            columns: [],
            previous: { subject: [subject] },
          },
        ],
        20,
      ),
    ).toEqual([order.id]);
  });

  it("serves stored Purchase snapshots during broad/sweep markers while still falling back live for directly dirty rows", async () => {
    const db = getDb(ctx.db);
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic broad vendor",
    });
    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-06-01",
      statedTotal: 5_000n,
    });
    await insert(ctx.db, "expense", {
      purchaseId: order.id,
      name: "Synthetic broad line",
      date: "2026-06-01",
      cost: 5_000n,
      costType: "materials",
    });
    await refreshPurchaseReadSnapshots(ctx.db, [order.id]);
    await db.delete(derivedDirtyTarget);

    // Broad/sweep markers and LedgerParty updates must NOT force full-table live recomputation.
    await db.insert(derivedDirtyTarget).values([
      {
        compute: "sweep:purchase.readSnapshot",
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: "sweep",
      },
      {
        compute: "table:Purchase",
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: "update",
      },
      {
        compute: "table:Email",
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: "update",
      },
      {
        compute: "table:LedgerParty",
        entityId: vendor.id,
        op: "update",
      },
    ]);

    const dirtyUnderBroad = await db.execute<{ id: string }>(
      dirtyPurchaseSnapshotIdsSql(),
    );
    expect(dirtyUnderBroad.rows).toEqual([]);

    const readSource = async () => {
      const [row] = await db
        .select({
          source: purchaseSnapshotOrLiveSql(
            sql`${purchase.id}`,
            sql`'snapshot'::text`,
            sql`'live'::text`,
          ),
        })
        .from(purchase)
        .where(sql`${purchase.id} = ${order.id}`);
      return row?.source;
    };
    expect(await readSource()).toBe("snapshot");

    // A direct narrow dirty row for this specific Purchase still falls back to live.
    await db.insert(derivedDirtyTarget).values({
      compute: "table:Purchase",
      entityId: order.id,
      op: "update",
      columns: ["statedTotalMinor"],
    });
    expect(await readSource()).toBe("live");
    const dirtyUnderNarrow = await db.execute<{ id: string }>(
      dirtyPurchaseSnapshotIdsSql(),
    );
    expect(dirtyUnderNarrow.rows).toEqual([{ id: order.id }]);
  });

  it("invalidates previous Purchase immediately when an Expense moves, is hard-deleted, or a DataException is deleted", async () => {
    const db = getDb(ctx.db);
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic move vendor",
    });
    const purchaseA = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-06-10",
      statedTotal: moneyToMinor(100),
    });
    const purchaseB = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-06-11",
      statedTotal: moneyToMinor(100),
    });
    const line1 = await insert(ctx.db, "expense", {
      purchaseId: purchaseA.id,
      name: "Synthetic line 1",
      date: "2026-06-10",
      cost: moneyToMinor(60),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const line2 = await insert(ctx.db, "expense", {
      purchaseId: purchaseA.id,
      name: "Synthetic line 2",
      date: "2026-06-10",
      cost: moneyToMinor(40),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    await refreshPurchaseReadSnapshots(ctx.db, [purchaseA.id, purchaseB.id]);
    await db.delete(derivedDirtyTarget);

    const isMismatchInList = async (shortcode: string) => {
      const res = await purchaseScaffold.read(ctx.db, {
        filters: { ids: [shortcode], reconciliation: "mismatch" },
        sorts: [{ orderBy: "date", direction: "asc" }],
        pagination: { pageIndex: 0, pageSize: 5 },
      });
      return res.data.some((row) => row.id === shortcode);
    };

    const readStatus = async (id: PurchaseId) => {
      const [row] = await db
        .select({
          totalCents: purchaseSnapshotOrLiveSql(
            sql`${purchase.id}`,
            sql`prs."pricedExpenseTotalCents"::int`,
            sql`coalesce((SELECT sum(e."costMinor")::int FROM "Expense" e WHERE e."purchaseId" = ${purchase.id} AND e."deletedAt" IS NULL), 0)`,
          ),
          count: purchaseSnapshotOrLiveSql(
            sql`${purchase.id}`,
            sql`prs."expenseCount"`,
            sql`(SELECT count(*)::int FROM "Expense" e WHERE e."purchaseId" = ${purchase.id} AND e."deletedAt" IS NULL)`,
          ),
        })
        .from(purchase)
        .where(eq(purchase.id, id));
      return row;
    };

    expect(await readStatus(purchaseA.id)).toEqual({
      totalCents: 10_000,
      count: 2,
    });
    expect(await readStatus(purchaseB.id)).toEqual({
      totalCents: 0,
      count: 0,
    });

    // Move line2 from purchaseA -> purchaseB without running drain.
    await db
      .update(expense)
      .set({ purchaseId: purchaseB.id })
      .where(eq(expense.id, line2.id));

    expect(await readStatus(purchaseA.id)).toEqual({
      totalCents: 6_000,
      count: 1,
    });
    expect(await readStatus(purchaseB.id)).toEqual({
      totalCents: 4_000,
      count: 1,
    });
    expect(await isMismatchInList(purchaseA.shortcode)).toBe(true);
    expect(await isMismatchInList(purchaseB.shortcode)).toBe(true);
    const dirtyAfterMove = await db.execute<{ id: string }>(
      dirtyPurchaseSnapshotIdsSql(),
    );
    expect(dirtyAfterMove.rows.map((r) => r.id).sort()).toEqual(
      [purchaseA.id, purchaseB.id].sort(),
    );

    // Re-materialize clean snapshots, then hard-delete line1 from purchaseA.
    await refreshPurchaseReadSnapshots(ctx.db, [purchaseA.id, purchaseB.id]);
    await db.delete(derivedDirtyTarget);
    await db.delete(expense).where(eq(expense.id, line1.id));

    expect(await readStatus(purchaseA.id)).toEqual({
      totalCents: 0,
      count: 0,
    });
    expect(await isMismatchInList(purchaseA.shortcode)).toBe(false);

    // Waive mismatch on purchaseB, materialize snapshot, then hard-delete DataException.
    await setDataException(
      ctx.db,
      {
        entityId: parseShortcodeFor("purchase", purchaseB.shortcode),
        check: "paperwork_mismatch",
        reason: "confirmed",
        note: "Synthetic waiver",
      },
      ctx.actor,
    );
    await refreshPurchaseReadSnapshots(ctx.db, [purchaseA.id, purchaseB.id]);
    await db.delete(derivedDirtyTarget);
    expect(await isMismatchInList(purchaseB.shortcode)).toBe(false);

    await db
      .delete(dataExceptionRecord)
      .where(eq(dataExceptionRecord.entityId, purchaseB.id));
    expect(await isMismatchInList(purchaseB.shortcode)).toBe(true);
  });

  it("keeps scalar and set readers in exact parity for narrow EmailPurchaseLink changes and unrelated bulk child queues", async () => {
    const db = getDb(ctx.db);
    const fixture = await syntheticEmailPurchaseLinkFixture(ctx);
    const orderA = fixture.purchase;
    const orderB = await insert(ctx.db, "purchase", {
      vendorId: fixture.vendor.id,
      date: "2026-10-02",
    });

    await refreshPurchaseReadSnapshots(ctx.db, [orderA.id, orderB.id]);
    await db.delete(derivedDirtyTarget);

    const readScalarPurchaser = async (id: PurchaseId) => {
      const [row] = await db
        .select({
          purchaser: recordPartySql("purchase", sql`${purchase.id}`),
        })
        .from(purchase)
        .where(eq(purchase.id, id));
      return row?.purchaser ?? null;
    };

    const readSetPurchasers = async () => {
      const res = await db.execute<{ id: string; value: string }>(
        purchasePurchaserStoredOrLiveSetSql,
      );
      return new Map(res.rows.map((r) => [r.id, r.value]));
    };

    // Initially unlinked: both scalar and set report no purchaser; convergence reports hasEmail=false.
    expect(await readScalarPurchaser(orderA.id)).toBeNull();
    expect((await readSetPurchasers()).get(orderA.id) ?? null).toBeNull();
    expect(
      (await readConvergence(ctx.db)).recent.find(
        (r) => r.shortcode === orderA.shortcode,
      )?.hasEmail,
    ).toBe(false);

    // Link email -> orderA without running drain.
    await publishEmailLinkDecision(ctx.db, {
      eventId: fixture.event.id,
      purchaseId: orderA.id,
      decision: "linked",
      evidenceChecksum: fixture.checksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: "member",
      emailId: fixture.mail.id,
    });

    expect(await readScalarPurchaser(orderA.id)).toBe(fixture.party.shortcode);
    expect((await readSetPurchasers()).get(orderA.id)).toBe(
      fixture.party.shortcode,
    );
    expect(
      (await readConvergence(ctx.db)).recent.find(
        (r) => r.shortcode === orderA.shortcode,
      )?.hasEmail,
    ).toBe(true);

    // Re-materialize snapshots with orderA linked, then dismiss link without draining:
    // EmailPurchaseLink delete must invalidate orderA in both scalar and set readers.
    await refreshPurchaseReadSnapshots(ctx.db, [orderA.id, orderB.id]);
    await db.delete(derivedDirtyTarget);
    expect(await readScalarPurchaser(orderA.id)).toBe(fixture.party.shortcode);

    await publishEmailLinkDecision(ctx.db, {
      eventId: fixture.event.id,
      purchaseId: orderA.id,
      decision: "dismissed",
      evidenceChecksum: fixture.checksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: "member",
      emailId: fixture.mail.id,
    });

    expect(await readScalarPurchaser(orderA.id)).toBeNull();
    expect((await readSetPurchasers()).get(orderA.id) ?? null).toBeNull();
    expect(
      (await readConvergence(ctx.db)).recent.find(
        (r) => r.shortcode === orderA.shortcode,
      )?.hasEmail,
    ).toBe(false);

    // Directly dirty table:Purchase MUST NOT be suppressed when an unrelated child table
    // exceeds the 250-row narrow overlay cap, and bulk child rows must serve stored snapshots.
    await refreshPurchaseReadSnapshots(ctx.db, [orderA.id, orderB.id]);
    await db.delete(derivedDirtyTarget);

    const bulkExpenseDirty = Array.from({ length: 260 }, () => ({
      compute: "table:Expense",
      entityId: randomUUID(),
      op: "update" as const,
      columns: ["costMinor"],
      previous: { purchaseId: [orderB.id] },
    }));
    await db.insert(derivedDirtyTarget).values([
      ...bulkExpenseDirty,
      {
        compute: "table:Purchase",
        entityId: orderA.id,
        op: "update",
        columns: ["purchaserOverrideId"],
      },
    ]);

    const dirtyIds = (
      await db.execute<{ id: string }>(dirtyPurchaseSnapshotIdsSql())
    ).rows.map((r) => r.id);
    expect(dirtyIds).toContain(orderA.id);
    expect(dirtyIds).not.toContain(orderB.id);

    const scalarSources = await db
      .select({
        id: purchase.id,
        source: purchaseSnapshotOrLiveSql(
          sql`${purchase.id}`,
          sql`'snapshot'::text`,
          sql`'live'::text`,
        ),
      })
      .from(purchase);
    const sourceById = new Map(scalarSources.map((r) => [r.id, r.source]));
    expect(sourceById.get(orderA.id)).toBe("live");
    expect(sourceById.get(orderB.id)).toBe("snapshot");

    // Verify EXPLAIN ANALYZE executes the bounded narrow child dirty lookup
    // once as an InitPlan (not per outer Purchase row) and caps table:Expense
    // at 251 rows despite 260 queued rows.
    const explain = await db.execute<{ "QUERY PLAN": string }>(sql`
      EXPLAIN (ANALYZE, FORMAT TEXT)
      SELECT p.id, ${purchaseSnapshotOrLiveSql(
        sql`p.id`,
        sql`prs."expenseCount"`,
        sql`0`,
      )} AS cnt
      FROM "Purchase" p
    `);
    const planText = explain.rows.map((r) => r["QUERY PLAN"]).join("\n");
    expect(planText).toContain("InitPlan");
    expect(planText).toContain("rows=251 loops=1");
    expect(planText).toContain("Rows Removed by Filter: 1");
  });
});

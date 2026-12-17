import {
  type ExpenseId,
  type LedgerPartyId,
  type PurchaseId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  moneyToMinor,
  nullableWholeCentToMinor,
} from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { createPostgresPool } from "tooling/db/postgres-pool";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { expenseJointAllocationSql } from "~/domains/expense/server/repo/expense-project-allocation";
import {
  expenseSharesStoredOrLiveSql,
  refreshExpenseShares,
} from "~/domains/expense/server/repo/expense-share-store";
import {
  loadExpenseAllocations,
  loadExpenseAllocationsLive,
} from "~/domains/household-contribution/server/repo/allocation";
import { refreshExpenseContributions } from "~/domains/household-contribution/server/repo/expense-contribution-store";
import { readConvergence } from "~/domains/observability/server/repo/purchases";
import {
  purchaseScaffold,
  readPurchaseById,
} from "~/domains/purchase/server/repo/purchase";
import {
  computePurchaseReadSnapshotRowsSql,
  refreshPurchaseReadSnapshots,
  WAIVED_RECONCILIATION_SENTINEL,
} from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { readRetailerShortlist } from "~/domains/work/server/repo/retailer-shortlist";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  decision,
  decisionCurrentState,
  email,
  emailTrackingRef,
  expense,
  expenseAttribution,
  purchase,
  purchaseReadSnapshot,
  runOperation,
} from "~/server/db/schema";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import {
  deleteCapturedWrites,
  readCapturedWrites,
} from "~/server/generic/derived/repo/write-capture";
import { drainStoredDerived } from "~/server/testing/background-queue";

describe("PR 2 relational projections parity", () => {
  const ctx = withTestDb();

  it("matches live ExpenseShare and ExpenseContribution penny-for-penny (stored + dirty fallback)", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const partyA = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Alpha",
      kind: "member",
    });
    const partyB = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Beta",
      kind: "member",
    });

    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Hardware Co",
    });
    const projectA = await insertWithShortcode(db, "project", {
      name: "Synthetic Patio",
      defaultTrade: "building",
    });
    const projectB = await insertWithShortcode(db, "project", {
      name: "Synthetic Shed",
      defaultTrade: "electrical",
    });
    const spendingCat = await insertWithShortcode(db, "spendingCategory", {
      name: "Synthetic Supplies",
    });

    const purchaseRow = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-10",
      statedTotal: nullableWholeCentToMinor(108.05),
      defaultProjectId: projectA.id,
      spendingCategoryId: spendingCat.id,
    });

    // Principal items + purchase-level tax that allocates across principals.
    const itemA = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      projectId: projectA.id,
      name: "Synthetic Lumber",
      date: "2026-05-10",
      cost: nullableWholeCentToMinor(60),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const itemB = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      projectId: projectB.id,
      name: "Synthetic Wire",
      date: "2026-05-10",
      cost: nullableWholeCentToMinor(40),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const tax = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseRow.id,
      name: "Synthetic Tax",
      date: "2026-05-10",
      cost: nullableWholeCentToMinor(8.05),
      costType: "materials",
      lineKind: "tax",
      future: false,
    });
    const standalone = await insertWithShortcode(db, "expense", {
      projectId: projectA.id,
      spendingCategoryId: spendingCat.id,
      name: "Synthetic Permit Fee",
      date: "2026-05-11",
      cost: nullableWholeCentToMinor(33.33),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    // Weighted beneficiary attribution on itemA (70 / 30) and standalone (100% Alpha).
    await q.insert(expenseAttribution).values([
      {
        expenseId: itemA.id,
        role: "beneficiary",
        ledgerPartyId: partyA.id as LedgerPartyId,
        weight: 70,
      },
      {
        expenseId: itemA.id,
        role: "beneficiary",
        ledgerPartyId: partyB.id as LedgerPartyId,
        weight: 30,
      },
      {
        expenseId: standalone.id,
        role: "beneficiary",
        ledgerPartyId: partyA.id as LedgerPartyId,
        weight: 100,
      },
    ]);

    const expenseIds = [
      itemA.id,
      itemB.id,
      tax.id,
      standalone.id,
    ] as ExpenseId[];

    await drainStoredDerived(db);
    await refreshExpenseShares(db, expenseIds);
    await refreshExpenseContributions(db, expenseIds);

    // 1. Clean materialized read must match live SQL row-for-row and penny-for-penny.
    const rowSortKey = (row: Record<string, unknown>) =>
      [
        row.expenseId,
        row.principalExpenseId,
        row.projectId,
        row.spendingCategoryId,
        row.productCategoryId,
        row.basis,
      ]
        .map((v) => (v == null ? "" : String(v)))
        .join(":");
    const normalizeShareRows = (rows: Record<string, unknown>[]) =>
      [...rows].sort((a, b) => rowSortKey(a).localeCompare(rowSortKey(b)));

    const readSharesCompare = async () => {
      const [stored, live] = await Promise.all([
        q.execute<Record<string, unknown>>(
          sql`SELECT * FROM (${expenseSharesStoredOrLiveSql(expenseIds)}) s`,
        ),
        q.execute<Record<string, unknown>>(
          sql`SELECT * FROM (${expenseJointAllocationSql(expenseIds)}) l`,
        ),
      ]);
      return {
        stored: normalizeShareRows(stored.rows),
        live: normalizeShareRows(live.rows),
      };
    };

    const cleanShares = await readSharesCompare();
    expect(cleanShares.stored.length).toBeGreaterThan(0);
    expect(cleanShares.stored).toEqual(cleanShares.live);

    const [storedContrib, liveContrib] = await Promise.all([
      loadExpenseAllocations(db, { expenseIds }),
      loadExpenseAllocationsLive(db, { expenseIds }),
    ]);
    expect(storedContrib.length).toBeGreaterThan(0);
    expect(storedContrib).toEqual(liveContrib);

    // 2. Dirty mid-flight mutation (before drain runs) must still match live SQL!
    await q
      .update(expense)
      .set({ cost: moneyToMinor(75) })
      .where(eq(expense.id, itemA.id));

    const dirtyShares = await readSharesCompare();
    expect(dirtyShares.stored).toEqual(dirtyShares.live);

    const [dirtyContrib, dirtyLiveContrib] = await Promise.all([
      loadExpenseAllocations(db, { expenseIds }),
      loadExpenseAllocationsLive(db, { expenseIds }),
    ]);
    expect(dirtyContrib).toEqual(dirtyLiveContrib);
  });

  it("matches live PurchaseReadSnapshot including waived mismatch sentinel and dirty fallback", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const vendor = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Supply Store",
    });
    const matched = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: "2026-06-01",
      statedTotal: nullableWholeCentToMinor(50),
    });
    await insertWithShortcode(db, "expense", {
      purchaseId: matched.id,
      name: "Synthetic Box",
      date: "2026-06-01",
      cost: nullableWholeCentToMinor(50),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    const waived = await insertWithShortcode(db, "purchase", {
      vendorId: vendor.id,
      date: "2026-06-02",
      statedTotal: nullableWholeCentToMinor(80),
    });
    await insertWithShortcode(db, "expense", {
      purchaseId: waived.id,
      name: "Synthetic Cable",
      date: "2026-06-02",
      cost: nullableWholeCentToMinor(65),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    await setDataException(
      db,
      {
        entityId: parseShortcodeFor("purchase", waived.shortcode),
        check: "paperwork_mismatch",
        reason: "expected_mismatch",
        note: "Synthetic rounding variance",
      },
      ctx.actor,
    );

    await drainStoredDerived(db);
    await refreshPurchaseReadSnapshots(db, [
      matched.id as PurchaseId,
      waived.id as PurchaseId,
    ]);

    // Raw table stores the waived sentinel; SQL filter excludes waived mismatches.
    const [waivedSnap] = await q
      .select()
      .from(purchaseReadSnapshot)
      .where(eq(purchaseReadSnapshot.purchaseId, waived.id));
    expect(waivedSnap?.reconciliationStatus).toBe(
      WAIVED_RECONCILIATION_SENTINEL,
    );

    const { rows: liveRows } = await q.execute<Record<string, unknown>>(
      computePurchaseReadSnapshotRowsSql(
        sql`SELECT unnest(ARRAY[${matched.id}::uuid, ${waived.id}::uuid])`,
      ),
    );
    const [matchedSnap] = await q
      .select()
      .from(purchaseReadSnapshot)
      .where(eq(purchaseReadSnapshot.purchaseId, matched.id));
    const liveMatched = liveRows.find((r) => r.purchaseId === matched.id);
    expect(matchedSnap?.reconciliationStatus).toBe(
      liveMatched?.reconciliationStatus,
    );
    expect(matchedSnap?.expenseCount).toBe(Number(liveMatched?.expenseCount));
    expect(matchedSnap?.pricedExpenseTotalCents).toBe(
      BigInt(String(liveMatched?.pricedExpenseTotalCents)),
    );

    // Clean snapshot fast-path: reconciliation=mismatch excludes both matched and waived.
    const cleanMismatches = await purchaseScaffold.read(db, {
      filters: {
        ids: [matched.shortcode, waived.shortcode],
        reconciliation: "mismatch",
      },
      sorts: [{ orderBy: "date", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    expect(cleanMismatches.data).toEqual([]);

    // Retailer shortlist and convergence queries execute cleanly against snapshots.
    const [shortlist, convergence] = await Promise.all([
      readRetailerShortlist(db, {
        limit: 10,
        ordersPerRetailer: 5,
        includeReceiptOnly: false,
        lane: "laptop",
        order: "unitemized_amount",
      }),
      readConvergence(db),
    ]);
    expect(Array.isArray(shortlist.retailers)).toBe(true);
    expect(typeof convergence.total).toBe("number");

    // Mutating purchase statedTotal before drain triggers dirty fallback cleanly.
    await q
      .update(purchase)
      .set({ statedTotal: moneyToMinor(99) })
      .where(eq(purchase.id, matched.id));
    const dirtyMismatches = await purchaseScaffold.read(db, {
      filters: {
        ids: [matched.shortcode, waived.shortcode],
        reconciliation: "mismatch",
      },
      sorts: [{ orderBy: "date", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    expect(dirtyMismatches.data.map((row) => row.id)).toEqual([
      matched.shortcode,
    ]);
    const dirtyDetail = await readPurchaseById(db, matched.id);
    expect(dirtyDetail?.reconciliation).toBe("mismatch");
  });

  it("maintains DecisionCurrentState, RunOperation target columns, and EmailTrackingRef via triggers", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const party = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
    });

    const mail = await insertWithShortcode(db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-box",
      messageId: "synthetic-msg-1",
      checksum: "synthetic-checksum-1",
      status: "pending",
      trackingKeys: [
        { number: "1Z-999-AA1-01-2345-6784", carrier: "UPS" },
        { number: "short", carrier: "UPS" },
      ],
    });

    // EmailTrackingRef trigger extracts normalized >= 8-char tracking numbers.
    const refs = await q
      .select()
      .from(emailTrackingRef)
      .where(eq(emailTrackingRef.emailId, mail.id));
    expect(refs).toEqual([
      {
        emailId: mail.id,
        normalizedNumber: "1Z999AA10123456784",
        carrier: "UPS",
      },
    ]);

    // Updating trackingKeys replaces EmailTrackingRef rows automatically.
    await q
      .update(email)
      .set({
        trackingKeys: [{ number: "9400-1118-9922-3333", carrier: "USPS" }],
      })
      .where(eq(email.id, mail.id));
    const updatedRefs = await q
      .select()
      .from(emailTrackingRef)
      .where(eq(emailTrackingRef.emailId, mail.id));
    expect(updatedRefs).toEqual([
      {
        emailId: mail.id,
        normalizedNumber: "9400111899223333",
        carrier: "USPS",
      },
    ]);

    // DecisionCurrentState trigger tracks latest decision per (subject, channel, slot).
    const subject = `email:${mail.id}`;
    const [d1] = await q
      .insert(decision)
      .values({
        channel: "assignment",
        subject,
        slot: "classification",
        field: "classification",
        kind: "set",
        value: "related",
        actorKind: "system",
        at: new Date("2026-06-01T10:00:00Z"),
      })
      .returning();
    const [d2] = await q
      .insert(decision)
      .values({
        channel: "assignment",
        subject,
        slot: "classification",
        field: "classification",
        kind: "set",
        value: "unrelated",
        actorKind: "member",
        at: new Date("2026-06-01T11:00:00Z"),
      })
      .returning();
    if (!d1 || !d2) throw new Error("Expected synthetic decisions");

    const [current] = await q
      .select()
      .from(decisionCurrentState)
      .where(eq(decisionCurrentState.subject, subject));
    expect(current).toMatchObject({
      subject,
      subjectType: "email",
      subjectKey: mail.id,
      channel: "assignment",
      slot: "classification",
      decisionId: d2.id,
      value: "unrelated",
      actorKind: "member",
    });

    // Updating Decision directly at the Postgres level refreshes DecisionCurrentState
    // (app-level Drizzle queries enforce insert-only Decision writes).
    const rawPool = createPostgresPool({
      connectionString: ctx.databaseUrl,
      max: 1,
    });
    try {
      await rawPool.query(
        `UPDATE "Decision" SET value = '"related"'::jsonb WHERE id = $1`,
        [d2.id],
      );
      const [afterInPlaceUpdate] = await q
        .select()
        .from(decisionCurrentState)
        .where(eq(decisionCurrentState.subject, subject));
      expect(afterInPlaceUpdate).toMatchObject({
        decisionId: d2.id,
        value: "related",
      });

      // Moving d2's timestamp earlier than d1 promotes d1 back into DecisionCurrentState.
      await rawPool.query(
        `UPDATE "Decision" SET at = '2026-06-01T09:00:00Z' WHERE id = $1`,
        [d2.id],
      );
      const [afterDemotion] = await q
        .select()
        .from(decisionCurrentState)
        .where(eq(decisionCurrentState.subject, subject));
      expect(afterDemotion).toMatchObject({
        decisionId: d1.id,
        value: "related",
        actorKind: "system",
      });
    } finally {
      await rawPool.end();
    }

    // Deleting d1 restores d2 as the current state.
    await q.delete(decision).where(eq(decision.id, d1.id));
    const [afterDelete] = await q
      .select()
      .from(decisionCurrentState)
      .where(eq(decisionCurrentState.subject, subject));
    expect(afterDelete).toMatchObject({
      decisionId: d2.id,
      actorKind: "member",
    });

    // DerivedDirtyTarget monotonic version prevents concurrent write loss on deleteCapturedWrites.
    await drainStoredDerived(db);
    await q
      .update(email)
      .set({ status: "completed" })
      .where(eq(email.id, mail.id));
    const firstBatch = await readCapturedWrites(db, 100);
    const firstTarget = firstBatch.find(
      (row) => row.compute === "table:Email" && row.entityId === mail.id,
    );
    expect(firstTarget).toBeDefined();

    // Concurrent mutation updates the same row before the first drain deletes it.
    await q
      .update(email)
      .set({ status: "pending" })
      .where(eq(email.id, mail.id));

    await deleteCapturedWrites(db, firstBatch, async () => {});
    const remaining = await readCapturedWrites(db, 100);
    const preserved = remaining.find(
      (row) => row.compute === "table:Email" && row.entityId === mail.id,
    );
    expect(preserved).toBeDefined();
    expect(BigInt(preserved!.version)).toBeGreaterThan(
      BigInt(firstTarget!.version),
    );

    await deleteCapturedWrites(db, remaining, async () => {});
    const afterFinalDelete = await readCapturedWrites(db, 100);
    expect(
      afterFinalDelete.find(
        (row) => row.compute === "table:Email" && row.entityId === mail.id,
      ),
    ).toBeUndefined();

    // RunOperation trigger extracts targetEntityId, targetEntityKind, hasMailOutcome.
    const runRow = await insertWithShortcode(db, "run", {
      ledgerPartyId: party.id,
      actorLedgerPartyShortcode: party.shortcode,
      actorUserId: ctx.actor.userId,
      actorEmail: "synthetic@example.com",
      actorName: "synthetic",
      purpose: "mail_import",
      status: "completed",
      trigger: "manual",
    });
    const [op] = await q
      .insert(runOperation)
      .values({
        runId: runRow.id,
        operationId: "synthetic-op-1",
        kind: "target_outcome",
        inputFingerprint: "synthetic-fp-1",
        state: "completed",
        result: {
          target: { entityKind: "email", entityId: mail.id },
          mailOutcome: { outcome: "linked" },
        },
      })
      .returning();
    expect(op).toMatchObject({
      targetEntityId: mail.id,
      targetEntityKind: "email",
      hasMailOutcome: true,
    });
  });
});

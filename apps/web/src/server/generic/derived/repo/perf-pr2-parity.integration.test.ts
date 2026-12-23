import { type ExpenseId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { tradeSchema } from "@cubby/schemas/project";
import {
  spendingCategoryMappingMode,
  vendorSpendingProfile,
} from "@cubby/schemas/spending-classification";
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
import { readEmailMailKeysForMails } from "~/domains/purchase-import/server/repo/mail-rule-evidence";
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
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  decision,
  decisionCurrentState,
  email,
  emailTrackingRef,
  expense,
  expenseAttribution,
  orderMail,
  purchase,
  purchaseReadSnapshot,
  runOperation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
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
        ledgerPartyId: partyA.id,
        weight: 70,
      },
      {
        expenseId: itemA.id,
        role: "beneficiary",
        ledgerPartyId: partyB.id,
        weight: 30,
      },
      {
        expenseId: standalone.id,
        role: "beneficiary",
        ledgerPartyId: partyA.id,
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

  it("narrows Vendor and ProductCategory updates while keeping inserts non-broad and Project/SpendingCategory updates broad", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const mappedMode = sqlEnumConstant(
      spendingCategoryMappingMode,
      spendingCategoryMappingMode.enum.mapped,
    );
    const inheritMode = sqlEnumConstant(
      spendingCategoryMappingMode,
      spendingCategoryMappingMode.enum.inherit,
    );
    const singleCategory = sqlEnumConstant(
      vendorSpendingProfile,
      vendorSpendingProfile.enum.single_category,
    );
    const mixedRetail = sqlEnumConstant(
      vendorSpendingProfile,
      vendorSpendingProfile.enum.mixed_retail,
    );

    const catA = await insertWithShortcode(db, "spendingCategory", {
      name: "Synthetic Category A",
    });
    const catB = await insertWithShortcode(db, "spendingCategory", {
      name: "Synthetic Category B",
    });

    const rootCat1 = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Root 1",
    });
    const childCat1 = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Child 1",
      parentId: rootCat1.id,
    });
    const grandchildCat1 = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Grandchild 1",
      parentId: childCat1.id,
    });
    const rootCat2 = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Root 2",
    });
    const unrelatedCat = await insertWithShortcode(db, "productCategory", {
      name: "Synthetic Unrelated Cat",
    });

    await q.execute(
      sql`UPDATE "ProductCategory" SET "spendingCategoryMode" = ${mappedMode}, "spendingCategoryId" = ${catA.id} WHERE id IN (${rootCat1.id}, ${unrelatedCat.id})`,
    );
    await q.execute(
      sql`UPDATE "ProductCategory" SET "spendingCategoryMode" = ${mappedMode}, "spendingCategoryId" = ${catB.id} WHERE id = ${rootCat2.id}`,
    );
    await q.execute(
      sql`UPDATE "ProductCategory" SET "spendingCategoryMode" = ${inheritMode} WHERE id IN (${childCat1.id}, ${grandchildCat1.id})`,
    );

    const brand = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Brand Co",
    });
    const vendorTarget = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Target Vendor",
    });
    const vendorOther = await insertWithShortcode(db, "vendor", {
      name: "Synthetic Other Vendor",
    });
    await q.execute(
      sql`UPDATE "Vendor" SET "spendingProfile" = ${singleCategory}, "defaultSpendingCategoryId" = ${catA.id} WHERE id = ${vendorTarget.id}`,
    );
    await q.execute(
      sql`UPDATE "Vendor" SET "spendingProfile" = ${mixedRetail}, "defaultSpendingCategoryId" = ${catA.id} WHERE id = ${vendorOther.id}`,
    );

    const prodGrandchild = await insertWithShortcode(db, "product", {
      name: "Synthetic Grandchild Product",
      brandId: brand.id,
      categoryId: grandchildCat1.id,
    });
    const prodUnrelated = await insertWithShortcode(db, "product", {
      name: "Synthetic Unrelated Product",
      brandId: brand.id,
      categoryId: unrelatedCat.id,
    });

    const purchaseTarget = await insertWithShortcode(db, "purchase", {
      vendorId: vendorTarget.id,
      date: "2026-07-01",
      statedTotal: nullableWholeCentToMinor(55),
    });
    const purchaseOther = await insertWithShortcode(db, "purchase", {
      vendorId: vendorOther.id,
      date: "2026-07-02",
      statedTotal: nullableWholeCentToMinor(30),
    });

    const expTarget = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseTarget.id,
      productId: prodGrandchild.id,
      name: "Synthetic Target Line",
      date: "2026-07-01",
      cost: nullableWholeCentToMinor(50),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });
    const expTargetTax = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseTarget.id,
      name: "Synthetic Target Tax",
      date: "2026-07-01",
      cost: nullableWholeCentToMinor(5),
      costType: "materials",
      lineKind: "tax",
      future: false,
    });
    const expOther = await insertWithShortcode(db, "expense", {
      purchaseId: purchaseOther.id,
      productId: prodUnrelated.id,
      name: "Synthetic Other Line",
      date: "2026-07-02",
      cost: nullableWholeCentToMinor(30),
      costType: "materials",
      lineKind: "principal",
      future: false,
    });

    const expenseIds = [
      expTarget.id,
      expTargetTax.id,
      expOther.id,
    ] as ExpenseId[];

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

    const readShares = async () => {
      const res = await q.execute<Record<string, unknown>>(
        sql`SELECT * FROM (${expenseSharesStoredOrLiveSql(expenseIds)}) s`,
      );
      return normalizeShareRows(res.rows);
    };

    const readLive = async () => {
      const res = await q.execute<Record<string, unknown>>(
        sql`SELECT * FROM (${expenseJointAllocationSql(expenseIds)}) l`,
      );
      return normalizeShareRows(res.rows);
    };

    const expectParity = async () => {
      const [stored, live] = await Promise.all([readShares(), readLive()]);
      expect(stored).toEqual(live);
    };

    const expectDirtyNarrowParity = async (
      stored: Record<string, unknown>[],
      dirtyIds: readonly string[],
      unrelatedId: string,
      sentinelValue: string,
    ) => {
      const live = await readLive();
      expect(
        stored.filter((row) => dirtyIds.includes(String(row.expenseId))),
      ).toEqual(live.filter((row) => dirtyIds.includes(String(row.expenseId))));
      expect(centsFor(stored, unrelatedId)).toEqual([sentinelValue]);
    };

    const sentinel = "999999";
    const stampSentinels = async () => {
      await q.execute(
        sql`UPDATE "ExpenseShare" SET "attributedCents" = ${sentinel}::bigint WHERE "expenseId" = ANY(${uuidArrayParam(expenseIds)})`,
      );
    };
    const centsFor = (rows: Record<string, unknown>[], id: string) =>
      rows
        .filter((row) => row.expenseId === id)
        .map((row) => String(row.attributedCents));

    const resetClean = async () => {
      await drainStoredDerived(db);
      await refreshExpenseShares(db, expenseIds);
    };

    await resetClean();
    await expectParity();

    // 1. Vendor update on spendingProfile: target + sibling recompute live with parity; unrelated stays stored.
    await stampSentinels();
    await q.execute(
      sql`UPDATE "Vendor" SET "spendingProfile" = ${mixedRetail} WHERE id = ${vendorTarget.id}`,
    );
    const afterVendorUpdate = await readShares();
    expect(centsFor(afterVendorUpdate, expTarget.id)).not.toContain(sentinel);
    expect(centsFor(afterVendorUpdate, expTargetTax.id)).not.toContain(
      sentinel,
    );
    await expectDirtyNarrowParity(
      afterVendorUpdate,
      [expTarget.id, expTargetTax.id],
      expOther.id,
      sentinel,
    );
    await resetClean();
    await expectParity();

    // 2. Vendor insert: dirty_broad stays false and nothing recomputes live.
    await stampSentinels();
    await insertWithShortcode(db, "vendor", {
      name: "Synthetic New Vendor",
    });
    const afterVendorInsert = await readShares();
    expect(centsFor(afterVendorInsert, expTarget.id)).toEqual([sentinel]);
    expect(centsFor(afterVendorInsert, expTargetTax.id)).toEqual([sentinel]);
    expect(centsFor(afterVendorInsert, expOther.id)).toEqual([sentinel]);
    await resetClean();

    // 3. ProductCategory parentId update: grandchild descendant + sibling recompute live; unrelated stays stored.
    await stampSentinels();
    await q.execute(
      sql`UPDATE "ProductCategory" SET "parentId" = ${rootCat2.id} WHERE id = ${childCat1.id}`,
    );
    const afterReparent = await readShares();
    expect(centsFor(afterReparent, expTarget.id)).not.toContain(sentinel);
    expect(centsFor(afterReparent, expTargetTax.id)).not.toContain(sentinel);
    await expectDirtyNarrowParity(
      afterReparent,
      [expTarget.id, expTargetTax.id],
      expOther.id,
      sentinel,
    );
    await resetClean();
    await expectParity();

    // 4. ProductCategory spendingCategoryId update: depth-2 descendant + sibling recompute live; unrelated stays stored.
    await stampSentinels();
    await q.execute(
      sql`UPDATE "ProductCategory" SET "spendingCategoryId" = ${catA.id} WHERE id = ${rootCat2.id}`,
    );
    const afterCategoryMap = await readShares();
    expect(centsFor(afterCategoryMap, expTarget.id)).not.toContain(sentinel);
    expect(centsFor(afterCategoryMap, expTargetTax.id)).not.toContain(sentinel);
    await expectDirtyNarrowParity(
      afterCategoryMap,
      [expTarget.id, expTargetTax.id],
      expOther.id,
      sentinel,
    );
    await resetClean();
    await expectParity();

    // 5. ProductCategory insert and SpendingCategory insert: dirty_broad stays false.
    await stampSentinels();
    await insertWithShortcode(db, "productCategory", {
      name: "Synthetic New ProductCategory",
    });
    await insertWithShortcode(db, "spendingCategory", {
      name: "Synthetic New SpendingCategory",
    });
    const afterCatInserts = await readShares();
    expect(centsFor(afterCatInserts, expTarget.id)).toEqual([sentinel]);
    expect(centsFor(afterCatInserts, expTargetTax.id)).toEqual([sentinel]);
    expect(centsFor(afterCatInserts, expOther.id)).toEqual([sentinel]);
    await resetClean();

    // 6. Project insert: still broad, exact parity.
    await stampSentinels();
    const newProject = await insertWithShortcode(db, "project", {
      name: "Synthetic Broad Project",
      defaultTrade: "building",
    });
    const afterProjectInsert = await readShares();
    expect(centsFor(afterProjectInsert, expOther.id)).not.toContain(sentinel);
    await expectParity();
    await resetClean();

    // 7. Project update: still broad, exact parity.
    await stampSentinels();
    await q.execute(
      sql`UPDATE "Project" SET "defaultTrade" = ${sqlEnumConstant(tradeSchema, tradeSchema.enum.electrical)} WHERE id = ${newProject.id}`,
    );
    const afterProjectUpdate = await readShares();
    expect(centsFor(afterProjectUpdate, expOther.id)).not.toContain(sentinel);
    await expectParity();
    await resetClean();

    // 8. SpendingCategory update: still broad, exact parity.
    await stampSentinels();
    await q.execute(
      sql`UPDATE "SpendingCategory" SET "groupOnly" = true WHERE id = ${catA.id}`,
    );
    const afterSpendingCatUpdate = await readShares();
    expect(centsFor(afterSpendingCatUpdate, expOther.id)).not.toContain(
      sentinel,
    );
    await expectParity();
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
    await refreshPurchaseReadSnapshots(db, [matched.id, waived.id]);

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

  it("maintains DecisionCurrentState via trigger, RunOperation target columns via generated columns, and EmailTrackingRef via owning app writer", async () => {
    const db = ctx.db;
    const q = getDb(db);

    const party = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
    });

    const [sourceMail] = await q
      .insert(orderMail)
      .values({
        ledgerPartyId: party.id,
        rawChecksum: "synthetic-checksum-1",
      })
      .returning({ id: orderMail.id });
    if (!sourceMail) throw new Error("Expected synthetic OrderMail");

    const mail = await insertWithShortcode(db, "email", {
      ledgerPartyId: party.id,
      orderMailId: sourceMail.id,
      mailboxId: "synthetic-box",
      messageId: "synthetic-msg-1",
      checksum: "synthetic-checksum-1",
      status: "pending",
    });

    // Owning app writer (readEmailMailKeysForMails) extracts normalized >= 8-char tracking numbers into EmailTrackingRef.
    await readEmailMailKeysForMails(db, [
      {
        id: sourceMail.id,
        rawChecksum: "synthetic-checksum-1",
        subject: "Shipped via UPS",
        content: {
          bodyText: "Tracking number 1Z999AA10123456784 is on the way.",
          bodyHtml: null,
          snippet: null,
        },
        sender: "ship@synthetic.test",
      },
    ]);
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

    // Clearing mailKeysChecksum + re-running readEmailMailKeysForMails replaces EmailTrackingRef rows transactionally.
    await q
      .update(email)
      .set({ mailKeysChecksum: null })
      .where(eq(email.id, mail.id));
    await readEmailMailKeysForMails(db, [
      {
        id: sourceMail.id,
        rawChecksum: "synthetic-checksum-1",
        subject: "Shipped via USPS",
        content: {
          bodyText: "USPS tracking 9400 1118 9922 3333 4444 55 is ready.",
          bodyHtml: null,
          snippet: null,
        },
        sender: "ship@synthetic.test",
      },
    ]);
    const updatedRefs = await q
      .select()
      .from(emailTrackingRef)
      .where(eq(emailTrackingRef.emailId, mail.id));
    expect(updatedRefs).toEqual([
      {
        emailId: mail.id,
        normalizedNumber: "9400111899223333444455",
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

    // RunOperation STORED generated columns extract targetEntityId, targetEntityKind, and hasMailOutcome without a trigger.
    const runRow = await insertWithShortcode(db, "run", {
      ledgerPartyId: party.id,
      actorLedgerPartyShortcode: party.shortcode,
      actorUserId: ctx.actor.userId,
      actorEmail: "synthetic@example.com",
      actorName: "synthetic",
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      status: "completed",
      trigger: "manual",
    });
    const insertedOps = await q
      .insert(runOperation)
      .values([
        {
          runId: runRow.id,
          operationId: "synthetic-op-1",
          kind: "target_outcome",
          inputFingerprint: "synthetic-fp-1",
          state: "completed",
          result: {
            target: { entityKind: "email", entityId: mail.id },
            mailOutcome: { outcome: "linked" },
          },
        },
        {
          runId: runRow.id,
          operationId: "synthetic-op-malformed",
          kind: "target_outcome",
          inputFingerprint: "synthetic-fp-2",
          state: "completed",
          result: {
            target: { entityKind: "", entityId: "not-a-uuid" },
            mailOutcome: null,
          },
        },
        {
          runId: runRow.id,
          operationId: "synthetic-op-non-object",
          kind: "target_outcome",
          inputFingerprint: "synthetic-fp-3",
          state: "completed",
          result: ["non-object"],
        },
      ])
      .returning();
    expect(insertedOps).toMatchObject([
      {
        operationId: "synthetic-op-1",
        targetEntityId: mail.id,
        targetEntityKind: "email",
        hasMailOutcome: true,
      },
      {
        operationId: "synthetic-op-malformed",
        targetEntityId: null,
        targetEntityKind: null,
        hasMailOutcome: false,
      },
      {
        operationId: "synthetic-op-non-object",
        targetEntityId: null,
        targetEntityKind: null,
        hasMailOutcome: false,
      },
    ]);
  });
});

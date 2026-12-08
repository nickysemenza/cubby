import { type FinancialAccountSourceAlias } from "@cubby/schemas/financial-account";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { testShortcode } from "@cubby/schemas/testing";
import { and, eq, sql } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { getDb } from "~/server/db/helpers/core";
import {
  createFinancialAccount,
  financialAccountScaffold,
  updateFinancialAccount,
} from "~/server/domains/financial-account/repo/financial-account";
import { allocationIntegrityDefectSql } from "~/server/domains/financial-transaction/repo/financial-allocation-integrity";
import { createLedgerParty } from "~/server/domains/ledger-party/repo/ledger-party";
import {
  deletePurchases,
  readPurchaseById,
  linkExpensesToPurchase,
  mergePurchases,
} from "~/server/domains/purchase/repo/purchase";
import {
  recordSourceTransactionRecords,
  updateSourceTransactionRecords,
} from "~/server/domains/transaction-import/repo/source-transaction-record";
import { listSourceTransactionRecords } from "~/server/domains/transaction-import/repo/source-transaction-record.fixtures";
import {
  findOrCreateVendor,
  readVendorById,
} from "~/server/domains/vendor/repo/vendor";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { deleteThroughKernel } from "~/server/testing/entity-kernel";

import {
  createFinancialTransaction,
  financialTransactionScaffold,
  updateFinancialTransaction,
} from "./financial-transaction";

function requireTestValue<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) throw new Error(message);
  return value;
}

const account = (name: string, aliases: FinancialAccountSourceAlias[] = []) =>
  buildEntity("financialAccount", {
    name,
    identity: { kind: "credit_card", network: "visa" },
    cardNumbers: [
      {
        last4: "1234",
        kind: "primary",
        validFrom: null,
        validTo: null,
        note: null,
      },
    ],
    sourceAliases: aliases,
  });

describe("financial repositories — critical invariants", () => {
  const ctx = withTestDb();

  it("serializes concurrent account alias claims", async () => {
    const results = await Promise.allSettled([
      createFinancialAccount(
        ctx.db,
        account("Concurrent Visa A", [
          {
            source: "concurrency-test",
            alias: "Visa A",
            externalAccountId: "shared-account",
          },
        ]),
        ctx.actor,
      ),
      createFinancialAccount(
        ctx.db,
        account("Concurrent Visa B", [
          {
            source: "concurrency-test",
            alias: "Visa B",
            externalAccountId: "shared-account",
          },
        ]),
        ctx.actor,
      ),
    ]);

    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      reason: {
        reason: "FINANCIAL_ACCOUNT_SOURCE_ALIAS_CONFLICT",
      },
    });
  });

  it("serializes concurrent transaction source-reference claims", async () => {
    const createdAccount = (
      await createFinancialAccount(
        ctx.db,
        account("Concurrent transaction Visa"),
        ctx.actor,
      )
    ).output;
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "concurrency-test",
          label: "Synthetic source",
          fingerprint: "synthetic-race",
        },
        rows: [
          {
            rowPosition: 1,
            accountDescriptor: "Synthetic account",
            statementDate: "2026-01-01",
            providerAmount: -10,
            rawDescription: "Synthetic occurrence",
          },
        ],
      }),
      ctx.actor,
    );
    const [source] = (await listSourceTransactionRecords(ctx.db, {})).data;
    if (!source) throw new Error("Synthetic source missing");
    await updateSourceTransactionRecords(
      ctx.db,
      {
        selector: { source: source.source, externalIds: [source.externalId] },
        data: { accountId: createdAccount.id },
      },
      ctx.actor,
    );
    const input = (amount: number) =>
      buildEntity("financialTransaction", {
        accountId: createdAccount.id,
        kind: "purchase",
        status: "pending",
        amount,
        sourceRefs: [{ source: source.source, externalId: source.chargeKey }],
      });

    const results = await Promise.allSettled([
      createFinancialTransaction(ctx.db, input(10), ctx.actor),
      createFinancialTransaction(ctx.db, input(10), ctx.actor),
    ]);

    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      reason: {
        reason: "FINANCIAL_TRANSACTION_SOURCE_REF_CONFLICT",
      },
    });
  });

  // Regression: these enum filters were built as sql`col = ANY(${array})`.
  // Drizzle expands a JS array in a template into a row constructor, so the
  // query went out as `= ANY(($1))` and postgres rejected it — every filtered
  // list 500'd, in both the single-value and the multi-value form.

  // Regression: `accountId`/`purchaseId` are `oneOrMany`, so a mixed batch of
  // real and bogus codes is reachable from the list API and MCP. This must
  // narrow to what resolves (matching every other list filter's
  // `resolveAllPresent` convention — locationList, productScaffold) rather than
  // silently drop the bogus code AND rather than widen to an unfiltered
  // query. An all-bogus batch still yields nothing, same as before.

  // `oneOrMany`'s array branch has no `.min(1)`, so `[]` is valid filter input
  // and reaches the repo. It must mean "no constraint on that field" — never
  // "no constraint at all", which is what an empty cross-product silently
  // produced when it collapsed `or()` to undefined.

  /**
   * `SourceTransactionRecord.accountId` is declared `block` in
   * DECLARED_EDGE_DELETE_POLICIES.financialAccount, and it is the one edge in the
   * lifecycle registry that fails OPEN. The FK is nullable, so a missing guard
   * does not throw — the account simply vanishes while live triaged rows keep
   * pointing at it, silently discarding the triage judgment that put them
   * there. The comment on the guard records that this check was declared with
   * nothing enforcing it once already ("neither this guard nor the preview
   * queried the table") and was fixed with no regression test. Zero accounts
   * have ever been deleted in production, so the path has never run for real.
   *
   * Deliberately a separate account from the transactions test below: reusing
   * that one would trip the `FinancialTransaction.financialAccountId` block
   * (`ENTITY_DELETE_BLOCKED`) first and leave this policy unexercised.
   */
  it("blocks account deletion while a live statement row still points at it", async () => {
    const acct = (
      await createFinancialAccount(
        ctx.db,
        account("Statement-blocked"),
        ctx.actor,
      )
    ).output;
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "block-guard.csv",
          fingerprint: "fp-block-guard",
          dateKind: "transaction",
          rowCountDeclared: 1,
          notes: null,
        },
        rows: [
          {
            rowPosition: 1,
            accountDescriptor: "Blocked Card",
            statementDate: "2026-05-04",
            providerAmount: -10,
            merchant: "Acme",
            rawDescription: "ACME",
            sourceCategory: null,
            providerStatus: "posted",
            providerNotes: null,
          },
        ],
        dryRun: false,
      }),
      ctx.actor,
    );
    const row = (await listSourceTransactionRecords(ctx.db, {})).data[0];
    expect(row).toBeDefined();
    await updateSourceTransactionRecords(
      ctx.db,
      {
        selector: { source: "monarch", externalIds: [row!.externalId] },
        data: { accountId: acct.id },
      },
      ctx.actor,
    );

    await expect(
      deleteThroughKernel(ctx.db, ctx.actor, "financialAccount", [acct.id]),
    ).rejects.toMatchObject({
      reason: "ENTITY_DELETE_BLOCKED",
    });
    // The child survives with its triage intact — the half a fail-open guard
    // would destroy.
    const stillThere = (await listSourceTransactionRecords(ctx.db, {})).data[0];
    expect(stillThere?.accountId).toBe(acct.id);

    // Clearing the blocker lets the same delete through, so the guard is
    // narrow rather than a blanket refusal.
    await updateSourceTransactionRecords(
      ctx.db,
      {
        selector: { source: "monarch", externalIds: [row!.externalId] },
        data: { accountId: null },
      },
      ctx.actor,
    );
    await expect(
      deleteThroughKernel(ctx.db, ctx.actor, "financialAccount", [acct.id]),
    ).resolves.toBeDefined();
  });

  it("blocks account deletion, retains ambiguous aliases, and preserves purchase-only updates", async () => {
    const member = await createRepoEntity(ctx, "ledgerParty", {
      kind: "member",
      name: "Synthetic claim owner",
    });
    const a = (
      await createFinancialAccount(
        ctx.db,
        {
          ...account("Visa", [
            { source: "statement", alias: "Visa", externalAccountId: "acct-1" },
          ]),
          ledgerPartyId: member.output.id,
        },
        ctx.actor,
      )
    ).output;
    await expect(
      createFinancialAccount(
        ctx.db,
        account("Duplicate", [
          { source: "statement", alias: "Other", externalAccountId: "acct-1" },
        ]),
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      reason: "FINANCIAL_ACCOUNT_SOURCE_ALIAS_CONFLICT",
    });
    const vendorId = await findOrCreateVendor(ctx.db, "Finance test vendor");
    const purchase = (
      await createRepoEntity(ctx, "purchase", {
        date: "2024-01-15",
        vendorId: (await readVendorById(ctx.db, vendorId)).id,
        orderId: "finance-1",
      })
    ).output;
    const tx = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: a.id,
        purchaseId: purchase.id,
        kind: "purchase",
        status: "pending",
        amount: 10,
        sourceRefs: [{ source: "statement", externalId: "tx-1" }],
      })
    ).output;
    await expect(
      deleteThroughKernel(ctx.db, ctx.actor, "financialAccount", [a.id]),
    ).rejects.toMatchObject({
      reason: "ENTITY_DELETE_BLOCKED",
    });
    await expect(
      createRepoEntity(ctx, "financialTransaction", {
        accountId: a.id,
        kind: "purchase",
        status: "pending",
        amount: 10,
        sourceRefs: [{ source: "statement", externalId: "tx-1" }],
      }),
    ).rejects.toMatchObject({
      reason: "FINANCIAL_TRANSACTION_SOURCE_REF_CONFLICT",
    });
    await expect(
      updateFinancialTransaction(
        ctx.db,
        tx.id,
        { status: "posted" },
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      reason: "FINANCIAL_TRANSACTION_POSTED_DATE_REQUIRED",
    });
    const updated = await updateFinancialTransaction(
      ctx.db,
      tx.id,
      { purchaseId: null },
      ctx.actor,
    );
    expect(updated.output.purchaseId).toBeNull();

    // A retained predecessor alias can conflict even though new duplicate references are refused.
    const { financialEvidenceAlias } = await import("~/server/db/schema");
    const { resolveOrThrow } =
      await import("~/server/generic/shortcode/repo/shortcode-resolver");
    const { changed, needsYou, reconcileNow } =
      await import("~/server/kernel/api");
    const { keepTransactionReference } =
      await import("~/server/domains/financial-transaction/service/source-ref-keeper");
    const secondMember = await createRepoEntity(ctx, "ledgerParty", {
      kind: "member",
      name: "Synthetic second owner",
    });
    const secondAccount = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic private cash",
      identity: { kind: "cash" },
      ledgerPartyId: secondMember.output.id,
    });
    const other = await createRepoEntity(ctx, "financialTransaction", {
      accountId: secondAccount.output.id,
      kind: "purchase",
      status: "pending",
      amount: 10,
    });
    const [alias] = await getDb(ctx.db)
      .insert(financialEvidenceAlias)
      .values({
        source: "statement",
        value: "tx-1",
        kind: "transaction_ref",
        historicalTransactionId: other.entityId,
        provenanceKey: "legacy:synthetic-claim",
        provenance: { kind: "legacy_reference" },
        scopeEvidence: {},
      })
      .returning();
    await changed(ctx.db, {
      table: financialEvidenceAlias,
      ids: [alias!.id],
      columns: [],
    });
    const scopes = await getDb(ctx.db).execute<{
      kind: string;
      key: string;
    }>(sql`
      SELECT "scopeKind" AS kind, "scopeKey" AS key FROM "ScopeDirty"
      WHERE "scopeKind" = 'bankEvent' AND "scopeKey" LIKE 'work:transaction-ref:%'`);
    await reconcileNow(ctx.db, scopes.rows);
    const visible = async (memberPartyId = member.entityId) =>
      (
        await needsYou(ctx.db, {
          memberPartyId,
          entities: ["financialTransaction"],
        })
      ).items.filter((item) =>
        item.actions.some(
          (answer) => answer.field === "transactionReferenceKeeper",
        ),
      );
    expect(await visible()).toEqual([]);
    expect(await visible(secondMember.entityId)).toEqual([]);
    await updateFinancialAccount(
      ctx.db,
      secondAccount.output.id,
      { ledgerPartyId: member.output.id },
      ctx.actor,
    );
    const [question] = await visible();
    expect(question?.actions).toHaveLength(2);
    const keepId = await resolveOrThrow(ctx.db, "financialTransaction", tx.id);
    const actionValue = question?.actions.find(
      (action) => action.subject === `financialTransaction:${keepId}`,
    )?.value;
    await expect(
      keepTransactionReference(ctx.db, ctx.actor, null, actionValue, keepId),
    ).rejects.toMatchObject({
      reason: "HOUSEHOLD_MEMBER_REQUIRED",
    });
    await keepTransactionReference(
      ctx.db,
      ctx.actor,
      member.entityId,
      actionValue,
      keepId,
    );
    expect(await visible()).toEqual([]);
    const [retiredAlias] = await getDb(ctx.db)
      .select()
      .from(financialEvidenceAlias)
      .where(eq(financialEvidenceAlias.id, alias!.id));
    expect(retiredAlias?.deletedAt).toBeInstanceOf(Date);
    expect(
      await getDb(ctx.db).execute(
        sql`
      SELECT changes->'sourceRefs' AS refs FROM "AuditLog"
      WHERE "entityId" = ${other.entityId} AND action = ${"update"} AND changes ? 'sourceRefs'
    `,
        "objects",
      ),
    ).toEqual([
      {
        refs: { from: [{ source: "statement", externalId: "tx-1" }], to: [] },
      },
    ]);

    for (const filters of [
      { accountId: testShortcode("financialAccount", "FAC-2222") },
      { purchaseId: testShortcode("purchase", "PUR-2222") },
    ]) {
      const filtered = await financialTransactionScaffold.read(ctx.db, {
        filters,
        sorts: [],
        pagination: {
          pageIndex: 0,
          pageSize: 100,
        },
      });
      expect(filtered).toMatchObject({ data: [], count: 0 });
    }
  });

  it("reconciles settlement separately from Expense spend and re-points/detaches transactions", async () => {
    const a = (
      await createFinancialAccount(ctx.db, account("Reconcile Visa"), ctx.actor)
    ).output;
    const vendorId = await findOrCreateVendor(ctx.db, "Reconcile Vendor");
    const { readVendorById } =
      await import("~/server/domains/vendor/repo/vendor");
    const vendor = await readVendorById(ctx.db, vendorId);
    const p1 = (
      await createRepoEntity(ctx, "purchase", {
        date: "2024-01-15",
        vendorId: vendor.id,
        orderId: null,
      })
    ).output;
    const p2 = (
      await createRepoEntity(ctx, "purchase", {
        date: "2024-01-15",
        vendorId: vendor.id,
        orderId: "settle-2",
      })
    ).output;
    const expense = await createRepoEntity(ctx, "expense", {
      date: "2024-01-15",
      name: "settlement line",
      trade: "other",
      costType: "materials",
      cost: 10,
      vendor: "Reconcile Vendor",
      orderId: null,
      future: false,
    });
    await linkExpensesToPurchase(
      ctx.db,
      { purchaseId: p1.id, expenseIds: [expense.output.id] },
      ctx.actor,
    );
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: a.id,
      purchaseId: p1.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-01-01",
      amount: 10,
    });
    const p1Uuid = parseEntityId(
      "purchase",
      requireTestValue(
        await resolveLiveShortcode(ctx.db, p1.id, "purchase"),
        "Expected the first purchase shortcode to resolve.",
      ),
    );
    expect(
      (await readPurchaseById(ctx.db, p1Uuid)).financialReconciliation.status,
    ).toBe("match");
    await mergePurchases(
      ctx.db,
      { keepId: p1.id, mergeIds: [p2.id] },
      ctx.actor,
    );
    await deletePurchases(ctx.db, [p1.id], ctx.actor);
    const txs = await (
      await import("./financial-transaction")
    ).financialTransactionScaffold.read(ctx.db, {
      filters: { purchasePresenceFilter: "none" },
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 100 },
    });
    expect(txs.data.some((row) => row.purchaseId === null)).toBe(true);
  });

  it("reports unknown, pending, and mismatch in cents while excluding void and deleted evidence", async () => {
    const a = (
      await createFinancialAccount(ctx.db, account("Status Visa"), ctx.actor)
    ).output;
    const vendorId = await findOrCreateVendor(ctx.db, "Status Vendor");
    const vendor = await readVendorById(ctx.db, vendorId);

    const makePurchaseWithExpense = async (
      orderId: string,
      cost: number | null,
    ) => {
      const purchase = (
        await createRepoEntity(ctx, "purchase", {
          date: "2024-01-15",
          vendorId: vendor.id,
          orderId,
        })
      ).output;
      const line = await createRepoEntity(ctx, "expense", {
        date: "2024-01-15",
        name: `line ${orderId}`,
        trade: "other",
        costType: "materials",
        cost,
        vendor: vendor.name,
        orderId,
        future: false,
      });
      await linkExpensesToPurchase(
        ctx.db,
        { purchaseId: purchase.id, expenseIds: [line.output.id] },
        ctx.actor,
      );
      const uuid = parseEntityId(
        "purchase",
        requireTestValue(
          await resolveLiveShortcode(ctx.db, purchase.id, "purchase"),
          "Expected the purchase shortcode to resolve.",
        ),
      );
      return { purchase, uuid };
    };

    const unknown = await makePurchaseWithExpense("status-unknown", 10);
    expect(
      (await readPurchaseById(ctx.db, unknown.uuid)).financialReconciliation,
    ).toMatchObject({ status: "unknown", delta: null, transactionCount: 0 });

    const unpriced = await makePurchaseWithExpense("status-unpriced", null);
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: a.id,
      purchaseId: unpriced.purchase.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-01-01",
      amount: 5,
    });
    expect(
      (await readPurchaseById(ctx.db, unpriced.uuid)).financialReconciliation,
    ).toMatchObject({ status: "unknown", delta: null, transactionCount: 1 });

    // A payment schedule part-way through: one payment posted, one still
    // planned. Settlement must compare against the INCURRED expense only —
    // a `future: true` row cannot have settled, so counting it would report a
    // mismatch for a purchase behaving exactly as intended.
    const schedule = await makePurchaseWithExpense("status-schedule", 100);
    const plannedLine = await createRepoEntity(ctx, "expense", {
      date: "2027-01-15",
      name: "status-schedule planned payment",
      trade: "other",
      costType: "materials",
      cost: 400,
      future: true,
    });
    await linkExpensesToPurchase(
      ctx.db,
      { purchaseId: schedule.purchase.id, expenseIds: [plannedLine.output.id] },
      ctx.actor,
    );
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: a.id,
      purchaseId: schedule.purchase.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-01-01",
      amount: 100,
    });
    const scheduled = await readPurchaseById(ctx.db, schedule.uuid);
    // The displayed total still carries the whole commitment...
    expect(scheduled.expenseTotal).toBe(500);
    // ...but settlement only answers for the $100 actually incurred.
    expect(scheduled.financialReconciliation).toMatchObject({
      status: "match",
      delta: 0,
      postedTotal: 100,
    });

    const pending = await makePurchaseWithExpense("status-pending", 51.49);
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: a.id,
      purchaseId: pending.purchase.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-01-01",
      amount: 60.56,
    });
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: a.id,
      purchaseId: pending.purchase.id,
      kind: "refund",
      status: "expected",
      transactionDate: "2026-01-02",
      amount: -9.07,
    });
    expect(
      (await readPurchaseById(ctx.db, pending.uuid)).financialReconciliation,
    ).toMatchObject({
      status: "pending",
      postedTotal: 60.56,
      projectedTotal: 51.49,
      postedRefundTotal: 0,
      outstandingTransactionCount: 1,
    });

    const adjusted = await makePurchaseWithExpense(
      "status-refund-adjusted",
      199.26,
    );
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: a.id,
      purchaseId: adjusted.purchase.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-01-03",
      amount: 326.36,
    });
    const refunds = [
      { postedDate: "2026-01-04", amount: -100 },
      { postedDate: "2026-01-05", amount: -27.1 },
    ];
    for (const { postedDate, amount } of refunds) {
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: a.id,
        purchaseId: adjusted.purchase.id,
        kind: "refund",
        status: "posted",
        postedDate,
        amount,
      });
    }
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: a.id,
      purchaseId: adjusted.purchase.id,
      kind: "refund",
      status: "void",
      amount: -999,
    });
    const deletedRefund = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: a.id,
        purchaseId: adjusted.purchase.id,
        kind: "refund",
        status: "posted",
        postedDate: "2026-01-06",
        amount: -999,
      })
    ).output;
    await deleteThroughKernel(ctx.db, ctx.actor, "financialTransaction", [
      deletedRefund.id,
    ]);
    const adjustedReconciliation = (
      await readPurchaseById(ctx.db, adjusted.uuid)
    ).financialReconciliation;
    expect(adjustedReconciliation).toMatchObject({
      status: "match",
      postedRefundTotal: -127.1,
      transactionCount: 3,
    });
    expect(adjustedReconciliation.postedTotal).toBeCloseTo(199.26);
    expect(adjustedReconciliation.projectedTotal).toBeCloseTo(199.26);

    const mismatch = await makePurchaseWithExpense("status-mismatch", 10);
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: a.id,
      purchaseId: mismatch.purchase.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-01-03",
      amount: 12,
    });
    const voided = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: a.id,
        purchaseId: mismatch.purchase.id,
        kind: "adjustment",
        status: "void",
        amount: 999,
      })
    ).output;
    const deleted = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: a.id,
        purchaseId: mismatch.purchase.id,
        kind: "adjustment",
        status: "posted",
        postedDate: "2026-01-04",
        amount: -2,
      })
    ).output;
    await deleteThroughKernel(ctx.db, ctx.actor, "financialTransaction", [
      deleted.id,
    ]);
    const result = await readPurchaseById(ctx.db, mismatch.uuid);
    expect(result.expenseTotal).toBe(10);
    expect(result.financialReconciliation).toMatchObject({
      status: "mismatch",
      transactionCount: 1,
      postedTotal: 12,
      projectedTotal: 12,
      delta: 2,
    });
    expect(voided.status).toBe("void");
  });

  it("settles a disposal with an income payout and holds the sign rule on every path", async () => {
    const a = (
      await createFinancialAccount(
        ctx.db,
        account("Payout Checking"),
        ctx.actor,
      )
    ).output;
    const vendorId = await findOrCreateVendor(ctx.db, "Payout Marketplace");
    const vendor = await readVendorById(ctx.db, vendorId);

    // A disposal: a Purchase whose Expense is negative, settled net of fees.
    const sale = (
      await createRepoEntity(ctx, "purchase", {
        date: "2026-07-13",
        vendorId: vendor.id,
        orderId: "payout-sale-1",
        statedTotal: -140.22,
      })
    ).output;
    const proceeds = await createRepoEntity(ctx, "expense", {
      date: "2026-07-13",
      name: "nailer selling",
      trade: "other",
      costType: "tools",
      cost: -140.22,
      vendor: vendor.name,
      orderId: "payout-sale-1",
      future: false,
    });
    await linkExpensesToPurchase(
      ctx.db,
      { purchaseId: sale.id, expenseIds: [proceeds.output.id] },
      ctx.actor,
    );
    const saleUuid = parseEntityId(
      "purchase",
      requireTestValue(
        await resolveLiveShortcode(ctx.db, sale.id, "purchase"),
        "Expected the sale purchase shortcode to resolve.",
      ),
    );

    // The payout is an inflow recorded as income, and it may link.
    const payout = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: a.id,
        purchaseId: sale.id,
        kind: "income",
        status: "posted",
        postedDate: "2026-07-16",
        amount: -140.22,
        sourceRefs: [{ source: "statement", externalId: "payout-1" }],
      })
    ).output;
    expect(payout.purchaseId).toBe(sale.id);

    const settled = await readPurchaseById(ctx.db, saleUuid);
    expect(settled.financialReconciliation).toMatchObject({
      status: "match",
      delta: 0,
      postedTotal: -140.22,
      transactionCount: 1,
      // income is settlement evidence but never a refund — keeping these apart
      // is why the payout is not filed as kind "refund".
      postedRefundTotal: 0,
    });
    expect(settled.reconciliation).toBe("match");

    // Update path: a linked payout may not flip to an outflow. This path is
    // guarded only by the repo check — the update schema carries no refinement.
    await expect(
      updateFinancialTransaction(
        ctx.db,
        payout.id,
        { amount: 140.22 },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    // Update path: a kind outside the allowlist may not stay linked.
    await expect(
      updateFinancialTransaction(ctx.db, payout.id, { kind: "fee" }, ctx.actor),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    // A raw SQL caller cannot bypass the reconciler's ownership boundary.
    await expect(
      getDb(ctx.db).execute(
        sql`UPDATE "FinancialTransaction" SET "amountMinor" = 14022 WHERE "shortcode" = ${payout.id}`,
      ),
    ).rejects.toMatchObject({ cause: { name: "OwnedColumnWriteError" } });
    const defects = await getDb(ctx.db).execute(
      sql`SELECT ft.id FROM "FinancialTransaction" ft
      WHERE ft.shortcode = ${payout.id} AND ${allocationIntegrityDefectSql("ft")}`,
      "objects",
    );
    expect(defects).toEqual([]);
  });

  // Provider and owner filter accounts without collapsing distinct balances.
  it("allows independent balances and cards at the same provider", async () => {
    const vendor = await readVendorById(
      ctx.db,
      await findOrCreateVendor(ctx.db, "Stored Value Vendor"),
    );
    const member = async (name: string) =>
      requireTestValue(
        (
          await createLedgerParty(
            ctx.db,
            { name, kind: "member", notes: null },
            ctx.actor,
          )
        ).output,
        "expected member",
      ).id;
    const [memberA, memberB] = [
      await member("Stored Value Member A"),
      await member("Stored Value Member B"),
    ];
    const storedValue = (name: string, owner: string | null) =>
      createRepoEntity(ctx, "financialAccount", {
        name,
        identity: { kind: "stored_value" },
        providerVendorId: vendor.id,
        ledgerPartyId: owner,
      });

    const a = (await storedValue("Credit A", memberA)).output;
    const b = (await storedValue("Credit B", memberB)).output;
    const shared = (await storedValue("Shared card", null)).output;
    expect(a.providerVendorId).toBe(vendor.id);
    expect(a.providerVendorName).toBe("Stored Value Vendor");

    const rewards = (await storedValue("Separate rewards A", memberA)).output;
    // Multiple household balances are also independent.
    await expect(storedValue("Shared card 2", null)).resolves.toBeDefined();

    await expect(
      createRepoEntity(ctx, "financialAccount", {
        ...account("Provider on a credit card"),
        providerVendorId: vendor.id,
      }),
    ).resolves.toBeDefined();
    await expect(
      updateFinancialAccount(
        ctx.db,
        b.id,
        { identity: { kind: "cash" } },
        ctx.actor,
      ),
    ).rejects.toThrow(/fixed at creation/);

    for (const [owner, expected] of [
      [memberA, [a.id, rewards.id]],
      [memberB, [b.id]],
    ] as const) {
      const resolved = await financialAccountScaffold.read(ctx.db, {
        filters: { providerVendorId: [vendor.id], ledgerPartyId: [owner] },
        sorts: [],
        pagination: { pageIndex: 0, pageSize: 10 },
      });
      expect(resolved.data.map((row) => row.id).sort()).toEqual(
        [...expected].sort(),
      );
    }

    // Deleting one balance leaves its siblings available.
    await deleteThroughKernel(ctx.db, ctx.actor, "financialAccount", [a.id]);
    await expect(storedValue("Credit A new", memberA)).resolves.toBeDefined();
    expect(shared.ledgerPartyId).toBeNull();
  });

  it("auto-attaches a bankEvent occurrence when FinancialEvidenceAlias holds a unique historicalTransactionId, and holds on conflicts or unlinked matches", async () => {
    const { evidenceBinding, recordKey, scopeState } =
      await import("~/server/db/kernel-schema");
    const {
      financialEvidenceAlias,
      financialTransaction,
      sourceTransactionRecord,
    } = await import("~/server/db/schema");
    const { decide, reconcileNow } = await import("~/server/kernel/api");

    const card = (
      await createRepoEntity(
        ctx,
        "financialAccount",
        account("Synthetic Historical Alias Card", [
          {
            source: "monarch",
            alias: "Synthetic Card (...1234)",
            externalAccountId: null,
          },
        ]),
      )
    ).output;

    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "synthetic-historical-alias.csv",
          fingerprint: "synthetic-historical-alias-fingerprint-1",
          dateKind: "posted",
        },
        rows: [
          {
            rowPosition: 1,
            accountDescriptor: "Synthetic Card (...1234)",
            statementDate: "2026-08-23",
            providerAmount: -62.49,
            merchant: "Synthetic Bistro",
            rawDescription: "SYNTHETIC BISTRO",
            providerStatus: "posted",
            providerTransactionId: "syn-monarch-1",
          },
          {
            rowPosition: 2,
            accountDescriptor: "Synthetic Card (...1234)",
            statementDate: "2026-08-24",
            providerAmount: -18.2,
            merchant: "Synthetic Cafe",
            rawDescription: "SYNTHETIC CAFE",
            providerStatus: "posted",
            providerTransactionId: "syn-monarch-2",
          },
          {
            rowPosition: 3,
            accountDescriptor: "Synthetic Card (...1234)",
            statementDate: "2026-08-25",
            providerAmount: -45.0,
            merchant: "Synthetic Market",
            rawDescription: "SYNTHETIC MARKET",
            providerStatus: "posted",
            providerTransactionId: "syn-monarch-3",
          },
        ],
      }),
      ctx.actor,
    );

    const listed = (await listSourceTransactionRecords(ctx.db, {})).data;
    expect(listed).toHaveLength(3);
    const obsAuto = requireTestValue(
      listed.find((row) => row.rawDescription === "SYNTHETIC BISTRO"),
      "expected obsAuto",
    );
    const obsConflict = requireTestValue(
      listed.find((row) => row.rawDescription === "SYNTHETIC CAFE"),
      "expected obsConflict",
    );

    const db = getDb(ctx.db);
    const occRows = await db
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId));
    const occByProviderId = new Map(
      occRows.map((row) => [row.providerIdentity, row]),
    );
    const occAuto = requireTestValue(
      occByProviderId.get("syn-monarch-1"),
      "expected occAuto",
    );
    const occConflict = requireTestValue(
      occByProviderId.get("syn-monarch-2"),
      "expected occConflict",
    );
    const occUnlinked = requireTestValue(
      occByProviderId.get("syn-monarch-3"),
      "expected occUnlinked",
    );

    // Protect all three occurrences with baseline:empty bindings like retained imports.
    await db.insert(evidenceBinding).values(
      [occAuto, occConflict, occUnlinked].map((occ) => ({
        scopeKind: "bankEvent",
        scopeKey: occ.id,
        factKind: "statementObservation",
        factId: occ.id,
        eventKey: `baseline:empty:${occ.id}`,
        basis: "baseline" as const,
      })),
    );

    const txAuto = await createRepoEntity(ctx, "financialTransaction", {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-08-23",
      amount: 62.49,
      rawDescription: "SYNTHETIC BISTRO",
      sourceRefs: [],
    });
    const txConflictA = await createRepoEntity(ctx, "financialTransaction", {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-08-24",
      amount: 18.2,
      rawDescription: "SYNTHETIC CAFE",
      sourceRefs: [],
    });
    const txConflictB = await createRepoEntity(ctx, "financialTransaction", {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-08-24",
      amount: 18.2,
      rawDescription: "SYNTHETIC CAFE",
      sourceRefs: [],
    });
    await db.insert(financialEvidenceAlias).values([
      {
        source: "monarch",
        kind: "transaction_ref",
        value: obsAuto.externalId,
        historicalTransactionId: txAuto.entityId,
        provenanceKey: `synthetic-auto:${txAuto.entityId}`,
        provenance: { kind: "retained_legacy_binding" },
        scopeEvidence: {},
      },
      {
        source: "monarch",
        kind: "transaction_ref",
        value: obsConflict.externalId,
        historicalTransactionId: txConflictA.entityId,
        provenanceKey: `synthetic-conflict-a:${txConflictA.entityId}`,
        provenance: { kind: "retained_legacy_binding" },
        scopeEvidence: {},
      },
      {
        source: "monarch",
        kind: "transaction_ref",
        value: obsConflict.externalId,
        historicalTransactionId: txConflictB.entityId,
        provenanceKey: `synthetic-conflict-b:${txConflictB.entityId}`,
        provenance: { kind: "retained_legacy_binding" },
        scopeEvidence: {},
      },
    ]);
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-08-25",
      amount: 45.0,
      rawDescription: "UNRELATED MANUAL MEMO",
      sourceRefs: [],
    });

    await decide(
      ctx.db,
      ctx.actor,
      [occAuto, occConflict, occUnlinked].map((occ) => ({
        channel: "assignment" as const,
        kind: "set" as const,
        subject: `bank:${occ.id}`,
        field: "kind",
        value: "purchase",
      })),
    );

    await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: occAuto.id },
      { kind: "bankEvent", key: occConflict.id },
      { kind: "bankEvent", key: occUnlinked.id },
    ]);

    // 1. Unique historical alias auto-attaches cleanly without creating new money.
    const autoKeys = await db
      .select()
      .from(recordKey)
      .where(
        and(
          eq(recordKey.scopeKind, "bankEvent"),
          eq(recordKey.scopeKey, occAuto.id),
        ),
      );
    expect(autoKeys).toHaveLength(1);
    expect(autoKeys[0]).toMatchObject({
      entity: "financialTransaction",
      entityId: txAuto.entityId,
      naturalKey: `accepted:${txAuto.entityId}`,
    });
    const [autoState] = await db
      .select()
      .from(scopeState)
      .where(
        and(
          eq(scopeState.scopeKind, "bankEvent"),
          eq(scopeState.scopeKey, occAuto.id),
        ),
      );
    expect(autoState?.gaps).toEqual([]);

    // Reconciling a second time is idempotent.
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: occAuto.id }]);
    const liveTransactions = await db.select().from(financialTransaction);
    expect(liveTransactions).toHaveLength(4);

    // 2. Competing historicalTransactionIds do NOT auto-attach.
    const conflictKeys = await db
      .select()
      .from(recordKey)
      .where(
        and(
          eq(recordKey.scopeKind, "bankEvent"),
          eq(recordKey.scopeKey, occConflict.id),
        ),
      );
    expect(conflictKeys).toEqual([]);
    expect(txConflictA.entityId).not.toBe(txConflictB.entityId);

    // 3. Unlinked matching transaction still holds as a manual duplicate decision.
    const unlinkedKeys = await db
      .select()
      .from(recordKey)
      .where(
        and(
          eq(recordKey.scopeKind, "bankEvent"),
          eq(recordKey.scopeKey, occUnlinked.id),
        ),
      );
    expect(unlinkedKeys).toEqual([]);
    const [unlinkedState] = await db
      .select()
      .from(scopeState)
      .where(
        and(
          eq(scopeState.scopeKind, "bankEvent"),
          eq(scopeState.scopeKey, occUnlinked.id),
        ),
      );
    expect(
      unlinkedState?.gaps.some((gap) => gap.holdKind === "duplicate"),
    ).toBe(true);
  });

  it("serializes and auto-attaches same-source legacy/provider v1 pairs and 1-to-1 cross-source copies without collapsing repeated same-day charges", async () => {
    const { drift, evidenceBinding, recordKey, scopeState } =
      await import("~/server/db/kernel-schema");
    const { financialTransaction, sourceTransactionRecord } =
      await import("~/server/db/schema");
    const { decide, reconcileNow } = await import("~/server/kernel/api");

    const card = (
      await createRepoEntity(
        ctx,
        "financialAccount",
        account("Synthetic Dedup Card", [
          {
            source: "monarch",
            alias: "Synthetic Card (...9876)",
            externalAccountId: null,
          },
          {
            source: "copilot",
            alias: "Synthetic Copilot Card (...9876)",
            externalAccountId: null,
          },
        ]),
      )
    ).output;

    // 1. Earlier Monarch CSV without providerTransactionId creates a `legacy`
    //    occurrence for the unique charge and two `positioned` occurrences for
    //    a repeated same-day charge.
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "synthetic-monarch-legacy.csv",
          fingerprint: "synthetic-dedup-monarch-legacy",
          dateKind: "posted",
        },
        rows: [
          {
            rowPosition: 1,
            accountDescriptor: "Synthetic Card (...9876)",
            statementDate: "2026-09-10",
            providerAmount: -120.5,
            merchant: "Synthetic Atelier",
            rawDescription: "SYNTHETIC ATELIER",
            providerStatus: "posted",
            providerTransactionId: null,
          },
          {
            rowPosition: 2,
            accountDescriptor: "Synthetic Card (...9876)",
            statementDate: "2026-09-11",
            providerAmount: -2.9,
            merchant: "Synthetic Transit",
            rawDescription: "SYNTHETIC TRANSIT",
            providerStatus: "posted",
            providerTransactionId: null,
          },
          {
            rowPosition: 3,
            accountDescriptor: "Synthetic Card (...9876)",
            statementDate: "2026-09-11",
            providerAmount: -2.9,
            merchant: "Synthetic Transit",
            rawDescription: "SYNTHETIC TRANSIT",
            providerStatus: "posted",
            providerTransactionId: null,
          },
        ],
      }),
      ctx.actor,
    );

    // 2. Later Monarch CSV with providerTransactionId creates `provider`
    //    occurrences sharing the exact `v1:` alias on the unique charge.
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "synthetic-monarch-provider.csv",
          fingerprint: "synthetic-dedup-monarch-provider",
          dateKind: "posted",
        },
        rows: [
          {
            rowPosition: 1,
            accountDescriptor: "Synthetic Card (...9876)",
            statementDate: "2026-09-10",
            providerAmount: -120.5,
            merchant: "Synthetic Atelier",
            rawDescription: "SYNTHETIC ATELIER",
            providerStatus: "posted",
            providerTransactionId: "syn-monarch-prov-1",
          },
          {
            rowPosition: 2,
            accountDescriptor: "Synthetic Card (...9876)",
            statementDate: "2026-09-11",
            providerAmount: -2.9,
            merchant: "Synthetic Transit",
            rawDescription: "SYNTHETIC TRANSIT",
            providerStatus: "posted",
            providerTransactionId: "syn-monarch-prov-2a",
          },
          {
            rowPosition: 3,
            accountDescriptor: "Synthetic Card (...9876)",
            statementDate: "2026-09-11",
            providerAmount: -2.9,
            merchant: "Synthetic Transit",
            rawDescription: "SYNTHETIC TRANSIT",
            providerStatus: "posted",
            providerTransactionId: "syn-monarch-prov-2b",
          },
        ],
      }),
      ctx.actor,
    );

    // 3. Cross-source Copilot CSV records a 1-to-1 copy of the unique charge.
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "copilot",
          label: "synthetic-copilot.csv",
          fingerprint: "synthetic-dedup-copilot",
          dateKind: "posted",
        },
        rows: [
          {
            rowPosition: 1,
            accountDescriptor: "Synthetic Copilot Card (...9876)",
            statementDate: "2026-09-10",
            providerAmount: -120.5,
            merchant: "Synthetic Atelier",
            rawDescription: "SYNTHETIC ATELIER",
            providerStatus: "posted",
            providerTransactionId: null,
          },
        ],
      }),
      ctx.actor,
    );

    const db = getDb(ctx.db);
    const allOccs = await db
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId));
    const monarchNonProvider = allOccs.filter(
      (row) => row.source === "monarch" && row.identityKind === "positioned",
    );
    expect(monarchNonProvider).toHaveLength(3);
    const legacyOcc = requireTestValue(
      monarchNonProvider.find((row) => row.physicalPosition === 1),
      "expected unique non-provider monarch occurrence",
    );
    const providerOcc = requireTestValue(
      allOccs.find((row) => row.providerIdentity === "syn-monarch-prov-1"),
      "expected provider occurrence",
    );
    const copilotOcc = requireTestValue(
      allOccs.find((row) => row.source === "copilot"),
      "expected copilot occurrence",
    );
    const repeatedPositioned = monarchNonProvider.filter(
      (row) => row.physicalPosition !== 1,
    );
    expect(repeatedPositioned).toHaveLength(2);

    // Protect all occurrences with baseline:empty bindings like retained imports.
    await db.insert(evidenceBinding).values(
      allOccs.map((occ) => ({
        scopeKind: "bankEvent",
        scopeKey: occ.id,
        factKind: "statementObservation",
        factId: occ.id,
        eventKey: `baseline:empty:${occ.id}`,
        basis: "baseline" as const,
      })),
    );
    await decide(
      ctx.db,
      ctx.actor,
      allOccs.map((occ) => ({
        channel: "assignment" as const,
        kind: "set" as const,
        subject: `bank:${occ.id}`,
        field: "kind",
        value: "purchase",
      })),
    );

    // Reconcile each scope individually (simulating separate single-scope passes).
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: legacyOcc.id }]);
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: copilotOcc.id }]);
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: providerOcc.id }]);

    const threeDrifts = await db.select().from(drift);
    const threeIds = new Set<string>([
      legacyOcc.id,
      copilotOcc.id,
      providerOcc.id,
    ]);
    const threeDriftKeys = threeDrifts
      .filter((row) => threeIds.has(row.scopeKey))
      .map((row) => row.scopeKey);
    // Only the provider occurrence enters the drift queue; legacy and copilot wait.
    expect(threeDriftKeys).toEqual([providerOcc.id]);

    // Approve and book ONLY the provider occurrence.
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${providerOcc.id}`,
        field: "accept",
        value: true,
      },
    ]);
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: providerOcc.id }]);

    const bookedAfterProvider = await db.select().from(financialTransaction);
    expect(bookedAfterProvider).toHaveLength(1);
    const bookedTxId = bookedAfterProvider[0]!.id;

    // Now reconcile legacy and copilot (neither has an accept decision); both auto-attach!
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: legacyOcc.id }]);
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: copilotOcc.id }]);

    expect(await db.select().from(financialTransaction)).toHaveLength(1);
    for (const occ of [legacyOcc, copilotOcc, providerOcc]) {
      const keys = await db
        .select()
        .from(recordKey)
        .where(
          and(
            eq(recordKey.scopeKind, "bankEvent"),
            eq(recordKey.scopeKey, occ.id),
          ),
        );
      expect(keys).toHaveLength(1);
      expect(keys[0]!.entityId).toBe(bookedTxId);
      const [state] = await db
        .select()
        .from(scopeState)
        .where(
          and(
            eq(scopeState.scopeKind, "bankEvent"),
            eq(scopeState.scopeKey, occ.id),
          ),
        );
      expect(state?.gaps).toEqual([]);
    }

    // Safety check: repeated same-day charges must NOT collapse or auto-attach.
    const repeatProvider = requireTestValue(
      allOccs.find((row) => row.providerIdentity === "syn-monarch-prov-2a"),
      "expected repeat provider occurrence",
    );
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${repeatProvider.id}`,
        field: "accept",
        value: true,
      },
    ]);
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: repeatProvider.id }]);
    await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: repeatedPositioned[0]!.id },
    ]);
    const repeatKeys = await db
      .select()
      .from(recordKey)
      .where(
        and(
          eq(recordKey.scopeKind, "bankEvent"),
          eq(recordKey.scopeKey, repeatedPositioned[0]!.id),
        ),
      );
    expect(repeatKeys).toEqual([]);
    expect(card.id).toBeTruthy();
  });

  it("auto-attaches provider occurrences to already-booked same-source v1 twins and same-source renamed-card re-exports", async () => {
    const { evidenceBinding, recordKey, scopeState } =
      await import("~/server/db/kernel-schema");
    const { financialTransaction, sourceTransactionRecord } =
      await import("~/server/db/schema");
    const { decide, reconcileNow } = await import("~/server/kernel/api");

    const card = (
      await createRepoEntity(
        ctx,
        "financialAccount",
        account("Synthetic Renamed Card", [
          {
            source: "monarch",
            alias: "Synthetic Monarch Card (...4321)",
            externalAccountId: null,
          },
          {
            source: "copilot",
            alias: "Old Card Name (...1111)",
            externalAccountId: null,
          },
          {
            source: "copilot",
            alias: "Renamed Card (...2222)",
            externalAccountId: null,
          },
        ]),
      )
    ).output;

    // 1. Earlier Monarch CSV without providerTransactionId books FTX-A first.
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "synthetic-monarch-early.csv",
          fingerprint: "synthetic-rev-monarch-early",
          dateKind: "posted",
        },
        rows: [
          {
            rowPosition: 1,
            accountDescriptor: "Synthetic Monarch Card (...4321)",
            statementDate: "2026-07-04",
            providerAmount: -54.31,
            merchant: "Synthetic Hardware",
            rawDescription: "SYNTHETIC HARDWARE",
            providerStatus: "posted",
            providerTransactionId: null,
          },
        ],
      }),
      ctx.actor,
    );
    // 2. Earlier Copilot CSV under the old card descriptor books FTX-B first.
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "copilot",
          label: "synthetic-copilot-old-card.csv",
          fingerprint: "synthetic-rev-copilot-old",
          dateKind: "posted",
        },
        rows: [
          {
            rowPosition: 1,
            accountDescriptor: "Old Card Name (...1111)",
            statementDate: "2026-07-05",
            providerAmount: -19.7,
            merchant: "Synthetic Bakery",
            rawDescription: "SYNTHETIC BAKERY",
            providerStatus: "posted",
            providerTransactionId: null,
          },
        ],
      }),
      ctx.actor,
    );

    const db = getDb(ctx.db);
    const initialOccs = await db
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId));
    expect(initialOccs).toHaveLength(2);
    await decide(
      ctx.db,
      ctx.actor,
      initialOccs.flatMap((occ) => [
        {
          channel: "assignment" as const,
          kind: "set" as const,
          subject: `bank:${occ.id}`,
          field: "kind",
          value: "purchase",
        },
        {
          channel: "assignment" as const,
          kind: "set" as const,
          subject: `bank:${occ.id}`,
          field: "accept",
          value: true,
        },
      ]),
    );
    await reconcileNow(
      ctx.db,
      initialOccs.map((occ) => ({ kind: "bankEvent" as const, key: occ.id })),
    );
    expect(await db.select().from(financialTransaction)).toHaveLength(2);

    // 3. Later Monarch CSV with providerTransactionId arrives sharing the exact v1: alias.
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "synthetic-monarch-late.csv",
          fingerprint: "synthetic-rev-monarch-late",
          dateKind: "posted",
        },
        rows: [
          {
            rowPosition: 1,
            accountDescriptor: "Synthetic Monarch Card (...4321)",
            statementDate: "2026-07-04",
            providerAmount: -54.31,
            merchant: "Synthetic Hardware",
            rawDescription: "SYNTHETIC HARDWARE",
            providerStatus: "posted",
            providerTransactionId: "syn-monarch-late-1",
          },
        ],
      }),
      ctx.actor,
    );
    // 4. Later Copilot CSV under the renamed card descriptor arrives for the same single charge.
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "copilot",
          label: "synthetic-copilot-renamed-card.csv",
          fingerprint: "synthetic-rev-copilot-renamed",
          dateKind: "posted",
        },
        rows: [
          {
            rowPosition: 1,
            accountDescriptor: "Renamed Card (...2222)",
            statementDate: "2026-07-05",
            providerAmount: -19.7,
            merchant: "Synthetic Bakery",
            rawDescription: "SYNTHETIC BAKERY",
            providerStatus: "posted",
            providerTransactionId: null,
          },
        ],
      }),
      ctx.actor,
    );

    const allOccs = await db
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId));
    const initialIds = new Set<string>(initialOccs.map((occ) => occ.id));
    const lateOccs = allOccs.filter((occ) => !initialIds.has(occ.id));
    expect(lateOccs).toHaveLength(2);

    await db.insert(evidenceBinding).values(
      lateOccs.map((occ) => ({
        scopeKind: "bankEvent",
        scopeKey: occ.id,
        factKind: "statementObservation",
        factId: occ.id,
        eventKey: `baseline:empty:${occ.id}`,
        basis: "baseline" as const,
      })),
    );
    await decide(
      ctx.db,
      ctx.actor,
      lateOccs.map((occ) => ({
        channel: "assignment" as const,
        kind: "set" as const,
        subject: `bank:${occ.id}`,
        field: "kind",
        value: "purchase",
      })),
    );
    await reconcileNow(
      ctx.db,
      lateOccs.map((occ) => ({ kind: "bankEvent" as const, key: occ.id })),
    );

    // Neither late arrival creates new money; both auto-attach to the existing transactions.
    expect(await db.select().from(financialTransaction)).toHaveLength(2);
    for (const occ of lateOccs) {
      const keys = await db
        .select()
        .from(recordKey)
        .where(
          and(
            eq(recordKey.scopeKind, "bankEvent"),
            eq(recordKey.scopeKey, occ.id),
          ),
        );
      expect(keys).toHaveLength(1);
      const [state] = await db
        .select()
        .from(scopeState)
        .where(
          and(
            eq(scopeState.scopeKind, "bankEvent"),
            eq(scopeState.scopeKey, occ.id),
          ),
        );
      expect(state?.gaps).toEqual([]);
    }
    expect(card.id).toBeTruthy();
  });
});

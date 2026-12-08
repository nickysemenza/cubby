import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import {
  statementMerchantKey,
  statementMerchantSupportInput,
} from "@cubby/schemas/statement-answers";
import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { createEntity } from "tooling/factories/create";
import { createRepoIdentity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import { expectStatementBudget } from "tooling/statement-budget";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { shiftPlainDate } from "~/lib/household-date";
import { modelInput } from "~/server/ai/model-asks";
import {
  MERCHANT_IDENTITY_SUPPORT_FEATURE,
  STATEMENT_TRANSACTION_KIND_FEATURE,
  STATEMENT_COUNTERPARTY_FEATURE,
} from "~/server/ai/policy/features";
import { setCfEnv } from "~/server/cf-env";
import {
  withDatabaseOperationMetrics,
  withDatabaseOperationPhase,
} from "~/server/db/db-observability";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import {
  evidenceBinding,
  statementHistorySelection,
  manualEntry,
  drift,
  ask,
  answer,
  recordKey,
  scopeDirty,
  scopeState,
} from "~/server/db/kernel-schema";
import { getRelationalDb } from "~/server/db/relational";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  auditLog,
  financialTransaction,
  financialAccount,
  financialTransactionAllocation,
} from "~/server/db/schema";
import {
  purchase as purchaseTable,
  purchasePaymentEvidence,
  sourceTransactionRecord,
  vendor as vendorTable,
} from "~/server/db/schema";
import { updateExpense } from "~/server/domains/expense/repo/crud";
import {
  accountAliasKeeperField,
  accountAliasPrefix,
  keepAccountAlias,
} from "~/server/domains/financial-account/repo/account-alias-claims";
import { updateFinancialAccount } from "~/server/domains/financial-account/repo/financial-account";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import {
  financialTransactionScaffold,
  updateFinancialTransaction,
} from "~/server/domains/financial-transaction/repo/financial-transaction";
import { manualTransactionEvidence } from "~/server/domains/financial-transaction/repo/manual-evidence";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { expenseRecords } from "~/server/domains/financial-transaction/repo/purchase-event-records";
import { statementAsks } from "~/server/domains/financial-transaction/service/statement-asks";
import { readOrderReviewCandidates } from "~/server/domains/purchase-money/repo/order-purchase-review";
import { purchaseAsks } from "~/server/domains/purchase-money/service/purchase-asks";
import { deletePurchases } from "~/server/domains/purchase/repo/purchase";
import { decideStatement } from "~/server/domains/transaction-import/repo/statement-decisions";
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import {
  insertManyWithShortcode,
  insertWithShortcode,
} from "~/server/generic/shortcode/repo/shortcode-utils";
import {
  householdWrite,
  changed,
  decide,
  needsYou,
  reconcileNow,
  resolveForRead,
  append,
} from "~/server/kernel/api";
import { expireAsks, runQueuedAsks } from "~/server/kernel/ask";
import { readAskRetryWork } from "~/server/kernel/ask-gap";
import { recordSubject, evidenceRow } from "~/server/kernel/declare";
import { askEnvelope, inputHashOf } from "~/server/kernel/envelope";
import { productionKernel } from "~/server/kernel/kernel";
import { runDispatchedPass } from "~/server/kernel/pass";
import { createReads, KeyLedger } from "~/server/kernel/reads";
import { updateThroughKernel } from "~/server/testing/entity-kernel";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";

import { recordSourceTransactionRecords } from "./source-transaction-record";
import {
  acceptStatementHistory,
  CLASSIFY_HISTORY,
  resumeInterruptedHistory,
} from "./statement-history";

// Failure modes: a clean accept writes only settlement evidence; a matched
// charge disappears before its spending is booked; unchanged re-import skips
// work; the automatic sample/optional switch withholds clean import spending.
describe("statement spending review and re-import", () => {
  const ctx = withTestDb();
  async function fixture(
    providerTransactionId: string | null = null,
    ownerKind: "member" | "household" = "member",
    amount = 42.5,
    knownVendor = true,
    rawDescription = "SYNTHETIC ORCHARD",
    dateKind: "posted" | "transaction" | "unknown" = "posted",
    providerStatus: "posted" | "pending" | null = "posted",
  ) {
    const owner = await createRepoIdentity(ctx, "ledgerParty", {
      name: "Synthetic statement member",
      kind: ownerKind,
    });
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic statement card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: owner.output.id,

      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic card 4242",
          externalAccountId: null,
        },
      ],
    });
    if (knownVendor)
      await createRepoIdentity(ctx, "vendor", { name: "Synthetic Orchard" });
    const category = await createEntity(
      buildKernelContext(ctx.db, ctx.actor.userId),
      "spendingCategory",
      {
        name: "Synthetic grocery spend",
      },
    );
    const input = recordSourceTransactionRecordsInput.parse({
      import: {
        source: "monarch",
        label: "synthetic-spending.csv",
        fingerprint: "synthetic-spending-import",
        dateKind,
        rowCountDeclared: null,
        notes: null,
      },
      rows: [
        {
          accountDescriptor: "Synthetic card 4242",
          statementDate: "2026-05-04",
          providerAmount: -amount,
          merchant: "Synthetic Orchard",
          rawDescription,
          sourceCategory: "Groceries",
          providerTransactionId,
          ...(providerTransactionId
            ? {
                providerAccountId: "synthetic-statement-account",
                providerData: {
                  id: providerTransactionId,
                  account_id: "synthetic-statement-account",
                },
              }
            : {}),
          providerStatus,
          providerNotes: null,
          rowPosition: 1,
        },
      ],
    });
    const recorded = await recordSourceTransactionRecords(
      ctx.db,
      input,
      ctx.actor,
    );
    return {
      input,
      recorded,
      account,
      categoryId: parseShortcodeFor("spendingCategory", category.id),
    };
  }
  it("stores statement lumps in cents and reports candidate amounts in dollars", async () => {
    const setup = await fixture("money-unit-boundary", "member", 19.99);
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    const result = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "book", kindOverride: "purchase" },
      }),
    );
    expect(result.status).toBe("applied");
    const [seller] = await getDb(ctx.db)
      .select()
      .from(vendorTable)
      .where(eq(vendorTable.name, "Synthetic Orchard"));
    const [account] = await getDb(ctx.db)
      .select()
      .from(financialAccount)
      .where(eq(financialAccount.shortcode, setup.account.output.id));
    const candidates = await readOrderReviewCandidates(
      ctx.db,
      {
        ledgerPartyId: account!.ledgerPartyId!,
        vendorId: seller!.id,
        mailboxId: "synthetic-mailbox",
        messageId: "synthetic-order",
        threadId: null,
        receivedAt: new Date("2026-05-04T20:00:00Z"),
      },
      { lumpAmount: 19.99 },
    );
    expect(candidates).toEqual([
      expect.objectContaining({ basis: "statement_lump", amount: 19.99 }),
    ]);
    expect(
      await getDb(ctx.db)
        .select({ amountMinor: sql`sum(${expense.cost})::int` })
        .from(expense)
        .innerJoin(purchaseTable, eq(expense.purchaseId, purchaseTable.id)),
    ).toEqual([{ amountMinor: 1999 }]);
    await expectFixedPoint();
  });

  it.each([
    { dateKind: "posted", transactionDate: null, postedDate: "2026-05-04" },
    {
      dateKind: "transaction",
      transactionDate: "2026-05-04",
      postedDate: null,
    },
    { dateKind: "unknown", transactionDate: "2026-05-04", postedDate: null },
  ] as const)(
    "projects a $dateKind statement day into one date field",
    async ({ dateKind, transactionDate, postedDate }) => {
      const setup = await fixture(
        null,
        "member",
        42.5,
        true,
        undefined,
        dateKind,
      );
      const [observation] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord);
      const request = statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "create", kindOverride: "purchase" },
      });
      expect((await decideStatement(ctx.db, ctx.actor, request)).status).toBe(
        "applied",
      );
      const transactions = () =>
        getRelationalDb(ctx.db).query.financialTransaction.findMany();
      const before = await transactions();
      expect(before).toEqual([
        expect.objectContaining({
          transactionDate,
          postedDate,
          status: "posted",
          amount: 4250n,
        }),
      ]);
      await expectFixedPoint();
      expect(await transactions()).toEqual(before);

      const transactionCode = parseShortcodeFor(
        "financialTransaction",
        before[0]!.shortcode,
      );
      const updatedNotes = await updateFinancialTransaction(
        ctx.db,
        transactionCode,
        { notes: "Synthetic source note" },
        ctx.actor,
      );
      expect(updatedNotes.output).toMatchObject({
        status: "posted",
        amount: 42.5,
        transactionDate,
        postedDate,
      });

      const additionalDate = "2026-05-06";
      const independentDates =
        dateKind === "transaction"
          ? { transactionDate, postedDate: additionalDate }
          : { transactionDate: additionalDate, postedDate: "2026-05-04" };
      const edited = await updateFinancialTransaction(
        ctx.db,
        transactionCode,
        independentDates,
        ctx.actor,
      );
      expect(edited.output).toMatchObject({
        status: "posted",
        amount: 42.5,
        ...independentDates,
      });
      const withIndependentDates = await transactions();
      const scope = { kind: "bankEvent", key: observation!.eventId };
      if (dateKind === "unknown") {
        await decide(ctx.db, ctx.actor, [
          {
            channel: "assignment",
            kind: "release",
            subject: `financialTransaction:${before[0]!.id}`,
            field: "transactionDate",
            scopes: [scope],
          },
          {
            channel: "assignment",
            kind: "release",
            subject: `financialTransaction:${before[0]!.id}`,
            field: "postedDate",
            scopes: [scope],
          },
        ]);
      }
      const [reconciled] = await reconcileNow(ctx.db, [scope]);
      expect(reconciled?.gaps).toEqual([]);
      expect((await transactions())[0]).toMatchObject(independentDates);
      await expectFixedPoint();
      expect(await transactions()).toEqual(withIndependentDates);
    },
  );

  it("reopens accepted bank evidence for a posted batch and a revised statement amount", async () => {
    const setup = await fixture(
      "synthetic-rebatched-posting",
      "member",
      42.5,
      true,
      undefined,
      "unknown",
      "pending",
    );
    const db = getDb(ctx.db);
    const [original] = await db.select().from(sourceTransactionRecord);
    const scope = { kind: "bankEvent", key: original!.eventId };
    await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: original!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "create", kindOverride: "purchase" },
      }),
    );
    await reconcileNow(ctx.db, [scope]);
    expect((await ledgerRows()).transactions[0]?.postedDate).toBeNull();
    const postedImport = {
      ...setup.input.import,
      dateKind: "posted" as const,
      fingerprint: "synthetic-posted-batch",
    };
    await recordSourceTransactionRecords(
      ctx.db,
      {
        ...setup.input,
        import: postedImport,
        rows: setup.input.rows.map((row) => ({
          ...row,
          providerStatus: "posted" as const,
        })),
      },
      ctx.actor,
    );
    const [posted] = await db
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.providerStatus, "posted"));
    await updateThroughKernel(
      ctx.db,
      ctx.actor,
      "sourceTransactionRecord",
      parseShortcodeFor("sourceTransactionRecord", original!.shortcode),
      {
        supersededByRowId: parseShortcodeFor(
          "sourceTransactionRecord",
          posted!.shortcode,
        ),
      },
    );
    await reconcileNow(ctx.db, [scope]);
    expect((await ledgerRows()).transactions[0]?.postedDate).toBe("2026-05-04");

    await recordSourceTransactionRecords(
      ctx.db,
      {
        ...setup.input,
        import: {
          ...postedImport,
          fingerprint: "synthetic-posted-amount-revision",
        },
        rows: setup.input.rows.map((row) => ({
          ...row,
          providerAmount: -43,
          providerStatus: "posted" as const,
        })),
      },
      ctx.actor,
    );
    const [revised] = await db
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.amount, 4300n));
    await updateThroughKernel(
      ctx.db,
      ctx.actor,
      "sourceTransactionRecord",
      parseShortcodeFor("sourceTransactionRecord", posted!.shortcode),
      {
        supersededByRowId: parseShortcodeFor(
          "sourceTransactionRecord",
          revised!.shortcode,
        ),
      },
    );
    await reconcileNow(ctx.db, [scope]);
    expect((await ledgerRows()).transactions[0]?.amount).toBe(4300n);
  });

  it("updates independently proven bank facts when an untyped revision conflicts with recorded dates", async () => {
    const setup = await fixture(
      "synthetic-untyped-revision",
      "member",
      42.5,
      true,
      undefined,
      "unknown",
      "pending",
    );
    const [original] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    const request = statementDecisionInput.parse({
      observationId: original!.shortcode,
      accountId: setup.account.output.id,
      application: { action: "create", kindOverride: "purchase" },
    });
    const initial = await decideStatement(ctx.db, ctx.actor, request);
    const [first] = (await ledgerRows()).transactions;
    const transactionId = parseShortcodeFor(
      "financialTransaction",
      first!.shortcode,
    );
    const scope = { kind: "bankEvent", key: original!.eventId };
    await updateFinancialTransaction(
      ctx.db,
      transactionId,
      { transactionDate: "2026-05-02" },
      ctx.actor,
    );
    const [memberEdited] = await reconcileNow(ctx.db, [scope]);
    expect(memberEdited?.gaps).toEqual([]);
    expect((await ledgerRows()).transactions[0]).toMatchObject({
      id: first!.id,
      transactionDate: "2026-05-02",
      postedDate: null,
    });
    await updateFinancialTransaction(
      ctx.db,
      transactionId,
      { transactionDate: original!.statementDate },
      ctx.actor,
    );
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "release",
        subject: `financialTransaction:${first!.id}`,
        field: "transactionDate",
        scopes: [scope],
      },
    ]);
    let priorShortcode = original!.shortcode;
    for (const statementDate of ["2026-05-05", "2026-05-07"]) {
      await recordSourceTransactionRecords(
        ctx.db,
        {
          ...setup.input,
          import: {
            ...setup.input.import,
            fingerprint: `synthetic-untyped-revised-day-${statementDate}`,
          },
          rows: setup.input.rows.map((row) => ({
            ...row,
            providerAmount: -43,
            providerStatus: "posted" as const,
            statementDate,
            merchant: "Synthetic Orchard Revised",
          })),
        },
        ctx.actor,
      );
      const revision = (
        await getDb(ctx.db).select().from(sourceTransactionRecord)
      ).find((row) => row.statementDate === statementDate)!;
      await updateThroughKernel(
        ctx.db,
        ctx.actor,
        "sourceTransactionRecord",
        parseShortcodeFor("sourceTransactionRecord", priorShortcode),
        {
          supersededByRowId: parseShortcodeFor(
            "sourceTransactionRecord",
            revision.shortcode,
          ),
        },
      );
      const [reconciled] = await reconcileNow(ctx.db, [scope]);
      expect(reconciled?.gaps).toContainEqual(
        expect.objectContaining({
          input:
            "Whether the revised statement day is a transaction or posting date",
        }),
      );
      expect((await ledgerRows()).transactions[0]).toMatchObject({
        id: first!.id,
        amount: 4300n,
        status: "posted",
        merchant: "Synthetic Orchard Revised",
        transactionDate: "2026-05-04",
        postedDate: null,
      });
      priorShortcode = revision.shortcode;
    }
    expect(initial.transactionId).toBe(transactionId);
    await expectFixedPoint();
    const later = await createRepoIdentity(ctx, "financialTransaction", {
      accountId: setup.account.output.id,
      amount: 30,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-05-07",
    });
    const statementList = {
      pagination: { pageIndex: 0, pageSize: 10 },
      filters: { accountId: setup.account.output.id },
      sorts: [
        { orderBy: "effectiveDate" as const, direction: "desc" as const },
      ],
    };
    const chronological = await financialTransactionScaffold.read(
      ctx.db,
      statementList,
    );
    expect(chronological.data.map((row) => row.id)).toEqual([
      later.output.id,
      transactionId,
    ]);
    const byPostingDay = await financialTransactionScaffold.read(ctx.db, {
      ...statementList,
      filters: { ...statementList.filters, postedDateFrom: "2026-05-01" },
    });
    expect(byPostingDay.data.map((row) => row.id)).toEqual([later.output.id]);
  });

  it.each(["attach", "supersede"] as const)(
    "keeps a known target posting date on public %s without posting evidence",
    async (action) => {
      const setup = await fixture(
        "synthetic-no-posting-day",
        "member",
        42.5,
        true,
        undefined,
        "transaction",
      );
      const [observation] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord);
      const target = await createRepoIdentity(ctx, "financialTransaction", {
        accountId: setup.account.output.id,
        amount: 42.5,
        kind: "purchase",
        status: "posted",
        transactionDate: "2026-05-04",
        postedDate: "2026-05-06",
        merchant: "Synthetic Orchard",
      });
      const request = statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: {
          action,
          transactionId: target.output.id,
          fields: ["postedDate"],
        },
      });
      expect(
        (await decideStatement(ctx.db, ctx.actor, request)).transactionId,
      ).toBe(target.output.id);
      expect(
        (await ledgerRows()).transactions.filter((row) => !row.deletedAt),
      ).toEqual([
        expect.objectContaining({
          shortcode: target.output.id,
          amount: 4250n,
          postedDate: "2026-05-06",
        }),
      ]);
      expect(
        (await decideStatement(ctx.db, ctx.actor, request)).transactionId,
      ).toBe(target.output.id);
      await expectFixedPoint();
    },
  );

  it("books a statement charge with stable linked records through the kernel", async () => {
    const setup = await fixture("kernel-charge-one");
    // A retired Vendor default is no category: the charge books Uncategorized.
    await getDb(ctx.db).execute(
      sql`UPDATE "SpendingCategory" SET "deletedAt"=now() WHERE shortcode=${setup.categoryId}`,
    );
    await getDb(ctx.db).execute(
      sql`UPDATE "Vendor" SET "defaultSpendingCategoryId"=(SELECT id FROM "SpendingCategory" WHERE shortcode=${setup.categoryId}) WHERE name='Synthetic Orchard'`,
    );
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    const applied = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "book", kindOverride: "purchase" },
      }),
    );
    expect(applied.status).toBe("applied");
    const transactions = await getRelationalDb(
      ctx.db,
    ).query.financialTransaction.findMany();
    expect(transactions).toHaveLength(1);
    const scope = { kind: "purchaseEvent", key: transactions[0]!.id };
    const outcomes = await reconcileNow(ctx.db, [scope]);
    expect(outcomes[0]?.error).toBeUndefined();
    expect(outcomes[0]?.gaps).toEqual([]);
    const before = await getDb(ctx.db).execute<{
      id: string;
      expense: string;
      allocation: string;
      costMinor: string;
      amountMinor: string;
    }>(
      sql`SELECT p.id, e.id AS expense, a.id AS allocation, e."costMinor", a."amountMinor" FROM "Purchase" p JOIN "Expense" e ON e."purchaseId"=p.id JOIN "FinancialTransactionAllocation" a ON a."purchaseId"=p.id`,
    );
    expect(before.rows).toHaveLength(1);
    expect(before.rows[0]).toMatchObject({
      costMinor: "4250",
      amountMinor: "4250",
    });
    expect(
      await getDb(ctx.db)
        .select({ spendingCategoryId: expense.spendingCategoryId })
        .from(expense),
    ).toEqual([{ spendingCategoryId: null }]);
    const ledgerBeforeReplay = await ledgerRows();
    await recordSourceTransactionRecords(ctx.db, setup.input, ctx.actor);
    await reconcileNow(ctx.db, [scope]);
    expect(await ledgerRows()).toEqual(ledgerBeforeReplay);
    const after = await getDb(ctx.db).execute<{
      id: string;
      expense: string;
      allocation: string;
      costMinor: string;
      amountMinor: string;
    }>(
      sql`SELECT p.id, e.id AS expense, a.id AS allocation, e."costMinor", a."amountMinor" FROM "Purchase" p JOIN "Expense" e ON e."purchaseId"=p.id JOIN "FinancialTransactionAllocation" a ON a."purchaseId"=p.id`,
    );
    expect(after.rows).toEqual(before.rows);
    await expectFixedPoint();
  });
  it("files statement and merchant Asks and keeps abstentions and peer transfers unbooked", async () => {
    const setup = await fixture("synthetic-producer", "member", 42.5, false);
    const [occurrence] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    const scope = { kind: "bankEvent", key: occurrence!.id };
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${occurrence!.id}`,
        field: "accountId",
        value: setup.account.output.id,
      },
    ]);
    const [waitingForEvidence] = await reconcileNow(ctx.db, [scope]);
    expect(waitingForEvidence?.gaps).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "answer" })]),
    );
    expect(waitingForEvidence?.gaps.every((gap) => gap.actor !== "you")).toBe(
      true,
    );
    const kernel = await productionKernel();
    let kind: string | null = null;
    let party = "business";
    const called: string[] = [];
    const registry = {
      ...kernel.registry,
      asks: new Map(
        [...kernel.registry.asks].map(([feature, spec]) => [
          feature,
          {
            ...spec,
            admit: undefined,
            produce: async (raw: unknown) => {
              const input = modelInput.parse(raw);
              called.push(feature);
              if (input.kind !== "choice")
                return {
                  output: {
                    value: {
                      name: "Synthetic Orchard",
                      confidence: "high",
                      counterparty: "business",
                    },
                    model: "synthetic",
                  },
                };
              const choice =
                feature === "statement-counterparty"
                  ? party
                  : feature === "merchant-identity-support"
                    ? "supported_business"
                    : kind;
              return {
                output: {
                  value: {
                    selectedIndex:
                      choice === null ? null : input.choices.indexOf(choice),
                    confidence: "high",
                  },
                  model: "synthetic",
                },
              };
            },
          },
        ]),
      ),
    };
    await runQueuedAsks(ctx.db, registry, 4);
    expect(called).toEqual(
      expect.arrayContaining([
        "statement-transaction-kind",
        "statement-counterparty",
      ]),
    );
    const abstention = await reconcileNow(ctx.db, [scope]);
    expect(abstention[0]?.gaps.length).toBeGreaterThan(0);
    expect((await ledgerRows()).transactions).toHaveLength(0);
    // A new input envelope gets a fresh producer answer for the peer rail case.
    const peerInput = {
      ...setup.input,
      import: { ...setup.input.import, fingerprint: "synthetic-peer-import" },
      rows: setup.input.rows.map((row) => ({
        ...row,
        providerTransactionId: "synthetic-peer",
        rawDescription: "VENMO PAYMENT SYNTHETIC PERSON",
        sourceCategory: "Transfer",
      })),
    };
    await recordSourceTransactionRecords(ctx.db, peerInput, ctx.actor);
    const [peer] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        and(
          isNotNull(sourceTransactionRecord.identityKind),
          eq(sourceTransactionRecord.providerIdentity, "synthetic-peer"),
        ),
      );
    const peerScope = { kind: "bankEvent", key: peer!.id };
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${peer!.id}`,
        field: "accountId",
        value: setup.account.output.id,
      },
    ]);
    await reconcileNow(ctx.db, [peerScope]);
    kind = "account_transfer";
    party = "person";
    await runQueuedAsks(ctx.db, registry, 4);
    const peerResult = await reconcileNow(ctx.db, [peerScope]);
    expect(peerResult[0]?.gaps.length).toBeGreaterThan(0);
    expect((await ledgerRows()).transactions).toHaveLength(0);
    // Member classification lets the original charge reach merchant identity.
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${occurrence!.id}`,
        field: "kind",
        value: "purchase",
      },
    ]);
    await reconcileNow(ctx.db, [scope]);
    const [transaction] = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    const [merchantResearch] = await reconcileNow(ctx.db, [
      { kind: "purchaseEvent", key: transaction!.id },
    ]);
    expect(merchantResearch?.gaps).toContainEqual(
      expect.objectContaining({
        actor: "agent",
        input:
          "Research the statement seller and submit the supported Vendor shortcodes as candidates on this answer.",
        actions: [
          expect.objectContaining({
            field: "groupAnswer",
            value: expect.objectContaining({
              answerTarget: "vendor",
              choice: "researchStatementSeller",
            }),
          }),
        ],
      }),
    );
    expect((await ledgerRows()).expenses).toHaveLength(0);
    expect(
      (await getDb(ctx.db).select().from(ask)).map((row) => row.feature),
    ).toContain("merchant-identity");
    await runQueuedAsks(ctx.db, registry, 4);
    expect(called).toContain("merchant-identity");
    // Apply the newly published Answer before comparing unchanged visits.
    await reconcileNow(ctx.db, [
      { kind: "purchaseEvent", key: transaction!.id },
    ]);
    await expectFixedPoint();
  });
  async function retainedHistory(
    scenario: string,
    count = 1,
    providerId: string | null = null,
    followUpDate = "2026-05-04",
  ) {
    const setup = await fixture(
      providerId,
      "member",
      42.5,
      scenario !== "follow-on",
      `Synthetic Orchard ${scenario}`,
    );
    if (providerId)
      await decide(
        ctx.db,
        ctx.actor,
        (
          await getDb(ctx.db)
            .select()
            .from(sourceTransactionRecord)
            .where(isNotNull(sourceTransactionRecord.identityKind))
        ).map((row) => ({
          channel: "assignment",
          kind: "set",
          subject: `bank:${row.id}`,
          field: "accountId",
          value: setup.account.output.id,
        })),
      );
    if (count > 1)
      await recordSourceTransactionRecords(
        ctx.db,
        {
          ...setup.input,
          import: {
            ...setup.input.import,
            fingerprint: "synthetic-history-page",
          },
          rows: Array.from({ length: count - 1 }, (_, i) => ({
            ...setup.input.rows[0]!,
            merchant: "Synthetic Orchard",
            providerAmount: -10 - i,
            rowPosition: i + 1,
            statementDate: followUpDate,
          })),
        },
        ctx.actor,
      );
    const rows = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    await getDb(ctx.db)
      .insert(evidenceBinding)
      .values(
        rows.map((row): typeof evidenceBinding.$inferInsert => ({
          factKind: "manualEntry",
          factId: crypto.randomUUID(),
          basis: "baseline",
          scopeKind: "bankEvent",
          scopeKey: row.id,
          eventKey: `baseline:empty:bankEvent:${row.id}`,
        })),
      );
    await reconcileNow(
      ctx.db,
      rows.map((row) => ({ kind: "bankEvent", key: row.id })),
    );
    const kernel = await productionKernel();
    const registry = {
      ...kernel.registry,
      passes: new Map([
        [CLASSIFY_HISTORY, kernel.registry.passes.get(CLASSIFY_HISTORY)!],
      ]),
    };
    const machinery = new HouseholdMachineryFake();
    setCfEnv(fromPartial<Env>({ HOUSEHOLD_MACHINERY: machinery.namespace }));
    const makeDueNow = () => {
      const row = machinery.passes.get(`${CLASSIFY_HISTORY}\u0000default`);
      if (row) {
        row.nextDueAt = new Date(0).toISOString();
        row.state = "due";
        row.waitCause = null;
        row.claimToken = null;
        row.claimDeadline = null;
      }
    };
    return {
      setup,
      rows,
      machinery,
      makeDueNow,
      accept: (date = "2026-05-04") =>
        acceptStatementHistory(ctx.db, ctx.actor, {
          accountId: setup.account.output.id,
          from: date,
          to: date,
        }),
      page: async () => {
        const target = machinery
          .claimDuePasses()
          .find((item) => item.name === CLASSIFY_HISTORY);
        if (!target) return false;
        return runDispatchedPass(ctx.db, registry, target);
      },
    };
  }
  afterEach(() => setCfEnv(undefined));
  const answerHistory = (
    counterparty: "business" | "person" | null = "business",
  ) =>
    vi.spyOn(statementAsks.historyAsk, "produce").mockResolvedValue({
      output: {
        value: { kind: "purchase", counterparty },
        model: "synthetic",
      },
    });
  /** While `refused` is set, the plan and paid rungs history may use both refuse. */
  async function refuseHistoryFunding() {
    const funding = await import("~/server/ai/funding");
    const read = funding.readAiFundingStatus;
    const unavailable = {
      usable: false,
      blocker: "provider_refused",
      until: null,
    } as const;
    const state = { refused: false };
    const spy = vi
      .spyOn(funding, "readAiFundingStatus")
      .mockImplementation(async (...args) => {
        const status = await read(...args);
        return state.refused
          ? {
              ...status,
              plan: { ...status.plan, availability: unavailable },
              paid: { ...status.paid, availability: unavailable },
            }
          : status;
      });
    return Object.assign(state, { restore: () => spy.mockRestore() });
  }
  it("continues the interrupted selection on its late Answer, retaining an unrelated failure and a duplicate decision", async ({
    onTestFinished,
  }) => {
    const history = await retainedHistory("interrupted", 2);
    const { registry } = await productionKernel();
    const q = getDb(ctx.db);
    let release!: () => void;
    const transport = new Promise<void>((resolve) => {
      release = resolve;
    });
    const response = {
      output: {
        value: { kind: "purchase", counterparty: "business" },
        model: "synthetic",
      },
    };
    const call = answerHistory().mockImplementationOnce(async () => {
      await transport;
      return response;
    });
    onTestFinished(() => {
      release();
      call.mockRestore();
    });
    expect(await history.accept()).toMatchObject({ accepted: 2 });
    const firstPage = history.page();
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    const [sent] = await q
      .select()
      .from(ask)
      .where(eq(ask.feature, statementAsks.historyAsk.feature));
    const selection = async () =>
      (await q.select().from(statementHistorySelection))[0]!;
    const active = (await selection()).cursor;
    const first = [...history.rows].sort((a, b) =>
      a.id.localeCompare(b.id),
    )[0]!;
    expect(active).toMatchObject({ active: first.id });
    await q.execute(
      sql`UPDATE "Ask" SET "claimDeadline"=now() - interval '1 hour' WHERE id=${sent!.id}::uuid`,
    );
    await expireAsks(ctx.db, registry);
    history.makeDueNow();
    expect(await history.page()).toBe(true);
    expect(await history.page()).toBe(false);
    expect((await selection()).cursor).toMatchObject({ active: first.id });
    expect(
      (
        await q.execute<{
          found: number;
        }>(sql`SELECT 1 AS found FROM "AskScope" WHERE "askId"=${sent!.id}::uuid AND "scopeKind"=${"record"}
      AND "scopeKey"=${"sourceTransactionRecord:" + first.id} AND "cancelledAt" IS NULL`)
      ).rows,
    ).toHaveLength(1);
    expect(
      (await readAskRetryWork(ctx.db, registry, undefined)).automatic,
    ).toContainEqual(
      expect.objectContaining({
        entity: "sourceTransactionRecord",
        shortcode: first.shortcode,
      }),
    );
    // The old host advanced past the uncertain send and finished its selection.
    const unrelated = crypto.randomUUID();
    const failed = {
      [first.id]: `The ${sent!.feature} call for ${sent!.inputHash} went out and its outcome is unknown; it is not sent again automatically.`,
      [unrelated]: "Synthetic unrelated failure",
    };
    await q.execute(sql`UPDATE "StatementHistorySelection" SET "doneAt"=now(), cursor=cursor || jsonb_build_object('active', null,
      'drained', ${first.id}::text, 'failed', ${JSON.stringify(failed)}::jsonb)`);
    await resumeInterruptedHistory(ctx.db);
    expect((await selection()).cursor).toMatchObject({
      active: first.id,
      failed: { [unrelated]: failed[unrelated] },
    });
    expect(await history.page()).toBe(true);
    expect(await history.page()).toBe(false);
    const other = history.rows.find((row) => row.id !== first.id)!;
    const [observation] = await q
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.eventId, other.id));
    await createRepoIdentity(ctx, "financialTransaction", {
      accountId: history.setup.account.output.id,
      amount: Math.abs(Number(observation!.providerAmount)) / 100,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-05-04",
      postedDate: "2026-05-04",
      merchant: "Manual Unmatched Store",
    });
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${other.id}`,
        field: "kind",
        value: "purchase",
      },
    ]);
    release();
    await firstPage;
    while (await history.page()) {
      /* reach the genuine duplicate decision */
    }
    expect((await selection()).cursor).toMatchObject({
      active: null,
      evidenceWait: true,
      failed: { [unrelated]: failed[unrelated] },
    });
    const [duplicate] = await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: other.id },
    ]);
    expect(
      duplicate!.gaps
        .flatMap((gap) => gap.actions)
        .map((action) => action?.kind),
    ).toContain("same");
    expect(call).toHaveBeenCalledTimes(1);
    expect((await ledgerRows()).transactions).toHaveLength(2); // Existing candidate and one new booking.
  });

  it("keeps a returned ambiguous history call on its active occurrence", async ({
    onTestFinished,
  }) => {
    const history = await retainedHistory("ambiguous");
    const call = answerHistory().mockRejectedValueOnce(
      new Error("Synthetic interrupted transport"),
    );
    onTestFinished(() => call.mockRestore());
    await history.accept();
    while (await history.page()) {
      /* settle the wake racing the initial return */
    }
    const [selection] = await getDb(ctx.db)
      .select()
      .from(statementHistorySelection);
    expect(selection?.cursor).toMatchObject({
      active: history.rows[0]!.id,
    });
    expect(selection?.doneAt).toBeNull();
    expect(call).toHaveBeenCalledTimes(1);
    expect((await ledgerRows()).transactions).toHaveLength(0);
  });
  it("paces new history rows during daylight and stops filing classifications when funding refuses", async () => {
    const history = await retainedHistory("pacing", 2);
    const clock = Symbol.for("cubby.test.admission-clock-offset");
    const funding = await refuseHistoryFunding();
    const call = answerHistory().mockImplementation(async () => {
      funding.refused = true;
      return {
        output: {
          value: { kind: "purchase", counterparty: "business" },
          model: "synthetic",
        },
      };
    });
    try {
      vi.stubGlobal(clock, Date.parse("2026-01-15T10:00:00Z") - Date.now());
      expect(await history.accept()).toMatchObject({ accepted: 2 });
      expect(await history.page()).toBe(false);
      await reconcileNow(
        ctx.db,
        history.rows.map((row) => ({ kind: "bankEvent", key: row.id })),
      );
      expect(await getDb(ctx.db).select().from(ask)).toHaveLength(0);
      expect((await ledgerRows()).transactions).toHaveLength(0);
      vi.unstubAllGlobals();
      while (await history.page()) {
        /* The funded row settles before the selection parks. */
      }
      expect(call).toHaveBeenCalledTimes(1);
      expect(await getDb(ctx.db).select().from(ask)).toHaveLength(1);
      expect((await ledgerRows()).transactions.map((t) => t.kind)).toEqual([
        "purchase",
      ]);
      const work = await readBackgroundWork(ctx.db, ctx.actor, {});
      expect(work.groups).toContainEqual(
        expect.objectContaining({
          reason: "Waiting for funding",
          samples: [
            expect.objectContaining({
              record: {
                entity: "sourceTransactionRecord",
                id: expect.stringMatching(/^.+$/),
              },
            }),
          ],
          workClass: "immediate",
        }),
      );
      // Funding returns and the funding wait comes due.
      funding.refused = false;
      history.makeDueNow();
      vi.stubGlobal(clock, Date.parse("2026-01-15T10:00:00Z") - Date.now());
      expect(await history.page()).toBe(true);
      vi.unstubAllGlobals();
      while (await history.page()) {
        /* Drain admitted Pass continuations. */
      }
      expect(call).toHaveBeenCalledTimes(2);
      expect(await history.accept()).toMatchObject({
        accepted: 0,
        alreadyBooked: 2,
      });
      expect((await ledgerRows()).transactions.map((t) => t.kind)).toEqual([
        "purchase",
        "purchase",
      ]);
    } finally {
      vi.unstubAllGlobals();
      call.mockRestore();
      funding.restore();
    }
  });
  it("accepts a retained head only once and requires both funded votes", async () => {
    const history = await retainedHistory("abstention");
    const call = answerHistory(null);
    try {
      expect(await history.accept()).toMatchObject({
        accepted: 1,
        continuation: null,
      });
      expect(await history.accept()).toMatchObject({
        accepted: 0,
        skipped: { already_accepted: 1 },
      });
      while (await history.page()) {
        /* Drain the funded classification before asserting its receipt. */
      }
      expect(call).toHaveBeenCalledOnce();
      expect((await ledgerRows()).transactions).toHaveLength(0);
      await getDb(ctx.db)
        .update(sourceTransactionRecord)
        .set({ currentObservationId: null })
        .where(eq(sourceTransactionRecord.id, history.rows[0]!.id));
      await changed(ctx.db, {
        table: sourceTransactionRecord,
        ids: [history.rows[0]!.id],
        columns: ["currentObservationId"],
      });
      while (await history.page()) {
        /* The selection can finish after a replaced head. */
      }
      await (await productionKernel()).run(ctx.db, { budgetMs: 20_000 });
      expect(call).toHaveBeenCalledOnce();
      const work = await readBackgroundWork(ctx.db, ctx.actor, {});
      expect(work.groups).toContainEqual(
        expect.objectContaining({
          workClass: "routine",
          reason: "Waiting for fresh acceptance of the current observation",
          samples: [
            expect.objectContaining({
              record: {
                entity: "sourceTransactionRecord",
                id: history.rows[0]!.shortcode,
              },
            }),
          ],
        }),
      );
    } finally {
      call.mockRestore();
    }
  });
  it("drains a paged selection past a retained daily counter", async () => {
    const history = await retainedHistory("selection", 33);
    const failed = [...history.rows].sort((a, b) =>
      a.id.localeCompare(b.id),
    )[0]!;
    const call = answerHistory();
    try {
      await decide(
        ctx.db,
        ctx.actor,
        history.rows.slice(0, -1).map((row) => ({
          channel: "assignment",
          kind: "set",
          subject: `bank:${row.id}`,
          field: "kind",
          value: "purchase",
        })),
      );
      const [prior] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord)
        .where(eq(sourceTransactionRecord.eventId, history.rows.at(-1)!.id));
      const question = JSON.stringify({
        descriptor: prior!.rawDescription,
        merchant: prior!.merchant,
        category: prior!.sourceCategory,
        date: prior!.statementDate,
        amount: Number(-prior!.providerAmount) / 100,
        status: prior!.providerStatus,
        accountKind: "credit_card",
      });
      for (const [kind, feature, choice] of [
        [
          statementAsks.statementKindAsk,
          STATEMENT_TRANSACTION_KIND_FEATURE,
          "purchase",
        ],
        [
          statementAsks.counterpartyAsk,
          STATEMENT_COUNTERPARTY_FEATURE,
          "business",
        ],
      ] as const) {
        const request = statementAsks.choiceRequest(feature, question);
        const choices: readonly string[] = feature.choices;
        await getDb(ctx.db)
          .insert(answer)
          .values({
            inputHash: await inputHashOf(askEnvelope(kind, request)),
            feature: kind.feature,
            producer: kind.producer,
            promptVersion: kind.promptVersion,
            output: {
              value: {
                selectedIndex: choices.indexOf(choice),
                confidence: "high",
              },
              model: "synthetic",
            },
          });
      }
      const preview = await acceptStatementHistory(ctx.db, ctx.actor, {
        accounts: "all",
        preview: true,
      });
      expect(
        preview.preview?.accounts[history.setup.account.output.id],
      ).toMatchObject({ wouldAccept: 32, newBookings: 32 });
      expect(
        await getDb(ctx.db).select().from(statementHistorySelection),
      ).toHaveLength(0);
      const lastPreview = await acceptStatementHistory(ctx.db, ctx.actor, {
        accounts: "all",
        preview: true,
        previewAfter: preview.preview!.nextAfter!,
      });
      expect(
        lastPreview.preview?.accounts[history.setup.account.output.id],
      ).toMatchObject({ wouldAccept: 1, newBookings: 1 });
      expect(lastPreview.preview?.nextAfter).toBeNull();
      await decide(ctx.db, ctx.actor, [
        {
          channel: "assignment",
          kind: "set",
          subject: `bank:${failed.id}`,
          field: "rawDescription",
          value: "Synthetic rejected value",
        },
      ]);
      await getDb(ctx.db).execute(
        sql`ALTER TABLE "FinancialTransaction" ADD CONSTRAINT synthetic_history_row CHECK ("rawDescription" <> 'Synthetic rejected value')`,
      );
      const first = await history.accept();
      expect(first.accepted).toBe(32);
      await getDb(ctx.db)
        .execute(sql`UPDATE "StatementHistorySelection" SET cursor = cursor ||
            jsonb_build_object('day', to_char(now() AT TIME ZONE 'America/Los_Angeles','YYYY-MM-DD'), 'used', 400)`);
      await reconcileNow(
        ctx.db,
        history.rows
          .filter((row) => row.shortcode <= preview.preview!.nextAfter!)
          .map((row) => ({ kind: "bankEvent", key: row.id })),
      );
      expect((await ledgerRows()).transactions).toHaveLength(0);
      while (await history.page()) {
        /* Finish the retained selection. */
      }
      expect((await ledgerRows()).transactions).toHaveLength(32);
      const work = await readBackgroundWork(ctx.db, ctx.actor, {});
      expect(work.groups).toContainEqual(
        expect.objectContaining({
          reason: expect.stringContaining("synthetic_history_row"),
          samples: [
            expect.objectContaining({
              record: {
                entity: "sourceTransactionRecord",
                id: failed.shortcode,
              },
            }),
          ],
        }),
      );
      expect(
        await acceptStatementHistory(ctx.db, ctx.actor, {
          continuation: first.continuation!,
        }),
      ).toMatchObject({ accepted: 33, continuation: null });
      const [selection] = await getDb(ctx.db)
        .select()
        .from(statementHistorySelection);
      expect(call).not.toHaveBeenCalled();
      expect(
        await getDb(ctx.db).select().from(statementHistorySelection),
      ).toEqual([
        expect.objectContaining({
          selection: selection!.selection,
          cursor: expect.objectContaining({
            failed: {
              [failed.id]: expect.stringContaining("synthetic_history_row"),
            },
          }),
          doneAt: expect.any(Date),
        }),
      ]);
      await getDb(ctx.db).execute(
        sql`ALTER TABLE "FinancialTransaction" DROP CONSTRAINT synthetic_history_row`,
      );
      const retry = await history.accept();
      while (await history.page()) {
        /* finish the retry selection */
      }
      expect(
        await acceptStatementHistory(ctx.db, ctx.actor, {
          continuation: retry.continuation!,
        }),
      ).toMatchObject({ accepted: 1, alreadyBooked: 32 });
      expect((await ledgerRows()).transactions).toHaveLength(33);
    } finally {
      vi.unstubAllGlobals();
      call.mockRestore();
    }
  });
  it("stops after five consecutive row failures and leaves the unprocessed occurrence available for retry", async ({
    onTestFinished,
  }) => {
    const history = await retainedHistory("failed selection", 8);
    await decide(
      ctx.db,
      ctx.actor,
      history.rows.map((row) => ({
        channel: "assignment",
        kind: "set",
        subject: `bank:${row.id}`,
        field: "kind",
        value: "purchase",
      })),
    );
    await getDb(ctx.db).execute(
      sql`ALTER TABLE "FinancialTransaction" ADD CONSTRAINT synthetic_selection_failure CHECK (false) NOT VALID`,
    );
    onTestFinished(async () => {
      await getDb(ctx.db).execute(
        sql`ALTER TABLE "FinancialTransaction" DROP CONSTRAINT IF EXISTS synthetic_selection_failure`,
      );
    });
    expect(await history.accept()).toMatchObject({ accepted: 8 });
    while (await history.page()) {
      /* drain through the fifth failure */
    }
    const [selection] = await getDb(ctx.db)
      .select()
      .from(statementHistorySelection);
    const ordered = [...history.rows].sort((a, b) => a.id.localeCompare(b.id));
    const last = ordered[5]!;
    expect(selection).toMatchObject({
      doneAt: expect.any(Date),
      cursor: { consecutiveFailures: 5, drained: ordered[4]!.id },
    });
    const work = await readBackgroundWork(ctx.db, ctx.actor, {});
    expect(work.groups).toContainEqual(
      expect.objectContaining({
        reason: expect.stringMatching(
          /five consecutive row failures: .*synthetic_selection_failure/s,
        ),
        count: 3,
        samples: expect.arrayContaining(
          ordered.slice(5).map(({ shortcode }) =>
            expect.objectContaining({
              record: { entity: "sourceTransactionRecord", id: shortcode },
            }),
          ),
        ),
      }),
    );
    await getDb(ctx.db).execute(
      sql`ALTER TABLE "FinancialTransaction" DROP CONSTRAINT synthetic_selection_failure`,
    );
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: last.id }]);
    expect((await ledgerRows()).transactions).toHaveLength(0);
    expect(await history.accept()).toMatchObject({ accepted: 8 });
    while (await history.page()) {
      /* retry with a fresh member selection */
    }
    expect((await ledgerRows()).transactions).toHaveLength(8);
  });
  it("admits merchant identity and support only with funding and an admitted row after history booking", async () => {
    const history = await retainedHistory("follow-on");
    const twin = await createRepoIdentity(ctx, "financialTransaction", {
      accountId: history.setup.account.output.id,
      amount: 42.5,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-05-04",
      transactionDate: "2026-05-04",
      merchant: "Synthetic other store",
    });
    const funding = await refuseHistoryFunding();
    const call = answerHistory();
    const merchant = vi
      .spyOn(purchaseAsks.historyMerchant, "produce")
      .mockImplementation(async () => {
        funding.refused = true;
        return {
          output: {
            value: {
              name: "Synthetic Orchard",
              counterparty: "business",
              confidence: "high",
            },
            model: "synthetic",
          },
        };
      });
    const support = vi
      .spyOn(purchaseAsks.historySupport, "produce")
      .mockResolvedValue({
        output: {
          value: { selectedIndex: 0, confidence: "high" },
          model: "synthetic",
        },
      });
    try {
      await history.accept();
      await history.page();
      const scope = { kind: "bankEvent", key: history.rows[0]!.id };
      const [held] = await reconcileNow(ctx.db, [scope]);
      const distinct = held!.gaps
        .flatMap((g) => g.actions)
        .find((a) => a.kind === "distinct")!;
      expect(merchant).not.toHaveBeenCalled();
      await decide(ctx.db, ctx.actor, [
        {
          channel: "identity",
          kind: "distinct",
          subject: distinct.subject,
          field: distinct.field,
          scopes: [scope],
        },
      ]);
      await reconcileNow(ctx.db, [scope]);
      const charge = (await ledgerRows()).transactions.find(
        (t) => t.shortcode !== twin.output.id,
      );
      expect(charge).toBeDefined();
      await reconcileNow(ctx.db, [{ kind: "purchaseEvent", key: charge!.id }]);
      await getDb(ctx.db).execute(
        sql`UPDATE "StatementHistorySelection" SET cursor = cursor - 'evidenceWaitUntil'`,
      );
      history.makeDueNow();
      await history.page();
      vi.stubGlobal(
        Symbol.for("cubby.test.admission-clock-offset"),
        Date.parse("2026-01-15T10:00:00Z") - Date.now(),
      );
      await reconcileNow(ctx.db, [{ kind: "purchaseEvent", key: charge!.id }]);
      expect(merchant).toHaveBeenCalledOnce();
      expect(support).not.toHaveBeenCalled();
      expect(
        (await getDb(ctx.db).select().from(ask)).map((a) => a.feature).sort(),
      ).toEqual(
        [
          statementAsks.historyAsk.feature,
          purchaseAsks.historyMerchant.feature,
        ].sort(),
      );
      funding.refused = false;
      history.makeDueNow();
      expect(await history.page()).toBe(true);
      vi.unstubAllGlobals();
      await history.page();
      expect(support).toHaveBeenCalledOnce();
      expect(
        (await getDb(ctx.db).select().from(ask)).every((a) => a.hosted),
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      call.mockRestore();
      merchant.mockRestore();
      support.mockRestore();
      funding.restore();
    }
  });
  it("files the two immediate Asks for a single member acceptance during quiet hours", async () => {
    const history = await retainedHistory("single-member");
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    vi.stubGlobal(
      Symbol.for("cubby.test.admission-clock-offset"),
      Date.parse("2026-01-15T10:00:00Z") - Date.now(),
    );
    try {
      const result = await decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: observation!.shortcode,
          accountId: history.setup.account.output.id,
          application: { action: "create" },
        }),
      );
      expect(result.status).toBe("waiting");
      expect(
        (await getDb(ctx.db).select().from(ask))
          .map((row) => row.feature)
          .sort(),
      ).toEqual(
        [
          statementAsks.counterpartyAsk.feature,
          statementAsks.statementKindAsk.feature,
        ].sort(),
      );
      expect((await ledgerRows()).transactions).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  async function crossSourceCandidate(
    scenario:
      | "five days apart"
      | "same date"
      | "different descriptors"
      | "same descriptor two days apart"
      | "repeated same-source charge",
  ) {
    const history = await retainedHistory("cross-source");
    const { setup } = history;
    await recordSourceTransactionRecords(
      ctx.db,
      {
        ...setup.input,
        rows: setup.input.rows.map((row) => ({
          ...row,
          statementDate:
            scenario === "five days apart"
              ? "2026-05-09"
              : scenario === "same date"
                ? row.statementDate
                : scenario === "different descriptors" ||
                    scenario === "same descriptor two days apart"
                  ? "2026-05-02"
                  : "2026-05-05",
          ...(scenario === "different descriptors"
            ? {
                rawDescription: "Synthetic Ferry Ticket",
                merchant: "Synthetic Ferry",
              }
            : {}),
        })),
        import: {
          ...setup.input.import,
          source: "mint",
          fingerprint: "synthetic-history-copy",
        },
      },
      ctx.actor,
    );
    const [other] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.source, "mint"));
    await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: other!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "create", kindOverride: "purchase" },
      }),
    );
    const [existing] = (await ledgerRows()).transactions;
    const preview = await acceptStatementHistory(ctx.db, ctx.actor, {
      accounts: "all",
      preview: true,
    });
    return {
      history,
      setup,
      existing: existing!,
      counts: preview.preview?.accounts[setup.account.output.id],
    };
  }
  it("previews a booked cross-source twin five days outside the selected date", async () => {
    const { setup, existing } = await crossSourceCandidate("five days apart");
    const preview = await acceptStatementHistory(ctx.db, ctx.actor, {
      accountId: setup.account.output.id,
      from: "2026-05-04",
      to: "2026-05-04",
      preview: true,
    });
    expect(preview.preview?.accounts[setup.account.output.id]).toMatchObject({
      wouldAccept: 1,
      otherSourceBeyond3Days: 1,
      newBookings: 0,
    });
    expect((await ledgerRows()).transactions.map((t) => t.id)).toEqual([
      existing.id,
    ]);
  });
  it("previews collisions with eligible unbooked heads before the page cursor", async () => {
    const { setup, rows } = await retainedHistory("unbooked overlap");
    await recordSourceTransactionRecords(
      ctx.db,
      {
        ...setup.input,
        rows: [
          setup.input.rows[0]!,
          {
            ...setup.input.rows[0]!,
            statementDate: "2026-05-08",
            providerAmount: -setup.input.rows[0]!.providerAmount,
            rowPosition: 2,
          },
        ],
        import: {
          ...setup.input.import,
          source: "mint",
          fingerprint: "synthetic-unbooked-overlap",
        },
      },
      ctx.actor,
    );
    const other = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.source, "mint"));
    await getDb(ctx.db)
      .insert(evidenceBinding)
      .values(
        other.map((row) => ({
          factKind: "manualEntry" as const,
          factId: crypto.randomUUID(),
          basis: "baseline" as const,
          scopeKind: "bankEvent",
          scopeKey: row.eventId,
          eventKey: `baseline:empty:bankEvent:${row.eventId}`,
        })),
      );
    await decide(
      ctx.db,
      ctx.actor,
      other.map((row) => ({
        channel: "assignment",
        kind: "set",
        subject: `bank:${row.eventId}`,
        field: "accountId",
        value: setup.account.output.id,
      })),
    );
    const select = {
      accounts: "all",
      preview: true,
      to: "2026-05-04",
    } as const;
    const all = await acceptStatementHistory(ctx.db, ctx.actor, {
      accounts: "all",
      preview: true,
    });
    expect(all.preview?.accounts[setup.account.output.id]).toMatchObject({
      wouldAccept: 3,
      newBookings: 0,
      selectionCollisions: 2,
      otherSourceWithin3Days: 2,
      otherSourceBeyond3Days: 2,
    });
    const first = await acceptStatementHistory(ctx.db, ctx.actor, select);
    expect(first.preview?.accounts[setup.account.output.id]).toMatchObject({
      wouldAccept: 2,
      newBookings: 0,
      selectionCollisions: 2,
      otherSourceWithin3Days: 2,
      otherSourceBeyond3Days: 0,
    });
    const [sameDay] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        eq(
          sourceTransactionRecord.id,
          other.find((row) => row.statementDate === select.to)!.eventId,
        ),
      );
    const [after] = [rows[0]!.shortcode, sameDay!.shortcode].sort();
    const page = await acceptStatementHistory(ctx.db, ctx.actor, {
      ...select,
      previewAfter: parseShortcodeFor("sourceTransactionRecord", after!),
    });
    expect(page.preview?.accounts[setup.account.output.id]).toMatchObject({
      wouldAccept: 1,
      newBookings: 0,
      selectionCollisions: 1,
      otherSourceWithin3Days: 1,
    });
    await acceptStatementHistory(ctx.db, ctx.actor, {
      accounts: "all",
      from: "2026-05-08",
    });
    const pending = await acceptStatementHistory(ctx.db, ctx.actor, select);
    expect(pending.preview?.accounts[setup.account.output.id]).toMatchObject({
      wouldAccept: 2,
      otherSourceBeyond3Days: 1,
    });
  });
  async function expectDuplicateHold(key: string) {
    const [result] = await reconcileNow(ctx.db, [{ kind: "bankEvent", key }]);
    expect(result?.gaps.flatMap((g) => g.actions)).toContainEqual(
      expect.objectContaining({ kind: "same" }),
    );
    expect(
      await getDb(ctx.db)
        .select()
        .from(recordKey)
        .where(eq(recordKey.scopeKey, key)),
    ).toHaveLength(0);
    expect((await ledgerRows()).transactions).toHaveLength(1);
  }
  it("attaches an exact-date cross-source copy to its booked charge", async () => {
    const { history, existing, counts } =
      await crossSourceCandidate("same date");
    const call = answerHistory();
    try {
      expect(counts).toMatchObject({
        wouldAccept: 1,
        provenCopies: 1,
        duplicateHolds: 0,
      });
      await history.accept();
      await history.page();
      expect((await ledgerRows()).transactions.map((t) => t.id)).toEqual([
        existing.id,
      ]);
      expect(
        await getDb(ctx.db)
          .select()
          .from(recordKey)
          .where(eq(recordKey.scopeKey, history.rows[0]!.id)),
      ).toContainEqual(
        expect.objectContaining({ entityId: existing.id, minted: false }),
      );
    } finally {
      call.mockRestore();
    }
  });
  it.each(["different descriptors", "same descriptor two days apart"] as const)(
    "holds equal money two days apart: %s",
    async (scenario) => {
      const { history, counts } = await crossSourceCandidate(scenario);
      const call = answerHistory();
      try {
        expect(counts).toMatchObject({
          wouldAccept: 1,
          provenCopies: 0,
          duplicateHolds: 1,
        });
        await history.accept();
        await history.page();
        await expectDuplicateHold(history.rows[0]!.id);
      } finally {
        call.mockRestore();
      }
    },
  );
  it("never attaches two charges four days apart from one source to the same transaction", async () => {
    const { history, setup, existing } = await crossSourceCandidate(
      "repeated same-source charge",
    );
    const call = answerHistory();
    try {
      await history.accept();
      await history.page();
      expect(
        await getDb(ctx.db)
          .select()
          .from(recordKey)
          .where(eq(recordKey.scopeKey, history.rows[0]!.id)),
      ).toContainEqual(
        expect.objectContaining({ entityId: existing.id, minted: false }),
      );
      await recordSourceTransactionRecords(
        ctx.db,
        {
          ...setup.input,
          import: {
            ...setup.input.import,
            fingerprint: "synthetic-recurring-charge",
          },
          rows: setup.input.rows.map((row) => ({
            ...row,
            statementDate: "2026-05-08",
          })),
        },
        ctx.actor,
      );
      const [repeat] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord)
        .where(eq(sourceTransactionRecord.statementDate, "2026-05-08"));
      const key = repeat!.eventId;
      await getDb(ctx.db)
        .insert(evidenceBinding)
        .values({
          factKind: "manualEntry",
          factId: crypto.randomUUID(),
          basis: "baseline",
          scopeKind: "bankEvent",
          scopeKey: key,
          eventKey: `baseline:empty:bankEvent:${key}`,
        });
      expect(
        await acceptStatementHistory(ctx.db, ctx.actor, {
          accounts: "all",
          from: "2026-05-08",
        }),
      ).toMatchObject({ accepted: 1 });
      while (await history.page()) {
        /* Finish both selections. */
      }
      await expectDuplicateHold(key);
    } finally {
      call.mockRestore();
    }
  });
  it("holds ambiguous candidates for a member before the bulk-accepted head creates money", async () => {
    const history = await retainedHistory("ambiguous");
    await createRepoIdentity(ctx, "financialTransaction", {
      accountId: history.setup.account.output.id,
      amount: 42.5,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-05-05",
      transactionDate: "2026-05-05",
      merchant: "Synthetic possible copy",
    });
    const call = answerHistory();
    try {
      await history.accept();
      await history.page();
      const [observed] = await reconcileNow(ctx.db, [
        { kind: "bankEvent", key: history.rows[0]!.id },
      ]);
      expect(observed?.gaps).toContainEqual(
        expect.objectContaining({
          actor: "you",
          actions: expect.arrayContaining([
            expect.objectContaining({ kind: "same" }),
          ]),
        }),
      );
      expect((await ledgerRows()).transactions).toHaveLength(1);
    } finally {
      call.mockRestore();
    }
  });
  it("holds changed money after the first bulk-authorized booking", async () => {
    const history = await retainedHistory(
      "revision",
      1,
      "synthetic-history-revision",
    );
    const call = answerHistory();
    try {
      await history.accept();
      await history.page();
      const first = (await ledgerRows()).transactions[0]!;
      expect(first).toBeDefined();
      const scope = { kind: "bankEvent", key: history.rows[0]!.id };
      const input = history.setup.input;
      await recordSourceTransactionRecords(
        ctx.db,
        {
          ...input,
          import: { ...input.import, fingerprint: "synthetic-revised-history" },
          rows: input.rows.map((r) => ({ ...r, providerAmount: -99 })),
        },
        ctx.actor,
      );
      const [revision] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord)
        .where(eq(sourceTransactionRecord.providerAmount, -9900n));
      // A synthetic provider revision selects the new immutable head on the same occurrence.
      await getDb(ctx.db)
        .update(sourceTransactionRecord)
        .set({ currentObservationId: revision!.id, reviewState: "ready" })
        .where(eq(sourceTransactionRecord.id, history.rows[0]!.id));
      await reconcileNow(ctx.db, [scope]);
      expect(
        (await ledgerRows()).transactions.find((t) => t.id === first.id)
          ?.amount,
      ).toBe(4250n);
      expect(
        await getDb(ctx.db)
          .select()
          .from(drift)
          .where(eq(drift.scopeKey, scope.key)),
      ).toHaveLength(1);
    } finally {
      call.mockRestore();
    }
  });

  it("lets a newer finance apply kind override supersede a member edit", async () => {
    const setup = await fixture("synthetic-kind-override");
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "create", kindOverride: "other" },
      }),
    );
    const [transaction] = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    await updateFinancialTransaction(
      ctx.db,
      parseShortcodeFor("financialTransaction", transaction!.shortcode),
      { kind: "adjustment" },
      ctx.actor,
    );
    expect((await ledgerRows()).transactions[0]?.kind).toBe("adjustment");
    await applyKernelCharge(setup);
    expect((await ledgerRows()).transactions[0]?.kind).toBe("purchase");
    await expectFixedPoint();
  });
  const applyKernelCharge = async (
    setup: Awaited<ReturnType<typeof fixture>>,
    action: "create" | "book" = "book",
  ) => {
    const [row] = await getDb(ctx.db).select().from(sourceTransactionRecord);
    return decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: row!.shortcode,
        accountId: setup.account.output.id,
        application: { action, kindOverride: "purchase" },
      }),
    );
  };
  const ledgerRows = async () => ({
    transactions: await getDb(ctx.db).select().from(financialTransaction),
    purchases: await getDb(ctx.db).select().from(purchaseTable),
    expenses: await getDb(ctx.db).select().from(expense),
    allocations: await getDb(ctx.db)
      .select()
      .from(financialTransactionAllocation),
  });
  it("books a unique merchant-name match and saves the statement alias", async () => {
    const setup = await fixture(
      null,
      "member",
      23.4,
      true,
      "SYNTHETIC FARM STAND",
      "unknown",
      null,
    );
    await applyKernelCharge(setup, "create");
    const [charge] = (await ledgerRows()).transactions;
    if (!charge) throw new Error("Expected the recorded CSV charge");
    await reconcileNow(ctx.db, [{ kind: "purchaseEvent", key: charge.id }]);
    expect((await ledgerRows()).purchases).toHaveLength(1);
    const [seller] = await getDb(ctx.db)
      .select()
      .from(vendorTable)
      .where(eq(vendorTable.name, "Synthetic Orchard"));
    expect(seller?.aliases).toContain("synthetic farm stand");
  });

  it("records a researched seller shortlist once and saves the selected Vendor alias", async () => {
    const setup = await fixture(
      null,
      "member",
      42.5,
      false,
      "SYNTHETIC FARM STAND",
    );
    await applyKernelCharge(setup, "create");
    const [charge] = (await ledgerRows()).transactions;
    if (!charge) throw new Error("Expected the recorded charge");
    const scope = { kind: "purchaseEvent", key: charge.id };
    const { groupAnswer, GROUP_ANSWER_FIELD } =
      await import("@cubby/schemas/kernel/stage");
    const { machineryHandlers } =
      await import("~/server/domains/work/operations/machinery.server");
    const { systemPrincipal } = await import("~/server/http/authenticate");
    const { output: seller } = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Farm Shop",
    });
    const { output: alternative } = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Farm Alternative",
    });
    const [research] = await reconcileNow(ctx.db, [scope]);
    const offer = research?.gaps
      .flatMap((gap) => gap.actions)
      .find((action) => action.field === GROUP_ANSWER_FIELD);
    if (!offer) throw new Error("Expected an offered seller research action");
    const draft = groupAnswer.parse(offer.value);
    const request = (actorContext: typeof ctx.actor) => ({
      headers: new Headers(),
      signal: new AbortController().signal,
      principal: systemPrincipal({
        ...buildKernelContext(ctx.db, ctx.actor.userId),
        actorContext,
      }),
    });
    const answer = (
      action: typeof offer,
      value: NonNullable<typeof offer.value>,
    ) => ({
      entity: "financialTransaction" as const,
      id: parseShortcodeFor("financialTransaction", charge.shortcode),
      decisions: [
        {
          channel: action.channel,
          kind: action.kind,
          subject: action.subject,
          field: action.field,
          value,
        },
      ],
    });
    const researched = await machineryHandlers.operations.decide({
      data: answer(offer, {
        ...draft,
        candidates: [seller.id, alternative.id],
      }),
      request: request({ ...ctx.actor, agentId: "pi:synthetic" }),
    });
    expect(researched.ok).toBe(true);
    const [held] = await reconcileNow(ctx.db, [scope]);
    const choices =
      held?.gaps
        .flatMap((gap) => gap.actions)
        .filter((action) => action.field === GROUP_ANSWER_FIELD) ?? [];
    expect(
      choices.map((action) => groupAnswer.parse(action.value).choice).sort(),
    ).toEqual(
      [seller.id, alternative.id, "waitForStatementSellerEvidence"].sort(),
    );
    const choice = choices.find(
      (action) => groupAnswer.parse(action.value).choice === seller.id,
    );
    if (!choice?.value)
      throw new Error("Expected the researched Vendor choice");
    const approved = await machineryHandlers.operations.decide({
      data: answer(choice, choice.value),
      request: request(ctx.actor),
    });
    if (!approved.ok)
      throw new Error(approved.error.reason + " " + approved.error.message);
    const [updated] = await getDb(ctx.db)
      .select()
      .from(vendorTable)
      .where(eq(vendorTable.shortcode, seller.id));
    expect(updated?.aliases).toContain("synthetic farm stand");
    expect((await reconcileNow(ctx.db, [scope]))[0]?.gaps).not.toEqual(
      held?.gaps,
    );
  });
  it("retains a statement rejection through a kernel replay", async () => {
    const setup = await fixture("kernel-reject");
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    const result = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        application: { action: "reject" },
      }),
    );
    expect(result.status).toBe("rejected");
    await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: observation!.eventId },
    ]);
    expect(await ledgerRows()).toEqual({
      transactions: [],
      purchases: [],
      expenses: [],
      allocations: [],
    });
    expect(setup.recorded).toBeDefined();
    await expectFixedPoint();
  });
  it("attaches statement evidence to the older reviewed bank event", async () => {
    const setup = await fixture("kernel-attach");
    const target = await createRepoIdentity(ctx, "financialTransaction", {
      accountId: setup.account.output.id,
      amount: 42.5,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-05-04",
      transactionDate: "2026-05-04",
      merchant: "Synthetic Orchard",
    });
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    const result = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: {
          action: "attach",
          kindOverride: "purchase",
          transactionId: target.output.id,
          fields: ["amount", "status"],
        },
      }),
    );
    expect(result.transactionId).toBe(target.output.id);
    const live = (await ledgerRows()).transactions.filter(
      (row) => row.deletedAt === null,
    );
    expect(live).toHaveLength(1);
    expect(live[0]?.shortcode).toBe(target.output.id);
    const [first] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    const secondInput = {
      ...setup.input,
      import: {
        ...setup.input.import,
        source: "mint",
        fingerprint: "synthetic-cross-source",
      },
    };
    await recordSourceTransactionRecords(ctx.db, secondInput, ctx.actor);
    const [other] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        and(
          isNotNull(sourceTransactionRecord.identityKind),
          eq(sourceTransactionRecord.source, "mint"),
        ),
      );
    const second = other!.id;
    await getDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({
        acceptedTransactionId: live[0]!.id,
        accountId: live[0]!.accountId,
        reviewState: "ready",
      })
      .where(eq(sourceTransactionRecord.id, second));
    await changed(ctx.db, {
      table: sourceTransactionRecord,
      ids: [second],
      columns: ["acceptedTransactionId", "accountId", "reviewState"],
    });
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: second }]);
    await recordSourceTransactionRecords(ctx.db, setup.input, ctx.actor);
    await recordSourceTransactionRecords(ctx.db, secondInput, ctx.actor);
    await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: first!.id },
      { kind: "bankEvent", key: second },
    ]);
    const after = await ledgerRows();
    expect(after.transactions.filter((row) => !row.deletedAt)).toHaveLength(1);
    expect(after.purchases.filter((row) => !row.deletedAt)).toHaveLength(1);
    expect(after.expenses.filter((row) => !row.deletedAt)).toHaveLength(1);

    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(sourceTransactionRecord)
          .where(isNotNull(sourceTransactionRecord.identityKind))
      )[0]?.acceptedTransactionId,
    ).toBe(live[0]?.id);
    await expectFixedPoint();
  });
  it.each([
    { flow: "an attach", bare: [], action: "attach" },
    {
      flow: "a create after a bare attach",
      bare: ["attach"],
      action: "create",
    },
  ] as const)(
    "projects the posted observation's status onto an observed transaction on $flow",
    async ({ bare, action }) => {
      const setup = await fixture("observed-to-posted");
      const target = await createRepoIdentity(ctx, "financialTransaction", {
        accountId: setup.account.output.id,
        amount: 42.5,
        kind: "purchase",
        status: "observed",
        transactionDate: "2026-05-04",
        merchant: "Synthetic Orchard",
      });
      const [observation] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord);
      expect(observation?.providerStatus).toBe("posted");
      const apply = (
        action: "attach" | "create",
        fields: ("status" | "amount")[],
      ) =>
        decideStatement(
          ctx.db,
          ctx.actor,
          statementDecisionInput.parse({
            observationId: observation!.shortcode,
            accountId: setup.account.output.id,
            application: {
              action,
              kindOverride: "purchase",
              transactionId: action === "attach" ? target.output.id : undefined,
              fields,
            },
          }),
        );
      const status = async () =>
        (await ledgerRows()).transactions
          .filter((row) => !row.deletedAt)
          .map((row) => [row.shortcode, row.status]);
      // A bare attach takes no observation field.
      for (const step of bare)
        expect((await apply(step, [])).transactionId).toBe(target.output.id);
      expect(await status()).toEqual([[target.output.id, "observed"]]);
      const applied = await apply(action, ["status", "amount"]);
      expect(applied.transactionId).toBe(target.output.id);
      expect(await status()).toEqual([[target.output.id, "posted"]]);
      expect((await apply(action, ["status", "amount"])).transactionId).toBe(
        target.output.id,
      );
      expect(await status()).toEqual([[target.output.id, "posted"]]);
      await expectFixedPoint();
    },
  );
  it("leaves a possible manual transaction duplicate unbooked until identity is decided", async () => {
    const setup = await fixture("manual-duplicate");
    const manual = await createRepoIdentity(ctx, "financialTransaction", {
      accountId: setup.account.output.id,
      amount: 42.5,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-05-02",
      postedDate: "2026-05-02",
      merchant: "Synthetic Orchard",
    });
    const [manualTransaction] = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    await reconcileNow(ctx.db, [
      { kind: "purchaseEvent", key: manualTransaction!.id },
    ]);
    const [occurrence] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${occurrence!.id}`,
        field: "accountId",
        value: setup.account.output.id,
      },
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${occurrence!.id}`,
        field: "kind",
        value: "purchase",
      },
    ]);
    const outcomes = await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: occurrence!.id },
    ]);
    expect(
      outcomes
        .flatMap((row) => row.gaps)
        .flatMap((gap) => gap.actions)
        .map((action) => action.kind),
    ).toEqual(["same", "distinct"]);
    // Identity stays the member's; no paid advisory label is owed for it.
    expect(
      (await getDb(ctx.db).select().from(ask)).map((row) => row.feature),
    ).not.toContain("statement-charge-identity");
    expect((await ledgerRows()).transactions).toHaveLength(1);
    expect((await ledgerRows()).purchases).toHaveLength(1);
    expect((await ledgerRows()).expenses).toHaveLength(1);
    const [transaction] = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    expect(transaction!.shortcode).toBe(manual.output.id);
    await decide(ctx.db, ctx.actor, [
      {
        channel: "identity",
        kind: "same",
        subject: `bank:${occurrence!.id}`,
        field: `financialTransaction:${transaction!.id}`,
      },
    ]);
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: occurrence!.id }]);
    expect((await ledgerRows()).transactions).toHaveLength(1);
    expect((await ledgerRows()).purchases).toHaveLength(1);
    expect((await ledgerRows()).expenses).toHaveLength(1);
    await expectFixedPoint();
  });

  const bankEventSeq = async (key: string) => {
    const dirty = await getDb(ctx.db).execute<{ seq: string | number }>(
      sql`SELECT coalesce(max(seq), 0) AS seq FROM "ScopeDirty" WHERE "scopeKind"='bankEvent' AND "scopeKey"=${key}`,
    );
    return Number(dirty.rows[0]!.seq);
  };

  it("routes only unaccepted statements when a provider alias changes claimant", async () => {
    const setup = await fixture("synthetic-alias-first");
    const otherAccountId = "synthetic-unrelated-account";
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        ...setup.input,
        import: { ...setup.input.import, fingerprint: "synthetic-alias-other" },
        rows: setup.input.rows.map((row) => ({
          ...row,
          accountDescriptor: "Synthetic unrelated card",
          providerAmount: -175,
          providerTransactionId: "synthetic-alias-other",
          providerAccountId: otherAccountId,
          providerData: {
            id: "synthetic-alias-other",
            account_id: otherAccountId,
          },
        })),
      }),
      ctx.actor,
    );
    const occurrences = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    const first = occurrences.find(
      (row) => row.providerIdentity === "synthetic-alias-first",
    )!;
    const other = occurrences.find(
      (row) => row.providerIdentity === "synthetic-alias-other",
    )!;
    const inputs = [first, other].map((row) => ({
      kind: "bankEvent",
      key: row.id,
    }));
    await reconcileNow(ctx.db, inputs);
    expect(await bankEventSeq(first.id)).toBe(0);
    expect(await bankEventSeq(other.id)).toBe(0);

    await updateFinancialAccount(
      ctx.db,
      setup.account.output.id,
      {
        sourceAliases: [
          {
            source: "monarch",
            alias: "Synthetic card 4242",
            externalAccountId: "synthetic-statement-account",
          },
        ],
      },
      ctx.actor,
    );

    expect(await bankEventSeq(first.id)).toBeGreaterThan(0);
    expect(await bankEventSeq(other.id)).toBe(0);
    const [matched] = await reconcileNow(ctx.db, [inputs[0]!]);
    expect(matched?.gaps).not.toContainEqual(
      expect.objectContaining({ input: "the financial account" }),
    );
    expect((await ledgerRows()).transactions).toHaveLength(0);

    const db = getDb(ctx.db);
    const observation = await getRelationalDb(
      db,
    ).query.sourceTransactionRecord.findFirst({
      where: { eventId: first.id },
    });
    const accepted = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        application: { action: "create", kindOverride: "purchase" },
      }),
    );
    expect(accepted.status).toBe("applied");
    const before = await ledgerRows();
    const readAcceptedScope = () =>
      db.select().from(scopeState).where(eq(scopeState.scopeKey, first.id));
    const acceptedScope = await readAcceptedScope();
    const pendingSeq = await bankEventSeq(first.id);
    const loser = (await getRelationalDb(db).query.financialAccount.findFirst({
      where: { shortcode: setup.account.output.id },
    }))!;
    expect(before.transactions[0]?.accountId).toBe(loser.id);

    // Seed a legacy cross-Account collision, then use the published keeper choice.
    const winner = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic alias keeper",
      identity: loser.identity,
      ledgerPartyId: loser.ledgerPartyId,
      sourceAliases: loser.sourceAliases,
    });
    await changed(ctx.db, {
      table: financialAccount,
      ids: [winner.id],
      columns: ["sourceAliases"],
      after: [winner],
      created: true,
    });
    const [claim] = await db
      .select({ kind: scopeDirty.scopeKind, key: scopeDirty.scopeKey })
      .from(scopeDirty)
      .where(sql`starts_with(${scopeDirty.scopeKey}, ${accountAliasPrefix})`);
    if (!claim) throw new Error("Expected the new alias group to be queued");
    await reconcileNow(ctx.db, [claim]);
    const party = loser.ledgerPartyId!;
    const { items } = await needsYou(ctx.db, {
      memberPartyId: party,
      entities: ["financialAccount"],
    });
    const actions = items[0]?.actions ?? [];
    expect(actions.map(({ label }) => label).sort()).toEqual(
      [
        `Keep on ${loser.shortcode} (1 accepted)`,
        `Keep on ${winner.shortcode} (0 accepted)`,
      ].sort(),
    );
    const choice = actions.find(
      (action) =>
        action.field === accountAliasKeeperField &&
        action.subject === `financialAccount:${winner.id}`,
    );
    await keepAccountAlias(ctx.db, ctx.actor, party, choice?.value, winner.id);
    expect(await bankEventSeq(first.id)).toBe(pendingSeq);
    expect(await bankEventSeq(other.id)).toBe(0);
    expect(await ledgerRows()).toEqual(before);
    expect(await readAcceptedScope()).toEqual(acceptedScope);
    expect(await db.select().from(drift)).toEqual([]);
    expect(
      (await db.select().from(financialAccount))
        .map(({ sourceAliases }) => sourceAliases.length)
        .sort(),
    ).toEqual([0, 1]);
    expect(
      (
        await needsYou(ctx.db, {
          memberPartyId: party,
          entities: ["financialAccount"],
        })
      ).items,
    ).toEqual([]);
  });

  // A synthetic statement row on its own import, keyed by its fingerprint.
  const statementRow = async (
    fingerprint: string,
    row: {
      accountDescriptor: string;
      providerAccountId?: string;
      amount: number;
    },
  ) => {
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: `${fingerprint}.csv`,
          fingerprint,
          dateKind: "posted",
          rowCountDeclared: null,
          notes: null,
        },
        rows: [
          {
            accountDescriptor: row.accountDescriptor,
            statementDate: "2026-05-04",
            providerAmount: -row.amount,
            merchant: "Synthetic Orchard",
            rawDescription: "SYNTHETIC ORCHARD",
            sourceCategory: "Groceries",
            providerTransactionId: row.providerAccountId ? fingerprint : null,
            ...(row.providerAccountId
              ? {
                  providerAccountId: row.providerAccountId,
                  providerData: {
                    id: fingerprint,
                    account_id: row.providerAccountId,
                  },
                }
              : {}),
            providerStatus: "posted",
            providerNotes: null,
            rowPosition: 1,
          },
        ],
      }),
      ctx.actor,
    );
    const [occurrence] = (
      await repositoryQueries(ctx.db).execute<{ id: string }>(sql`
        SELECT o.id FROM "SourceTransactionRecord" o
        JOIN "SourceTransactionRecord" r ON r.id = o."currentObservationId"
        JOIN "TransactionImport" i ON i.id = r."batchId"
        WHERE o.id = o."eventId" AND i.fingerprint = ${fingerprint}`)
    ).rows;
    return occurrence!;
  };

  it("routes a provider Vendor change only to statements on or matching its accounts", async () => {
    const setup = await fixture("synthetic-provider-booked");
    const issuer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Issuer",
    });
    await getDb(ctx.db)
      .update(financialAccount)
      .set({ providerVendorId: issuer.id })
      .where(eq(financialAccount.shortcode, setup.account.output.id));
    expect((await applyKernelCharge(setup)).status).toBe("applied");
    const [booked] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        and(
          isNotNull(sourceTransactionRecord.identityKind),
          eq(
            sourceTransactionRecord.providerIdentity,
            "synthetic-provider-booked",
          ),
        ),
      );
    // An unbooked statement naming the account's card ending, and one on an
    // account no provider issues.
    const pending = await statementRow("synthetic-provider-pending", {
      accountDescriptor: "Synthetic Issuer Visa 4242",
      amount: 31.5,
    });
    const unrelated = await statementRow("synthetic-provider-unrelated", {
      accountDescriptor: "Synthetic unrelated checking",
      amount: 64.25,
    });
    const keys = [booked!.id, pending.id, unrelated.id];
    await reconcileNow(
      ctx.db,
      keys.map((key) => ({ kind: "bankEvent", key })),
    );
    const seqs = () => Promise.all(keys.map(bankEventSeq));
    const settled = await seqs();

    // A merchant Vendor no account names as its provider reaches no statement.
    const [orchard] = await getDb(ctx.db)
      .select()
      .from(vendorTable)
      .where(eq(vendorTable.name, "Synthetic Orchard"));
    await changed(ctx.db, {
      table: vendorTable,
      ids: [orchard!.id],
      columns: ["aliases"],
    });
    expect(await seqs()).toEqual(settled);

    await getDb(ctx.db)
      .update(vendorTable)
      .set({ aliases: ["Synthetic Issuer Card Services"] })
      .where(eq(vendorTable.id, issuer.id));
    await changed(ctx.db, {
      table: vendorTable,
      ids: [issuer.id],
      columns: ["aliases"],
    });
    const [bookedSeq, pendingSeq, unrelatedSeq] = await seqs();
    expect(bookedSeq).toBeGreaterThan(settled[0]!);
    expect(pendingSeq).toBeGreaterThan(settled[1]!);
    expect(unrelatedSeq).toBe(settled[2]);
  });

  it("stops at a descriptor another provider account claims instead of a card match", async () => {
    const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic card member",
      kind: "member",
      userId: null,
    });
    const bank = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Bank",
    });
    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic bank card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: owner.id,
      providerVendorId: bank.id,
      cardNumbers: [
        {
          last4: "4242",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic Bank Visa 4242",
          externalAccountId: "synthetic-provider-a",
        },
      ],
    });
    // Provider account B reports the descriptor provider account A claims.
    const occurrence = await statementRow("synthetic-conflict-b", {
      accountDescriptor: "Synthetic Bank Visa 4242",
      providerAccountId: "synthetic-provider-b",
      amount: 17.25,
    });
    const [outcome] = await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: occurrence.id },
    ]);
    expect(outcome?.gaps).toContainEqual(
      expect.objectContaining({ input: "the financial account" }),
    );
    expect(
      (await ledgerRows()).transactions.filter(
        (row) => row.accountId === card.id,
      ),
    ).toEqual([]);
  });

  it("learns no account for a statement row without a provider account id", async () => {
    const setup = await fixture();
    expect((await applyKernelCharge(setup)).status).toBe("applied");
    await updateFinancialAccount(
      ctx.db,
      setup.account.output.id,
      { sourceAliases: [] },
      ctx.actor,
    );
    const unscoped = await statementRow("synthetic-unmapped-card", {
      accountDescriptor: setup.input.rows[0]!.accountDescriptor,
      amount: 23.75,
    });
    const [outcome] = await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: unscoped.id },
    ]);
    expect(outcome?.gaps).toContainEqual(
      expect.objectContaining({ input: "the financial account" }),
    );
  });

  it("dirties a bank event when a matching transaction appears on another day of its posting window", async () => {
    const setup = await fixture("window-candidate");
    const [occurrence] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: occurrence!.id }]);
    const transaction = {
      accountId: setup.account.output.id,
      kind: "purchase",
      status: "posted",
      merchant: "Synthetic Nursery",
    } as const;
    const settled = await bankEventSeq(occurrence!.id);
    await createRepoIdentity(ctx, "financialTransaction", {
      ...transaction,
      amount: 7.25,
      transactionDate: "2026-01-10",
      postedDate: "2026-01-10",
    });
    expect(await bankEventSeq(occurrence!.id)).toBe(settled);
    await createRepoIdentity(ctx, "financialTransaction", {
      ...transaction,
      amount: 42.5,
      transactionDate: "2026-05-05",
      postedDate: "2026-05-05",
    });
    expect(await bankEventSeq(occurrence!.id)).toBeGreaterThan(settled);
  });

  it("loads and invalidates manual history across merchant whitespace variants", async () => {
    const setup = await fixture("merchant-history");
    const [occurrence] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: occurrence!.id }]);
    const settled = await bankEventSeq(occurrence!.id);
    await createRepoIdentity(ctx, "financialTransaction", {
      accountId: setup.account.output.id,
      amount: 7.25,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-01-10",
      postedDate: "2026-01-10",
      merchant: "\u00a0synthetic\t ORCHARD\u00a0",
    });
    expect(await bankEventSeq(occurrence!.id)).toBeGreaterThan(settled);
    const { registry } = await productionKernel();
    const index = registry.indexes
      .get("ManualEntry")
      ?.find((index) => index.name === "manualTransaction.merchant");
    const reads = createReads(
      repositoryQueries(ctx.db),
      registry.reconcilers.get("bankEvent")!,
      [occurrence!.id],
      new KeyLedger(),
      { locked: false, hideBaseline: false },
    );
    expect(
      await reads.lookup(manualEntry, index!, [
        statementMerchantKey("Synthetic Orchard"),
      ]),
    ).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          merchant: expect.stringContaining("\t"),
        }),
      }),
    ]);
  });

  async function addSpending(
    setup: Awaited<ReturnType<typeof fixture>>,
    date: string,
    cost: number,
    payments: readonly number[] = [],
    order: { orderId?: string; purchaserOverrideId?: string } = {},
  ) {
    const [seller] = await getDb(ctx.db)
      .select()
      .from(vendorTable)
      .where(eq(vendorTable.name, "Synthetic Orchard"));
    const { output: purchase } = await createRepoIdentity(ctx, "purchase", {
      vendorId: seller!.shortcode,
      date,
      ...order,
    });
    await createRepoIdentity(ctx, "expense", {
      name: "Synthetic recurring purchase",
      purchaseId: purchase.id,
      date,
      cost,
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    for (const paid of payments)
      await createRepoIdentity(ctx, "financialTransaction", {
        accountId: setup.account.output.id,
        amount: paid,
        kind: "purchase",
        status: "posted",
        postedDate: date,
        allocations: [{ purchaseId: purchase.id, amount: paid }],
      });
    return purchase.id;
  }

  it.each([
    "older open remainder",
    "undated payment",
    "fully settled bank copy",
    "proven new order after a settled undated payment",
    "single exact Purchase missing a posted statement",
    "single exact Purchase missing a payment date",
    "single exact Purchase at a Vendor without dated payments",
    "manual charge with one exact Purchase",
    "statusless CSV charge with one exact Purchase",
  ])("checks settlement against a %s", async (kind) => {
    const newOrder =
      kind === "proven new order after a settled undated payment";
    const missingStatement =
      kind === "single exact Purchase missing a posted statement";
    const missingPayment =
      kind === "single exact Purchase missing a payment date";
    const undatedVendor =
      kind === "single exact Purchase at a Vendor without dated payments";
    const manual = kind === "manual charge with one exact Purchase";
    const csv = kind === "statusless CSV charge with one exact Purchase";
    const proveOrder =
      newOrder ||
      missingStatement ||
      missingPayment ||
      undatedVendor ||
      manual ||
      csv;
    const amount = proveOrder ? 50 : 60;
    const setup = await fixture(
      null,
      "member",
      amount,
      true,
      undefined,
      "posted",
      missingStatement ? "pending" : proveOrder && !csv ? "posted" : null,
    );
    const partial = kind === "older open remainder";
    const copy = kind === "fully settled bank copy";
    const code = await addSpending(
      setup,
      copy ? "2026-04-27" : missingPayment ? "2026-04-30" : "2026-04-01",
      partial ? 100 : newOrder ? 80 : missingPayment ? 25 : amount,
      partial ? [40] : copy ? [amount] : newOrder ? [30, 50] : [],
    );
    const payment = async (
      id: string,
      cents: bigint,
      chargedAt: Date | null,
      evidenceIndex = 0,
    ) => {
      const [purchase] = await getDb(ctx.db)
        .select({ id: purchaseTable.id })
        .from(purchaseTable)
        .where(eq(purchaseTable.shortcode, id));
      await getDb(ctx.db).insert(purchasePaymentEvidence).values({
        purchaseId: purchase!.id,
        amountMinor: cents,
        tender: "card",
        evidenceIndex,
        chargedAt,
      });
    };
    let target = code;
    if (newOrder || kind === "undated payment")
      await payment(code, BigInt(amount * 100), null);
    if (missingPayment)
      await payment(code, 2500n, new Date("2026-04-30T19:00:00Z"));
    if (proveOrder) {
      if (newOrder)
        await payment(code, 3000n, new Date("2026-04-01T19:00:00Z"), 1);
      const buyer = await insertWithShortcode(ctx.db, "ledgerParty", {
        kind: "member",
        name: "Synthetic later buyer",
        userId: ctx.actor.userId,
      });
      await updateFinancialAccount(
        ctx.db,
        setup.account.output.id,
        { ledgerPartyId: buyer.shortcode },
        ctx.actor,
      );
      target = await addSpending(setup, "2026-05-04", amount, [], {
        orderId: "SYN-LATER-50",
        purchaserOverrideId: buyer.shortcode,
      });
      await payment(
        target,
        5000n,
        missingPayment || undatedVendor
          ? null
          : new Date("2026-05-04T19:00:00Z"),
      );
    }
    const before = await liveMoney();
    // The booked leg is a separate retained transaction, with no provider proof
    // tying it to the later copy or establishing that the two are distinct.
    const applied = manual ? null : await applyKernelCharge(setup);
    expect(applied?.status ?? "manual").toBe(
      manual ? "manual" : newOrder ? "applied" : "waiting",
    );
    const charge = manual
      ? await seedBankTransaction(ctx.db, {
          accountId: setup.account.entityId,
          amount: 5000n,
          postedDate: "2026-05-04",
          status: "posted",
          kind: "purchase",
          merchant: "Synthetic Orchard",
        })
      : await resolveForRead(ctx.db, applied!.transactionId!);
    const [outcome] = await reconcileNow(
      ctx.db,
      [{ kind: "purchaseEvent", key: charge!.id }],
      { sweep: true },
    );
    const agentGap = expect.objectContaining({
      actor: "agent",
      input: expect.stringContaining(
        manual || csv
          ? `matches Purchase ${target}; verify a matching posted statement head`
          : undatedVendor
            ? `matches Purchase ${target}; verify the payment date`
            : code,
      ),
      actions: expect.arrayContaining([
        expect.objectContaining({ channel: "identity", kind: "distinct" }),
      ]),
    });
    const evidenceGap = expect.objectContaining({
      kind: "evidence",
      input: missingStatement
        ? `a posted bank statement confirming the charge for Purchase ${target}`
        : `dated payment evidence confirming the charge for Purchase ${target}`,
    });
    const expectedGap =
      missingStatement || missingPayment ? evidenceGap : agentGap;
    expect(outcome?.gaps).toEqual(newOrder ? [] : [expectedGap]);
    const targetIdentity = await resolveForRead(ctx.db, target);
    const allocations = (await ledgerRows()).allocations
      .filter((row) => row.transactionId === charge!.id)
      .map(({ purchaseId, amountMinor }) => [purchaseId, amountMinor]);
    expect(allocations).toEqual(newOrder ? [[targetIdentity!.id, 5000n]] : []);
    expect(await liveMoney()).toEqual({
      ...before,
      transactions: before.transactions + 1,
      allocated: before.allocated + (newOrder ? 5000n : 0n),
    });
  });

  it("asks once for a recurring charge's two nearby Purchases that can take it", async () => {
    const setup = await fixture("recurring-purchase");
    await addSpending(setup, "2026-04-04", 70, [50]);
    await addSpending(setup, "2026-05-03", 40, [10]);
    const first = await addSpending(setup, "2026-05-03", 52.5, [10]);
    const second = await addSpending(setup, "2026-05-05", 42.5);
    const far = await addSpending(setup, "2026-05-14", 110);
    const splitTarget = await addSpending(setup, "2026-05-04", 80);
    const middle = await addSpending(setup, "2026-05-10", 90);
    const ranked = [splitTarget, middle, far];
    const [roomyPurchase] = await getDb(ctx.db)
      .select({ id: purchaseTable.id })
      .from(purchaseTable)
      .where(eq(purchaseTable.shortcode, splitTarget));
    await getDb(ctx.db)
      .insert(purchasePaymentEvidence)
      .values({
        purchaseId: roomyPurchase!.id,
        amountMinor: 4250n,
        chargedAt: new Date("2026-05-04T19:00:00Z"),
        tender: "card",
        evidenceIndex: 0,
      });
    expect((await applyKernelCharge(setup)).status).toBe("waiting");
    const [charge] = await getDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.amount, 4250n));
    const scope = { kind: "purchaseEvent", key: charge!.id };
    const sameActions = async () => {
      const page = await needsYou(ctx.db, {
        limit: 50,
        entities: ["financialTransaction"],
      });
      return page.items.filter(
        (item) =>
          item.shortcode === charge!.shortcode &&
          item.actions.some((action) => action.kind === "same"),
      );
    };
    const [hold] = await sameActions();
    expect(hold?.firstGap).toContain("2 candidate Purchases");
    expect(
      hold!.actions
        .filter((action) => action.kind === "same")
        .map((action) => action.label)
        .sort(),
    ).toEqual([first, second].map((code) => `Same Purchase: ${code}`).sort());
    const since = "2026-01-01T00:00:00.000Z";
    await getDb(ctx.db)
      .update(scopeState)
      .set({
        inputsChangedAt: new Date(since),
        gaps: (
          await getDb(ctx.db)
            .select()
            .from(scopeState)
            .where(eq(scopeState.scopeKey, charge!.id))
        )
          .find((state) => state.scopeKind === scope.kind)!
          .gaps.map((gap) => ({
            ...gap,
            since: null,
            input:
              "whether this charge and the candidate Purchase are the same or distinct",
          })),
      })
      .where(eq(scopeState.scopeKey, charge!.id));
    const before = await ledgerRows();
    await reconcileNow(ctx.db, [scope], { sweep: true });
    expect(await sameActions()).toEqual([expect.objectContaining({ since })]);
    expect(await ledgerRows()).toEqual(before);

    await deletePurchases(ctx.db, [second], ctx.actor);
    const [outcome] = await reconcileNow(ctx.db, [scope], { sweep: true });
    expect(await sameActions()).toEqual([]);
    expect(outcome?.gaps).toContainEqual(
      expect.objectContaining({
        actor: "agent",
        input: expect.stringContaining(
          `matches Purchase ${first}; verify the matching purchaser and account`,
        ),
      }),
    );
    await deletePurchases(ctx.db, [first], ctx.actor);
    const unbooked = await liveMoney();
    const [split] = await reconcileNow(ctx.db, [scope], { sweep: true });
    expect(split?.gaps).toEqual([
      expect.objectContaining({
        actor: "agent",
        input: `whether this charge is a split payment toward one of 3 Purchases with room. Candidates by order date: ${ranked.join(", ")} (nearest order date: ${splitTarget})`,
        actions: ranked.flatMap((id) => [
          expect.objectContaining({
            channel: "identity",
            kind: "same",
            label: `Same Purchase: ${id}`,
          }),
          expect.objectContaining({
            channel: "identity",
            kind: "distinct",
            label: `Distinct Purchase: ${id}`,
          }),
        ]),
      }),
    ]);
    expect(await sameActions()).toEqual([]);
    expect(await liveMoney()).toEqual(unbooked);

    // The cohort's member-scoped reader must offer the split charge under its
    // own cause even while other sources have incomplete coverage.
    const { readRecordGaps } =
      await import("~/server/domains/work/service/record-gaps");
    const [bankAccount] = await getDb(ctx.db)
      .select({ party: financialAccount.ledgerPartyId })
      .from(financialAccount)
      .where(eq(financialAccount.id, setup.account.entityId));
    const read = (cause?: string, cursor?: string) =>
      readRecordGaps(ctx.db, bankAccount!.party, {
        entity: ["financialTransaction"],
        order: "valuable",
        limit: 1,
        cause,
        cursor,
      });
    let page = await read();
    let cause = page.causes.find(
      (item) => item.reconciler === "purchaseEvent" && item.count,
    );
    while (!cause && page.nextCursor) {
      page = await read(undefined, page.nextCursor);
      cause = page.causes.find(
        (item) => item.reconciler === "purchaseEvent" && item.count,
      );
    }
    expect(cause?.count).toBe(1);
    expect((await read(cause!.key)).items).toMatchObject([
      { shortcode: charge!.shortcode, reason: split!.gaps[0]!.input },
    ]);

    const viewer = { ...ctx.actor, agentId: "pi:synthetic" };
    const { machinery } = await import("~/server/kernel/api");
    const current = (
      await machinery(ctx.db, viewer, {
        entity: "financialTransaction",
        id: charge!.id,
      })
    ).gaps.items.find((row) => row.input === split!.gaps[0]!.input)!;
    const { machineryHandlers } =
      await import("~/server/domains/work/operations/machinery.server");
    const { systemPrincipal } = await import("~/server/http/authenticate");
    const choice = current.actions.find((action) => action.kind === "same")!;
    const refused = await machineryHandlers.operations.decide({
      data: {
        entity: "financialTransaction",
        id: charge!.shortcode,
        basis: {
          input: current.input,
          since: current.since,
          actions: current.actions,
        },
        decisions: [
          {
            channel: choice.channel,
            kind: choice.kind,
            subject: choice.subject,
            field: choice.field,
          },
        ],
      },
      request: {
        headers: new Headers(),
        signal: new AbortController().signal,
        principal: systemPrincipal({
          ...buildKernelContext(ctx.db, ctx.actor.userId),
          actorContext: viewer,
        }),
      },
    });
    expect(refused).toMatchObject({
      ok: false,
      error: {
        message: expect.stringContaining("unique retained order match"),
      },
    });
    const conflicting = split!.gaps[0]!.actions.filter(
      (action) => action.kind === "same",
    ).slice(0, 2);
    await decide(
      ctx.db,
      ctx.actor,
      conflicting.map(({ subject, field }) => ({
        channel: "identity",
        kind: "same",
        subject,
        field,
      })),
    );
    const [review] = await reconcileNow(ctx.db, [scope], { sweep: true });
    expect(review?.gaps).toContainEqual(
      expect.objectContaining({
        actor: "you",
        holdKind: "duplicate",
        input: "which Purchase to keep after conflicting charge matches",
      }),
    );
    expect(await liveMoney()).toEqual(unbooked);
  });

  it("honours a recorded split when its kernel charge is rerun", async () => {
    const setup = await fixture("kernel-split");
    const first = await addSpending(setup, "2026-05-04", 25);
    const second = await addSpending(setup, "2026-05-04", 17.5);
    const applied = await applyKernelCharge(setup, "create");
    await updateFinancialTransaction(
      ctx.db,
      applied.transactionId!,
      {
        allocations: [
          { purchaseId: first, amount: 25 },
          { purchaseId: second, amount: 17.5 },
        ],
      },
      ctx.actor,
    );
    const before = await ledgerRows();
    const outcome = await reconcileNow(ctx.db, [
      { kind: "purchaseEvent", key: before.transactions[0]!.id },
    ]);
    expect(outcome[0]?.gaps).toEqual([]);
    expect(await ledgerRows()).toEqual(before);
    expect(before.allocations.map((row) => row.amountMinor).sort()).toEqual([
      1750n,
      2500n,
    ]);
    await expectFixedPoint();
  });
  it("conserves a baseline Purchase across two charges and applies field decisions during disagreement", async () => {
    const setup = await fixture("kernel-split-baseline", "member", 100);
    await applyKernelCharge(setup);
    const before = await ledgerRows();
    const first = before.transactions[0]!;
    const line = before.expenses[0]!;
    const manualId = crypto.randomUUID();
    const [owned] = await getDb(ctx.db)
      .select()
      .from(recordKey)
      .where(eq(recordKey.entityId, line.id));
    await householdWrite(ctx.db, async (tx) =>
      withKernelApply(null, async () => {
        await getDb(tx)
          .update(financialTransaction)
          .set({ amount: 6000n })
          .where(eq(financialTransaction.id, first.id));
        await getDb(tx)
          .update(financialTransactionAllocation)
          .set({ amountMinor: 6000n })
          .where(eq(financialTransactionAllocation.transactionId, first.id));
        const [second] = await insertManyWithShortcode(
          tx,
          "financialTransaction",
          [
            {
              accountId: first.accountId,
              kind: "purchase",
              status: "posted",
              amount: 4000n,
              postedDate: first.postedDate,
              transactionDate: first.transactionDate,
            },
          ],
        );
        await getDb(tx).insert(financialTransactionAllocation).values({
          transactionId: second!.id,
          purchaseId: line.purchaseId!,
          amountMinor: 4000n,
        });
        await getDb(tx).insert(evidenceBinding).values({
          factKind: "manualEntry",
          factId: manualId,
          eventKey: line.id,
          basis: "baseline",
          scopeKind: "purchaseEvent",
          scopeKey: first.id,
        });
      }),
    );
    await append(ctx.db, [
      evidenceRow(manualTransactionEvidence, {
        id: manualId,
        entity: "expense",
        userId: ctx.actor.userId,
        payload: {
          purchaseEvent: first.id,
          table: expenseRecords.name,
          naturalKey: owned!.naturalKey,
          values: {
            cost: "10000",
            purchaseId: line.purchaseId!,
            lineBasis: "allocation",
            economicRole: line.economicRole,
          },
        },
      }),
    ]);
    const scope = { kind: "purchaseEvent", key: first.id };
    await reconcileNow(ctx.db, [scope]);
    for (const proposal of await getDb(ctx.db).select().from(drift))
      expect(proposal.difference).toMatchObject({ disagreements: [] });
    await updateExpense(
      ctx.db,
      parseShortcodeFor("expense", line.shortcode),
      { cost: 110, spendingCategoryId: setup.categoryId },
      ctx.actor,
    );
    const saved = (await ledgerRows()).expenses[0]!;
    expect(saved).toMatchObject({
      cost: 11000n,
      spendingCategoryId: expect.any(String),
    });
    expect(await getDb(ctx.db).select().from(drift)).toEqual([
      expect.objectContaining({
        scopeKind: "purchaseEvent",
        scopeKey: first.id,
        difference: expect.objectContaining({
          disagreements: [expect.any(String)],
        }),
      }),
    ]);
    await reconcileNow(ctx.db, [scope]);
    expect((await ledgerRows()).expenses[0]).toEqual(saved);
    expect(
      (await ledgerRows()).transactions.map((row) => row.amount).sort(),
    ).toEqual([4000n, 6000n]);
    await expectFixedPoint();
  });
  it("keeps a swept charge's retained evidence while its Vendor is unresolved", async () => {
    const setup = await fixture("retained-merchant", "member", 42.5, false);
    await applyKernelCharge(setup, "create");
    const [charge] = (await ledgerRows()).transactions;
    const scope = { kind: "purchaseEvent", key: charge!.id };
    const [fact] = await getDb(ctx.db).select().from(sourceTransactionRecord);
    const [binding] = await getDb(ctx.db)
      .insert(evidenceBinding)
      .values({
        factKind: "statementObservation",
        factId: fact!.id,
        eventKey: charge!.id,
        basis: "baseline",
        scopeKind: scope.kind,
        scopeKey: scope.key,
      })
      .returning();
    const before = await ledgerRows();
    const [outcome] = await reconcileNow(ctx.db, [scope], { sweep: true });
    expect(outcome?.error).toBeUndefined();
    expect(outcome?.gaps).toContainEqual(
      expect.objectContaining({
        input: "a supported Vendor for the retained merchant",
        kind: "evidence",
      }),
    );
    expect(outcome?.gaps.every((gap) => !gap.actions.length)).toBe(true);
    expect(await getDb(ctx.db).select().from(drift)).toEqual([]);
    expect(await getDb(ctx.db).select().from(evidenceBinding)).toContainEqual(
      binding,
    );
    expect(await ledgerRows()).toEqual(before);
  });

  it("writes no ledger rows when a kernel baseline disagrees with a revised statement", async () => {
    const setup = await fixture("kernel-baseline");
    await applyKernelCharge(setup);
    const initial = await ledgerRows();
    const [occurrence] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    await getDb(ctx.db)
      .insert(evidenceBinding)
      .values([
        {
          factKind: "sourceEvent",
          factId: occurrence!.id,
          eventKey: initial.transactions[0]!.id,
          basis: "baseline",
          scopeKind: "bankEvent",
          scopeKey: occurrence!.id,
        },
        {
          factKind: "statementObservation",
          factId: occurrence!.currentObservationId!,
          eventKey: initial.purchases[0]!.id,
          basis: "baseline",
          scopeKind: "purchaseEvent",
          scopeKey: initial.transactions[0]!.id,
        },
      ]);
    await householdWrite(ctx.db, async (tx) => {
      await getDb(tx)
        .update(sourceTransactionRecord)
        .set({
          acceptedTransactionId: initial.transactions[0]!.id,
          accountId: null,
        })
        .where(eq(sourceTransactionRecord.id, occurrence!.id));
      await changed(tx, {
        table: sourceTransactionRecord,
        ids: [occurrence!.id],
        columns: ["acceptedTransactionId", "accountId"],
      });
    });
    const bankScope = { kind: "bankEvent", key: occurrence!.id };
    const subject = `bank:${occurrence!.id}`;
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "none",
        subject,
        field: "transactionDate",
      },
    ]);
    await reconcileNow(ctx.db, [bankScope]);
    let before = await ledgerRows();
    expect(before.transactions[0]?.transactionDate).toBeNull();
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "release",
        subject,
        field: "kind",
      },
      {
        channel: "assignment",
        kind: "release",
        subject,
        field: "accountId",
      },
      {
        channel: "assignment",
        kind: "release",
        subject,
        field: "transactionDate",
      },
    ]);
    const asksBeforeReplay = await getDb(ctx.db).select().from(ask);
    const [unchanged] = await reconcileNow(ctx.db, [bankScope]);
    expect(unchanged?.gaps).toEqual([]);
    expect(await ledgerRows()).toEqual(before);
    expect(await getDb(ctx.db).select().from(ask)).toEqual(asksBeforeReplay);
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        ...setup.input,
        import: {
          ...setup.input.import,
          fingerprint: "synthetic-status-omitted",
          observedAt: "2026-05-15T00:00:00Z",
        },
        rows: setup.input.rows.map((row) => ({ ...row, providerStatus: null })),
      }),
      ctx.actor,
    );
    const [statusRevision] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(sql`${sourceTransactionRecord.providerStatus} IS NULL`);
    await getDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({ currentObservationId: statusRevision!.id, reviewState: "ready" })
      .where(eq(sourceTransactionRecord.id, occurrence!.id));
    const [statusMissing] = await reconcileNow(ctx.db, [bankScope], {
      sweep: true,
    });
    expect(statusMissing?.gaps).toEqual([]);
    expect(await ledgerRows()).toEqual(before);
    expect(await getDb(ctx.db).select().from(drift)).toEqual([]);
    await updateFinancialTransaction(
      ctx.db,
      parseShortcodeFor(
        "financialTransaction",
        before.transactions[0]!.shortcode,
      ),
      { merchant: "Synthetic accepted merchant" },
      ctx.actor,
    );
    before = await ledgerRows();
    const [merchantReplay] = await reconcileNow(ctx.db, [bankScope], {
      sweep: true,
    });
    expect(merchantReplay?.gaps).toEqual([]);
    expect(await ledgerRows()).toEqual(before);
    expect(await getDb(ctx.db).select().from(drift)).toEqual([]);
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${occurrence!.id}`,
        field: "kind",
        value: "purchase",
      },
    ]);
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        ...setup.input,
        import: {
          ...setup.input.import,
          fingerprint: "synthetic-kernel-baseline-revision",
          observedAt: "2026-06-01T00:00:00Z",
        },
        rows: setup.input.rows.map((row) => ({ ...row, providerAmount: -50 })),
      }),
      ctx.actor,
    );
    const revisions = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    const revision = revisions.find((row) => row.providerAmount === -5000n)!;
    await getDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({ currentObservationId: revision.id, reviewState: "ready" })
      .where(eq(sourceTransactionRecord.id, occurrence!.id));
    await changed(ctx.db, {
      table: sourceTransactionRecord,
      ids: [occurrence!.id],
      columns: ["currentObservationId", "reviewState"],
    });
    const [withoutMapping] = await reconcileNow(ctx.db, [bankScope]);
    expect(withoutMapping?.gaps).not.toContainEqual(
      expect.objectContaining({ input: "the financial account" }),
    );
    expect(await ledgerRows()).toEqual(before);
    expect(await getDb(ctx.db).select().from(ask)).toEqual(asksBeforeReplay);
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject,
        field: "accountId",
        value: setup.account.output.id,
      },
    ]);
    const result = await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: occurrence!.id },
      { kind: "purchaseEvent", key: initial.transactions[0]!.id },
    ]);
    expect(result.some((outcome) => outcome.error)).toBe(false);
    expect(await ledgerRows()).toEqual(before);
    const proposals = await getDb(ctx.db).select().from(drift);
    expect(
      proposals.some(
        (row) =>
          row.scopeKind === "bankEvent" && row.scopeKey === occurrence!.id,
      ),
    ).toBe(true);
    await expectFixedPoint();
  });
  const decideObservation = (
    setup: Awaited<ReturnType<typeof fixture>>,
    observationId: string,
    action: "create" | "book",
    kindOverride: "purchase" | "account_transfer" = "purchase",
  ) =>
    decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId,
        accountId: setup.account.output.id,
        application: { action, kindOverride },
      }),
    );
  const liveMoney = async () => {
    const rows = await ledgerRows();
    return {
      transactions: rows.transactions.filter((row) => !row.deletedAt).length,
      purchases: rows.purchases.filter((row) => !row.deletedAt).length,
      cost: rows.expenses
        .filter((row) => !row.deletedAt)
        .reduce((sum, row) => sum + (row.cost ?? 0n), 0n),
      allocated: rows.allocations
        .filter((row) => !row.deletedAt)
        .reduce((sum, row) => sum + row.amountMinor, 0n),
    };
  };
  /** A rerun over unchanged inputs is a fixed point: it writes and proposes nothing. */
  const expectFixedPoint = async () => {
    const scopes = [
      ...(
        await getDb(ctx.db)
          .select()
          .from(sourceTransactionRecord)
          .where(isNotNull(sourceTransactionRecord.identityKind))
      ).map((row) => ({
        kind: "bankEvent",
        key: row.id,
      })),
      ...(await getDb(ctx.db).select().from(financialTransaction)).map(
        (row) => ({ kind: "purchaseEvent", key: row.id }),
      ),
      ...(
        await getDb(ctx.db)
          .select()
          .from(scopeDirty)
          .where(inArray(scopeDirty.scopeKind, ["bankEvent", "purchaseEvent"]))
      ).map((row) => ({ kind: row.scopeKind, key: row.scopeKey })),
    ];
    const state = async () => ({
      ledger: await ledgerRows(),
      vendors: await getDb(ctx.db).select().from(vendorTable),
      bindings: await getDb(ctx.db).select().from(evidenceBinding),
      keys: await getDb(ctx.db).select().from(recordKey),
      drift: (
        await getDb(ctx.db)
          .select()
          .from(drift)
          .orderBy(drift.scopeKind, drift.scopeKey)
      ).map((row) => ({
        scope: `${row.scopeKind}:${row.scopeKey}`,
        proposalHash: row.proposalHash,
      })),
    });
    const settled = await reconcileNow(ctx.db, scopes);
    const before = await state();
    const rerun = await reconcileNow(ctx.db, scopes);
    expect(await state()).toEqual(before);
    const gaps = (outcomes: typeof rerun) =>
      Object.fromEntries(
        outcomes.map((outcome) => [
          `${outcome.scope.kind}:${outcome.scope.key}`,
          outcome.gaps.map((gap) => gap.input),
        ]),
      );
    expect(gaps(rerun)).toEqual(gaps(settled));
    // A scope that is waiting with no gap could not be claimed, and a scope
    // left dirty after its own run dirtied itself.
    expect(
      [...settled, ...rerun].filter(
        (outcome) => outcome.status === "waiting" && !outcome.gaps.length,
      ),
    ).toEqual([]);
    const ran = new Set(scopes.map((scope) => `${scope.kind}:${scope.key}`));
    expect(
      (await getDb(ctx.db).select().from(scopeDirty)).filter((row) =>
        ran.has(`${row.scopeKind}:${row.scopeKey}`),
      ),
    ).toEqual([]);
  };
  const recordRow = async (
    providerTransactionId: string,
    statementDate: string,
    amount: number,
  ) => {
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: `${providerTransactionId}.csv`,
          fingerprint: `synthetic-${providerTransactionId}`,
          dateKind: "posted",
          rowCountDeclared: null,
          notes: null,
        },
        rows: [
          {
            accountDescriptor: "Synthetic card 4242",
            statementDate,
            providerAmount: -amount,
            merchant: "Synthetic Orchard",
            rawDescription: "SYNTHETIC ORCHARD",
            sourceCategory: "Groceries",
            providerTransactionId,
            providerAccountId: "synthetic-statement-account",
            providerData: {
              id: providerTransactionId,
              account_id: "synthetic-statement-account",
            },
            providerStatus: "posted",
            providerNotes: null,
            rowPosition: 1,
          },
        ],
      }),
      ctx.actor,
    );
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        eq(
          sourceTransactionRecord.providerTransactionId,
          providerTransactionId,
        ),
      );
    return observation!;
  };
  it("settles an installed recurring-order cohort to a fixed point and preserves its ambiguous residue", async () => {
    const buyer = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic recurring buyer",
      userId: ctx.actor.userId,
    });
    const seller = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Orchard",
      itemizationExpectation: "required",
    });
    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic recurring card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: buyer.id,
    });
    const order = async (
      orderId: string,
      date: string,
      cost = 4_500n,
      proven = true,
    ) => {
      const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: seller.entityId,
        purchaserOverrideId: proven ? buyer.id : null,
        orderId,
        date,
      });
      await createPurchaseEventRecord(ctx.db, "expense", {
        purchaseId: purchase.id,
        name: "Synthetic subscription",
        date,
        cost,
        lineKind: "principal",
        lineBasis: "item_line",
        costType: "materials",
        economicRole: "vendor",
        trade: "other",
      });
      return purchase;
    };
    const april = await order("SYN-APR-1", "2026-04-04");
    const mid = await order("SYN-APR-2", "2026-04-05");
    const next = await order("SYN-APR-3", "2026-04-06");
    await order("SYN-MAY-1", "2026-05-05");
    await order("SYN-MAY-2", "2026-05-06");
    const refused = await order("SYN-AUG-1", "2026-08-04");
    await order("SYN-AUG-2", "2026-08-05");
    await order("SYN-AUG-3", "2026-08-06");
    await order("SYN-JUN-CENT", "2026-06-05", 4_499n);
    await order("SYN-JUL-OWNER", "2026-07-05", 4_500n, false);
    const laterPayment = await order("SYN-SEP-A", "2026-09-01");
    const earlierPayment = await order("SYN-SEP-B", "2026-09-02");
    const splitOrder = await order("SYN-OCT-SPLIT", "2026-10-01", 9_000n);
    await order("SYN-OCT-A", "2026-10-01");
    await order("SYN-OCT-B", "2026-10-02");
    const singleSplit = await order("SYN-NOV-SPLIT", "2026-11-01", 9_000n);
    await order("SYN-NOV-A", "2026-11-02");
    await getDb(ctx.db)
      .insert(purchasePaymentEvidence)
      .values(
        (
          [
            [laterPayment.id, "2026-09-06", 0],
            [earlierPayment.id, "2026-09-03", 0],
            [splitOrder.id, "2026-10-01", 0],
            [splitOrder.id, "2026-10-02", 1],
            [singleSplit.id, "2026-11-02", 0],
          ] as const
        ).map<typeof purchasePaymentEvidence.$inferInsert>(
          ([purchaseId, day, evidenceIndex]) => ({
            purchaseId,
            chargedAt: new Date(`${day}T19:00:00Z`),
            evidenceIndex,
            amountMinor: 4_500n,
            tender: "card",
          }),
        ),
      );
    const dates = [
      "2026-04-04",
      "2026-04-05",
      "2026-04-07",
      "2026-05-04",
      "2026-05-05",
      "2026-05-06",
      "2026-06-05",
      "2026-07-05",
      "2026-08-04",
      "2026-08-05",
      "2026-08-06",
      "2026-09-03",
      "2026-09-06",
      "2026-10-01",
      "2026-10-02",
      "2026-11-02",
    ];
    const sourceIds = dates.map((_, index) => `synthetic-series-${index}`);
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "Synthetic recurring payments",
          fingerprint: "synthetic-recurring-2026",
          dateKind: "posted",
          rowCountDeclared: null,
          notes: null,
        },
        rows: dates.map((date, index) => ({
          accountDescriptor: "Synthetic recurring card",
          providerTransactionId: sourceIds[index],
          providerAmount: -45,
          statementDate: date,
          merchant: "Synthetic Orchard",
          rawDescription: "Synthetic Orchard",
          providerStatus: "posted",
          rowPosition: index + 1,
        })),
      }),
      ctx.actor,
    );
    const owners = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        and(
          isNotNull(sourceTransactionRecord.identityKind),
          inArray(sourceTransactionRecord.providerIdentity, sourceIds),
        ),
      );
    // Install the accepted statement heads and predecessor charge scopes.
    const movements: Awaited<ReturnType<typeof seedBankTransaction>>[] = [];
    for (const [index, date] of dates.entries()) {
      const charge = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        amount: 4_500n,
        postedDate: date,
        status: "posted",
        kind: "purchase",
        rawDescription: "Synthetic Orchard",
        merchant: "Synthetic Orchard",
      });
      const owner = owners.find(
        (row) => row.providerIdentity === sourceIds[index],
      )!;
      await householdWrite(ctx.db, (tx) =>
        withKernelApply(null, async () => {
          await repositoryQueries(tx).execute(sql`
            UPDATE "SourceTransactionRecord" SET "acceptedTransactionId" = ${charge.id}::uuid,
              "accountId" = ${card.id}::uuid WHERE id = ${owner.id}::uuid
          `);
          await repositoryQueries(tx)
            .insert(evidenceBinding)
            .values({
              scopeKind: "purchaseEvent",
              scopeKey: charge.id,
              eventKey: `baseline:empty:purchaseEvent:${charge.id}`,
              basis: "baseline",
              factKind: "manualEntry",
              factId: crypto.randomUUID(),
            });
        }),
      );
      movements.push(charge);
    }
    const refusedMovement = movements.find(
      (row) => row.postedDate === "2026-08-04",
    )!;
    await decide(ctx.db, ctx.actor, [
      {
        channel: "identity",
        kind: "distinct",
        subject: recordSubject("financialTransaction", refusedMovement.id),
        field: recordSubject("purchase", refused.id),
      },
    ]);
    const before = await liveMoney();
    const scopes = movements.map((row) => ({
      kind: "purchaseEvent",
      key: row.id,
    }));
    await reconcileNow(ctx.db, scopes, { followUp: true });
    await (await productionKernel()).run(ctx.db, { budgetMs: 20_000 });
    expect(await liveMoney()).toMatchObject({
      cost: before.cost,
      purchases: before.purchases,
      allocated: 22_500n,
    });
    const settlements = await getDb(ctx.db)
      .select()
      .from(financialTransactionAllocation)
      .where(sql`${financialTransactionAllocation.deletedAt} IS NULL`);
    expect(
      settlements.map((row) => [row.transactionId, row.purchaseId]).sort(),
    ).toEqual(
      [
        [movements[0]!.id, april.id],
        [movements[1]!.id, mid.id],
        [movements[2]!.id, next.id],
        [movements[11]!.id, earlierPayment.id],
        [movements[12]!.id, laterPayment.id],
      ].sort(),
    );
    const readReceipts = async () =>
      (
        await getDb(ctx.db)
          .select({
            id: auditLog.entityId,
            rule: sql<string>`${auditLog.provenance}->>'rule'`,
          })
          .from(auditLog)
          .where(
            sql`${auditLog.provenance}->>'rule' IN ('unique-charge-settlement','date-ordered-charge-settlement')`,
          )
      ).sort((a, b) => a.id.localeCompare(b.id));
    const receipts = await readReceipts();
    expect(receipts.map(({ id }) => id)).toEqual(
      [0, 1, 2, 11, 12].map((index) => movements[index]!.id).sort(),
    );
    for (const cohort of [movements.slice(0, 3), movements.slice(11, 13)])
      expect(
        receipts.some(
          ({ id, rule }) =>
            rule === "date-ordered-charge-settlement" &&
            cohort.some((movement) => movement.id === id),
        ),
      ).toBe(true);
    const held = await getDb(ctx.db)
      .select()
      .from(scopeState)
      .where(eq(scopeState.scopeKind, "purchaseEvent"));
    const unresolved = movements.filter(
      (row) =>
        row.postedDate?.startsWith("2026-05") ||
        row.postedDate?.startsWith("2026-08") ||
        row.postedDate?.startsWith("2026-10") ||
        row.postedDate?.startsWith("2026-11"),
    );
    expect(held).toEqual(
      expect.arrayContaining(
        unresolved.map((row) =>
          expect.objectContaining({
            scopeKey: row.id,
            gaps: expect.arrayContaining([
              expect.objectContaining({
                holdKind: "duplicate",
                actions: expect.arrayContaining([
                  expect.objectContaining({
                    channel: "identity",
                    kind: "same",
                  }),
                ]),
              }),
            ]),
          }),
        ),
      ),
    );
    await reconcileNow(ctx.db, scopes);
    expect(await readReceipts()).toEqual(receipts);
    await updateFinancialTransaction(
      ctx.db,
      parseShortcodeFor("financialTransaction", movements[0]!.shortcode),
      { allocations: [] },
      ctx.actor,
    );
    await reconcileNow(ctx.db, [scopes[0]!]);
    expect(await liveMoney()).toMatchObject({
      cost: before.cost,
      allocated: 18_000n,
    });
    expect(await readReceipts()).toEqual(receipts);
  });

  it("links a charge to an existing Purchase only where its lines leave room", async () => {
    const setup = await fixture("capacity-link", "member", 43.5);
    const target = await addSpending(setup, "2026-05-04", 40);
    await createRepoIdentity(ctx, "expense", {
      name: "Synthetic shipping",
      purchaseId: target,
      date: "2026-05-04",
      lineKind: "shipping",
      costType: "materials",
      trade: "other",
    });
    const applied = await applyKernelCharge(setup);
    expect(applied.status).toBe("waiting");
    const [transaction] = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    const scope = { kind: "purchaseEvent", key: transaction!.id };
    const [purchaseRow] = await getDb(ctx.db)
      .select()
      .from(purchaseTable)
      .where(eq(purchaseTable.shortcode, target));
    await decide(ctx.db, ctx.actor, [
      {
        channel: "identity",
        kind: "same",
        subject: `financialTransaction:${transaction!.id}`,
        field: `purchase:${purchaseRow!.id}`,
        scopes: [scope],
      },
    ]);
    // Unknown shipping, then 4200 of lines, leave no proven room for 4350.
    const shipping = (await ledgerRows()).expenses.find(
      (row) => row.lineKind === "shipping",
    )!;
    for (const cost of [null, 2]) {
      if (cost !== null)
        await updateExpense(
          ctx.db,
          parseShortcodeFor("expense", shipping.shortcode),
          { cost },
          ctx.actor,
        );
      const outcome = await reconcileNow(ctx.db, [scope]);
      expect(outcome[0]?.gaps).toEqual([
        expect.objectContaining({ kind: "decision" }),
      ]);
      expect(await liveMoney()).toMatchObject({ allocated: 0n });
    }
    await updateExpense(
      ctx.db,
      parseShortcodeFor("expense", shipping.shortcode),
      { cost: 3.5 },
      ctx.actor,
    );
    expect((await reconcileNow(ctx.db, [scope]))[0]?.gaps).toEqual([]);
    expect(await liveMoney()).toMatchObject({
      purchases: 1,
      cost: 4350n,
      allocated: 4350n,
    });
    await expectFixedPoint();
  });
  it("keeps the lump it booked on an empty Purchase a member names", async () => {
    const setup = await fixture("lump-fixed-point", "member", 12.34);
    const [seller] = await getDb(ctx.db)
      .select()
      .from(vendorTable)
      .where(eq(vendorTable.name, "Synthetic Orchard"));
    const target = await createRepoIdentity(ctx, "purchase", {
      vendorId: seller!.shortcode,
      date: "2026-05-04",
    });
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    const applied = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: { purchaseId: target.output.id },
        },
      }),
    );
    expect(applied).toMatchObject({ status: "applied", gaps: [] });
    const money = {
      transactions: 1,
      purchases: 1,
      cost: 1234n,
      allocated: 1234n,
    };
    expect(await liveMoney()).toEqual(money);
    await expectFixedPoint();
    expect(await liveMoney()).toEqual(money);
    expect(await getDb(ctx.db).select().from(drift)).toEqual([]);
    // The chosen Purchase is deleted: the choice is re-asked, nothing new is
    // minted for it, and a member's edit to the kept lump still applies.
    await deletePurchases(ctx.db, [target.output.id], ctx.actor);
    const [transaction] = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    const scope = { kind: "purchaseEvent", key: transaction!.id };
    expect((await reconcileNow(ctx.db, [scope]))[0]?.gaps).toEqual([
      expect.objectContaining({
        input: expect.stringContaining("was removed"),
      }),
    ]);
    expect(await liveMoney()).toEqual({
      transactions: 1,
      purchases: 0,
      cost: 1234n,
      allocated: 0n,
    });
    const [lump] = (await ledgerRows()).expenses;
    await updateExpense(
      ctx.db,
      parseShortcodeFor("expense", lump!.shortcode),
      { spendingCategoryId: setup.categoryId },
      ctx.actor,
    );
    await reconcileNow(ctx.db, [scope]);
    expect((await ledgerRows()).expenses).toEqual([
      expect.objectContaining({
        id: lump!.id,
        deletedAt: null,
        spendingCategoryId: expect.any(String),
      }),
    ]);
    expect(await liveMoney()).toMatchObject({ purchases: 0 });
  });
  it("applies a member's create, book and category on backlog rows held at cutover", async () => {
    const setup = await fixture("cutover-backlog", "member", 42.5, false);
    await withKernelApply(null, () =>
      insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Orchard",
        itemizationExpectation: "required",
      }),
    );
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    const emptyBaseline = (kind: string, key: string) =>
      getDb(ctx.db)
        .insert(evidenceBinding)
        .values({
          factKind: "manualEntry",
          factId: crypto.randomUUID(),
          basis: "baseline",
          eventKey: `baseline:empty:${kind}:${key}`,
          scopeKind: kind,
          scopeKey: key,
        });
    await updateFinancialAccount(
      ctx.db,
      setup.account.output.id,
      { sourceAliases: [] },
      ctx.actor,
    );
    await emptyBaseline("bankEvent", observation!.eventId);
    const bankScope = { kind: "bankEvent", key: observation!.eventId };
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${bankScope.key}`,
        field: "kind",
        value: "purchase",
        scopes: [bankScope],
      },
    ]);
    const [unresolved] = await reconcileNow(ctx.db, [bankScope]);
    const { isStandingFactAnswer, recordStandingFact } =
      await import("~/server/domains/work/repo/standing-facts");
    const offer = unresolved?.gaps
      .flatMap((gap) => gap.actions)
      .find(isStandingFactAnswer);
    expect(offer?.subject).toBe(`bank:${bankScope.key}`);
    await recordStandingFact(ctx.db, ctx.actor, {
      subject: offer!.subject,
      value: offer!.value,
    });
    expect(
      await getDb(ctx.db)
        .select()
        .from(scopeDirty)
        .where(eq(scopeDirty.scopeKey, bankScope.key)),
    ).toHaveLength(1);
    const [resolved] = await reconcileNow(ctx.db, [bankScope]);
    expect(
      resolved?.gaps.some(({ input }) => input === "the financial account"),
    ).toBe(false);
    expect(await liveMoney()).toMatchObject({ transactions: 0 });
    const kernel = await productionKernel();
    const [bankProposal] = await getDb(ctx.db)
      .select()
      .from(drift)
      .where(eq(drift.scopeKey, bankScope.key));
    expect(bankProposal).toBeDefined();
    const [bankPreview] = await kernel.previewDrift(
      ctx.db,
      bankScope,
      bankProposal!.proposalHash,
      null,
      false,
    );
    expect(bankPreview?.difference).toMatchObject({
      inserts: [
        expect.objectContaining({
          table: "FinancialTransaction",
          values: expect.objectContaining({ kind: "purchase" }),
        }),
      ],
    });
    expect(
      await kernel.approveReviewedDrift(
        ctx.db,
        ctx.actor,
        [bankPreview!.review],
        false,
      ),
    ).toMatchObject({ counts: { applied: 1 } });
    expect(await liveMoney()).toEqual({
      transactions: 1,
      purchases: 0,
      cost: 0n,
      allocated: 0n,
    });
    const [transaction] = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    expect(transaction?.amount).toBe(4250n);
    await emptyBaseline("purchaseEvent", transaction!.id);
    await decideObservation(setup, observation!.shortcode, "book");
    await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation!.shortcode,
        accountId: setup.account.output.id,
        application: {
          action: "book",
          kindOverride: "purchase",
          booking: { spendingCategoryId: setup.categoryId },
        },
      }),
    );
    expect(await liveMoney()).toEqual({
      transactions: 1,
      purchases: 1,
      cost: 4250n,
      allocated: 4250n,
    });
    expect((await ledgerRows()).expenses).toEqual([
      expect.objectContaining({ spendingCategoryId: expect.any(String) }),
    ]);
    expect(await getDb(ctx.db).select().from(drift)).toEqual([]);
    await expectFixedPoint();
  });
  it.each(["empty baseline", "Sweep"] as const)(
    "books a deferred charge from %s only after exact Drift approval",
    async (origin) => {
      const setup = await fixture("deferred-drift-charge");
      const [evidence] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord);
      const charge = await seedBankTransaction(ctx.db, {
        accountId: setup.account.entityId,
        amount: 4250n,
        postedDate: "2026-05-04",
        status: "posted",
        kind: "purchase",
        merchant: "Synthetic Orchard",
        rawDescription: "Synthetic Orchard",
      });
      const scope = { kind: "purchaseEvent", key: charge.id };
      await householdWrite(ctx.db, (tx) =>
        withKernelApply(null, async () => {
          await repositoryQueries(tx).execute(sql`
          UPDATE "SourceTransactionRecord" SET "acceptedTransactionId" = ${charge.id}::uuid,
            "accountId" = ${setup.account.entityId}::uuid WHERE id = ${evidence!.eventId}::uuid`);
          await repositoryQueries(tx)
            .insert(recordKey)
            .values({
              scopeKind: "bankEvent",
              scopeKey: evidence!.eventId,
              entity: "financialTransaction",
              entityId: charge.id,
              naturalKey: `accepted:${charge.id}`,
            });
          if (origin === "empty baseline")
            await repositoryQueries(tx)
              .insert(evidenceBinding)
              .values({
                scopeKind: scope.kind,
                scopeKey: scope.key,
                eventKey: `baseline:empty:${scope.kind}:${scope.key}`,
                basis: "baseline",
                factKind: "manualEntry",
                factId: crypto.randomUUID(),
              });
        }),
      );
      const kernel = await productionKernel();
      await kernel.reconcileNow(ctx.db, [scope], { sweep: origin === "Sweep" });
      expect(await liveMoney()).toMatchObject({ purchases: 0, allocated: 0n });
      const [proposal] = await getDb(ctx.db)
        .select()
        .from(drift)
        .where(eq(drift.scopeKey, scope.key));
      expect(proposal).toBeDefined();
      const [preview] = await kernel.previewDrift(
        ctx.db,
        scope,
        proposal!.proposalHash,
        null,
        false,
      );
      expect(preview?.difference).toMatchObject({
        bindings: {
          add: expect.arrayContaining([
            expect.objectContaining({
              basis: "proven",
              fact: expect.objectContaining({ kind: "statementObservation" }),
            }),
          ]),
        },
      });
      expect(
        await kernel.approveReviewedDrift(
          ctx.db,
          ctx.actor,
          [preview!.review],
          false,
        ),
      ).toMatchObject({ counts: { applied: 1 } });
      expect(
        await getDb(ctx.db)
          .select()
          .from(evidenceBinding)
          .where(eq(evidenceBinding.scopeKey, scope.key)),
      ).toContainEqual(
        expect.objectContaining({
          basis: "decision",
          factKind: "statementObservation",
        }),
      );
      expect(await liveMoney()).toMatchObject({
        purchases: 1,
        cost: 4250n,
        allocated: 4250n,
      });
    },
  );
  it("rejects a statement row by deleting only a transaction no other row holds", async () => {
    const setup = await fixture("reject-solo", "member", 42.5, false);
    await withKernelApply(null, () =>
      insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Orchard",
        itemizationExpectation: "required",
      }),
    );
    const reject = (observationId: string) =>
      decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId,
          application: { action: "reject" },
        }),
      );
    const [solo] = await getDb(ctx.db).select().from(sourceTransactionRecord);
    const created = await decideObservation(setup, solo!.shortcode, "create");
    expect(await reject(solo!.shortcode)).toMatchObject({ gaps: [] });
    expect(await resolveForRead(ctx.db, created.transactionId!)).toBeNull();
    const first = await recordRow("reject-shared", "2026-05-06", 30);
    const shared = await decideObservation(setup, first.shortcode, "create");
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "mint",
          label: "synthetic-mint.csv",
          fingerprint: "synthetic-reject-shared-mint",
          dateKind: "posted",
          rowCountDeclared: null,
          notes: null,
        },
        rows: [
          {
            accountDescriptor: "Synthetic card 4242",
            statementDate: "2026-05-05",
            providerAmount: -30,
            merchant: "Synthetic Orchard",
            rawDescription: "SYNTHETIC ORCHARD",
            sourceCategory: "Groceries",
            providerStatus: "posted",
            providerNotes: null,
            rowPosition: 1,
          },
        ],
      }),
      ctx.actor,
    );
    const [second] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.source, "mint"));
    await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: second!.shortcode,
        accountId: setup.account.output.id,
        application: {
          action: "attach",
          kindOverride: "purchase",
          transactionId: shared.transactionId!,
        },
      }),
    );
    await reject(first.shortcode);
    expect(await resolveForRead(ctx.db, shared.transactionId!)).toMatchObject({
      shortcode: shared.transactionId,
    });
    await expectFixedPoint();
  });
  it("asks about an observed same-source overlap and books independent posted charges", async () => {
    const setup = await fixture("synthetic-posted-one");
    const [first] = await getDb(ctx.db).select().from(sourceTransactionRecord);
    expect(
      (await decideObservation(setup, first!.shortcode, "book")).status,
    ).toBe("applied");

    const observed = setup.input.rows[0]!;
    await recordSourceTransactionRecords(
      ctx.db,
      {
        ...setup.input,
        import: { ...setup.input.import, fingerprint: "synthetic-observed" },
        rows: [
          {
            ...observed,
            rawDescription: "Synthetic Orchard export charge",
            providerTransactionId: null,
            providerAccountId: null,
            providerData: undefined,
            providerStatus: null,
          },
        ],
      },
      ctx.actor,
    );
    const [overlap] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(sql`${sourceTransactionRecord.providerTransactionId} is null`);
    const scope = { kind: "bankEvent", key: overlap!.eventId };
    await getDb(ctx.db)
      .insert(evidenceBinding)
      .values({
        factKind: "manualEntry",
        factId: crypto.randomUUID(),
        basis: "baseline",
        scopeKind: scope.kind,
        scopeKey: scope.key,
        eventKey: `baseline:empty:bankEvent:${scope.key}`,
      });
    const result = await decideObservation(setup, overlap!.shortcode, "book");
    expect(result.gaps).toContainEqual(
      expect.stringContaining("same or distinct"),
    );
    await expectDuplicateHold(scope.key);

    const [booked] = (await ledgerRows()).transactions;
    await decide(ctx.db, ctx.actor, [
      {
        channel: "identity",
        kind: "same",
        subject: `bank:${scope.key}`,
        field: `financialTransaction:${booked!.id}`,
        scopes: [scope],
      },
    ]);
    const [attached] = await reconcileNow(ctx.db, [scope]);
    expect(attached?.gaps).toEqual([]);
    expect(await getDb(ctx.db).select().from(drift)).toEqual([]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(recordKey)
        .where(eq(recordKey.scopeKey, scope.key)),
    ).toContainEqual(
      expect.objectContaining({ entityId: booked!.id, minted: false }),
    );
    expect((await ledgerRows()).transactions).toEqual([booked]);

    const second = await recordRow("synthetic-posted-two", "2026-05-04", 42.5);
    expect(
      (await decideObservation(setup, second.shortcode, "book")).status,
    ).toBe("applied");
    expect((await ledgerRows()).transactions).toHaveLength(2);
  });
  it("books a weekly same-vendor charge past last week's provably settled Purchase", async () => {
    const setup = await fixture("weekly-one");
    const [first] = await getDb(ctx.db).select().from(sourceTransactionRecord);
    expect(
      (await decideObservation(setup, first!.shortcode, "book")).status,
    ).toBe("applied");
    const second = await recordRow("weekly-two", "2026-05-11", 42.5);
    const booked = await decideObservation(setup, second.shortcode, "book");
    expect(booked.gaps).toEqual([]);
    expect(booked.status).toBe("applied");
    const transactions = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    const outcomes = await reconcileNow(
      ctx.db,
      transactions.map((row) => ({ kind: "purchaseEvent", key: row.id })),
    );
    expect(outcomes.flatMap((outcome) => outcome.gaps)).toEqual([]);
    expect(await liveMoney()).toEqual({
      transactions: 2,
      purchases: 2,
      cost: 8500n,
      allocated: 8500n,
    });
    await expectFixedPoint();
  });
  it("moves a booked charge to the Purchase a member names and retires its own lump, also under a held baseline", async () => {
    const setup = await fixture("kernel-move");
    await applyKernelCharge(setup);
    const [transaction] = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    const [booked] = (await ledgerRows()).purchases;
    const [occurrence] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    await getDb(ctx.db).insert(evidenceBinding).values({
      factKind: "statementObservation",
      factId: occurrence!.currentObservationId!,
      eventKey: booked!.id,
      basis: "baseline",
      scopeKind: "purchaseEvent",
      scopeKey: transaction!.id,
    });
    const target = await addSpending(setup, "2026-05-04", 42.5);
    const [purchaseRow] = await getDb(ctx.db)
      .select()
      .from(purchaseTable)
      .where(eq(purchaseTable.shortcode, target));
    const scope = { kind: "purchaseEvent", key: transaction!.id };
    await decide(ctx.db, ctx.actor, [
      {
        channel: "identity",
        kind: "same",
        subject: `financialTransaction:${transaction!.id}`,
        field: `purchase:${purchaseRow!.id}`,
        scopes: [scope],
      },
    ]);
    const outcome = await reconcileNow(ctx.db, [scope]);
    expect(outcome[0]?.error).toBeUndefined();
    expect(await liveMoney()).toEqual({
      transactions: 1,
      purchases: 1,
      cost: 4250n,
      allocated: 4250n,
    });
    expect(outcome[0]?.gaps).toEqual([]);
    const [allocation] = (await ledgerRows()).allocations.filter(
      (row) => !row.deletedAt,
    );
    expect(allocation?.purchaseId).toBe(purchaseRow!.id);
    // The decision applied without releasing the accepted baseline.
    expect(
      await getDb(ctx.db)
        .select({ basis: evidenceBinding.basis })
        .from(evidenceBinding)
        .where(eq(evidenceBinding.scopeKey, transaction!.id)),
    ).toContainEqual({ basis: "baseline" });
    await expectFixedPoint();
  });
  it("removes a superseded charge and its booking when the source re-posts it", async () => {
    const setup = await fixture("pending-charge", "member", 40);
    const [pending] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    await decideObservation(setup, pending!.shortcode, "book");
    const [stale] = await getDb(ctx.db).select().from(financialTransaction);
    const posted = await recordRow("posted-charge", "2026-05-05", 48);
    await getDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({ supersededByEventId: posted.eventId })
      .where(eq(sourceTransactionRecord.id, pending!.eventId));
    await changed(ctx.db, {
      table: sourceTransactionRecord,
      ids: [pending!.eventId],
      columns: ["supersededByEventId"],
    });
    await decideObservation(setup, posted.shortcode, "book");
    const outcomes = await reconcileNow(ctx.db, [
      { kind: "bankEvent", key: pending!.eventId },
      { kind: "purchaseEvent", key: stale!.id },
    ]);
    expect(outcomes.some((outcome) => outcome.error)).toBe(false);
    expect(await liveMoney()).toEqual({
      transactions: 1,
      purchases: 1,
      cost: 4800n,
      allocated: 4800n,
    });
    await expectFixedPoint();
  });
  it("removes the generated booking when a member reclassifies the charge as a transfer", async () => {
    const setup = await fixture("reclassified");
    const [observation] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord);
    await decideObservation(setup, observation!.shortcode, "book");
    expect(await liveMoney()).toMatchObject({ cost: 4250n });
    const [booked] = (await ledgerRows()).purchases;
    await decideObservation(
      setup,
      observation!.shortcode,
      "create",
      "account_transfer",
    );
    const [transaction] = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    expect(transaction?.kind).toBe("account_transfer");
    expect(await liveMoney()).toEqual({
      transactions: 1,
      purchases: 0,
      cost: 0n,
      allocated: 0n,
    });
    expect(await resolveForRead(ctx.db, booked!.shortcode)).toBeNull();
    await expectFixedPoint();
    // The complete money derivation leaves no work, including payment indexes.
    expect(
      (await getDb(ctx.db).select().from(scopeDirty)).filter(
        (row) => row.scopeKind === "purchaseEvent",
      ),
    ).toEqual([]);
  });
  it("holds a revised amount against a statement Purchase a member added lines to", async () => {
    const setup = await fixture("added-line", "member", 40);
    await applyKernelCharge(setup);
    const before = await ledgerRows();
    await createRepoIdentity(ctx, "expense", {
      name: "Synthetic member line",
      purchaseId: before.purchases[0]!.shortcode,
      date: "2026-05-04",
      cost: 3,
      lineKind: "tip",
      costType: "materials",
      trade: "other",
    });
    const [occurrence] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(isNotNull(sourceTransactionRecord.identityKind));
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        ...setup.input,
        import: {
          ...setup.input.import,
          fingerprint: "synthetic-added-line-revision",
          observedAt: "2026-06-01T00:00:00Z",
        },
        rows: setup.input.rows.map((row) => ({ ...row, providerAmount: -43 })),
      }),
      ctx.actor,
    );
    const revision = (
      await getDb(ctx.db).select().from(sourceTransactionRecord)
    ).find((row) => row.providerAmount === -4300n)!;
    await getDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({ currentObservationId: revision.id, reviewState: "ready" })
      .where(eq(sourceTransactionRecord.id, occurrence!.id));
    await changed(ctx.db, {
      table: sourceTransactionRecord,
      ids: [occurrence!.id],
      columns: ["currentObservationId", "reviewState"],
    });
    await reconcileNow(ctx.db, [{ kind: "bankEvent", key: occurrence!.id }]);
    await reconcileNow(ctx.db, [
      { kind: "purchaseEvent", key: before.transactions[0]!.id },
    ]);
    expect((await ledgerRows()).transactions.map((row) => row.amount)).toEqual([
      4300n,
    ]);
    expect(await getDb(ctx.db).select().from(drift)).toEqual([
      expect.objectContaining({
        scopeKind: "purchaseEvent",
        scopeKey: before.transactions[0]!.id,
        difference: expect.objectContaining({
          disagreements: [expect.any(String)],
        }),
      }),
    ]);
    await expectFixedPoint();
  });
  it("settles 32 new statement charges through the kernel within its statement budget", async () => {
    const count = 32;
    const owner = await createRepoIdentity(ctx, "ledgerParty", {
      name: "Synthetic budget member",
      kind: "member",
    });
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic budget card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: owner.output.id,
    });
    const [budgetAccount] = await getDb(ctx.db)
      .select()
      .from(financialAccount)
      .where(eq(financialAccount.shortcode, account.output.id));
    const rowAccountId = budgetAccount!.id;
    const merchants = Array.from(
      { length: count },
      (_, index) => `Synthetic budget merchant ${index}`,
    );
    // The last merchant is new: its booking creates the Vendor from stored answers.
    const created = merchants.at(-1)!;
    const [seller] = await insertManyWithShortcode(ctx.db, "vendor", [
      { name: merchants[0]! },
    ]);
    // Settled history up to the day before the page, so the new charges'
    // candidate window covers it.
    const historical = await withKernelApply(null, () =>
      insertManyWithShortcode(
        ctx.db,
        "purchase",
        Array.from({ length: 32 }, (_, index) => ({
          vendorId: seller!.id,
          displayLabel: `Synthetic history ${index}`,
          date: shiftPlainDate("2026-05-03", -index),
        })),
      ),
    );
    const transactions = await withKernelApply(null, () =>
      insertManyWithShortcode(
        ctx.db,
        "financialTransaction",
        historical.map((row) => ({
          accountId: rowAccountId,
          kind: "purchase",
          status: "posted",
          amount: 1250n,
          transactionDate: row.date,
          postedDate: row.date,
          merchant: merchants[0]!,
        })),
      ),
    );
    await withKernelApply(null, async () => {
      await insertManyWithShortcode(
        ctx.db,
        "expense",
        historical.map((row) => ({
          purchaseId: row.id,
          name: "Synthetic settled history",
          cost: 1250n,
          date: row.date,
          economicRole: "vendor",
          lineKind: "principal",
          costType: "materials",
          trade: "other",
          future: false,
        })),
      );
      await getDb(ctx.db)
        .insert(financialTransactionAllocation)
        .values(
          historical.map((row, index) => ({
            purchaseId: row.id,
            transactionId: transactions[index]!.id,
            amountMinor: 1250n,
            confirmsMerchant: false,
          })),
        );
    });
    const seededScopes = transactions.map((row) => ({
      kind: "purchaseEvent",
      key: row.id,
    }));
    // Every historical scope records its own dependencies.
    await reconcileNow(ctx.db, seededScopes);
    await insertManyWithShortcode(
      ctx.db,
      "vendor",
      merchants
        .filter((name, index) => name !== created && index !== 0)
        .map((name) => ({ name })),
    );
    const identityInput = { merchant: statementMerchantKey(created) };
    const identity = {
      name: created,
      confidence: "high",
      counterparty: "business",
    };
    const stored = async (
      kind: Parameters<typeof askEnvelope>[0],
      request: Parameters<typeof askEnvelope>[1],
      value: Record<string, string | number>,
    ) => ({
      inputHash: await inputHashOf(askEnvelope(kind, request)),
      feature: kind.feature,
      producer: kind.producer,
      promptVersion: kind.promptVersion,
      output: { value, model: "synthetic" },
    });
    await getDb(ctx.db)
      .insert(answer)
      .values([
        await stored(
          purchaseAsks.merchantIdentityAsk,
          purchaseAsks.merchantIdentityRequest(identityInput),
          identity,
        ),
        await stored(
          purchaseAsks.merchantSupportAsk,
          purchaseAsks.supportRequest(
            statementMerchantSupportInput(identityInput, identity)!,
          ),
          {
            selectedIndex:
              MERCHANT_IDENTITY_SUPPORT_FEATURE.choices.indexOf(
                "supported_business",
              ),
            confidence: "high",
          },
        ),
      ]);
    const kernel = await productionKernel();
    // Capture wakes even when the runner consumes them before this journey ends.
    await getDb(ctx.db).execute(sql`CREATE TABLE "SyntheticKernelWake" (
        kind text NOT NULL, key text NOT NULL, raises int NOT NULL DEFAULT 1,
        PRIMARY KEY (kind, key)
      )`);
    try {
      await getDb(ctx.db)
        .execute(sql`CREATE FUNCTION synthetic_kernel_wake() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO "SyntheticKernelWake" (kind, key) VALUES (NEW."scopeKind", NEW."scopeKey")
        ON CONFLICT (kind, key) DO UPDATE SET raises = "SyntheticKernelWake".raises + 1;
        RETURN NEW;
      END $$`);
      await getDb(ctx.db)
        .execute(sql`CREATE TRIGGER synthetic_kernel_wake AFTER INSERT OR UPDATE OF seq ON "ScopeDirty"
      FOR EACH ROW EXECUTE FUNCTION synthetic_kernel_wake()`);
      const measured = await withDatabaseOperationMetrics(async (metrics) => {
        // The page's upload and the member's review count toward its budget.
        await withDatabaseOperationPhase("upload", () =>
          recordSourceTransactionRecords(
            ctx.db,
            recordSourceTransactionRecordsInput.parse({
              import: {
                source: "monarch",
                label: "Synthetic kernel budget",
                fingerprint: `kernel-budget-${count}`,
                observedAt: "2026-05-05T00:00:00Z",
              },
              rows: merchants.map((merchant, index) => ({
                providerTransactionId: `synthetic-kernel-budget-${index}`,
                providerAccountId: "synthetic-budget-account",
                accountDescriptor: "Synthetic budget card",
                statementDate: "2026-05-04",
                providerAmount: -10,
                providerStatus: "posted",
                merchant,
                rawDescription: merchant,
                sourceCategory: "Groceries",
                rowPosition: index + 1,
              })),
            }),
            ctx.actor,
          ),
        );
        const occurrences = await getDb(ctx.db)
          .select()
          .from(sourceTransactionRecord)
          .where(isNotNull(sourceTransactionRecord.identityKind));
        await withDatabaseOperationPhase("review", () =>
          decide(
            ctx.db,
            ctx.actor,
            occurrences.flatMap((row) => [
              {
                channel: "assignment",
                kind: "set",
                subject: `bank:${row.id}`,
                field: "accountId",
                value: account.output.id,
                scopes: [{ kind: "bankEvent", key: row.id }],
              },
              {
                channel: "assignment",
                kind: "set",
                subject: `bank:${row.id}`,
                field: "kind",
                value: "purchase",
                scopes: [{ kind: "bankEvent", key: row.id }],
              },
            ]),
          ),
        );
        await expectStatementBudget(
          () =>
            withDatabaseOperationPhase("fence", () =>
              Promise.all([
                kernel.run(ctx.db, { budgetMs: 20_000 }),
                householdWrite(ctx.db, async (tx) => {
                  await getDb(tx)
                    .update(financialAccount)
                    .set({ notes: "Synthetic concurrent member edit" })
                    .where(eq(financialAccount.shortcode, account.output.id));
                }),
              ]),
            ),
          { statements: 150, parameters: 128 },
        );
        expect(
          Object.values(metrics.queryCountByPhase).reduce(
            (sum, value) => sum + value,
            0,
          ),
        ).toBe(metrics.queryCount);
        expect(
          metrics.queryCount,
          "complete statement settlement journey",
        ).toBeLessThanOrEqual(150);
        expect(metrics.queryCountByPhase.load).toBeLessThanOrEqual(48);
        expect(metrics.queryCountByPhase.audit).toBeLessThanOrEqual(2);
        return {
          charges: count,
          statements: metrics.queryCount,
          parameters: metrics.queryMaxParameterCount,
          phases: metrics.queryCountByPhase,
        };
      });
      console.log("statement-kernel-budget", JSON.stringify(measured));
      const settledFanout = await getDb(ctx.db).execute<{
        kind: string;
        n: number;
        historical: number;
        raises: number;
      }>(
        sql`SELECT kind, count(*)::int n, sum(raises)::int raises, count(*) FILTER (WHERE key=ANY(${textArrayParam(seededScopes.map((scope) => scope.key))}))::int historical FROM "SyntheticKernelWake" GROUP BY kind`,
      );
      expect(
        settledFanout.rows.reduce((sum, row) => sum + row.historical, 0),
      ).toBe(0);
      console.log(
        "statement-kernel-settled-fanout",
        JSON.stringify({
          charges: count,
          householdPurchases: seededScopes.length,
          woken: settledFanout.rows,
        }),
      );
      expect(
        settledFanout.rows.find((row) => row.kind === "purchaseEvent"),
      ).toMatchObject({ n: count, raises: count, historical: 0 });
      const ids = seededScopes.slice(0, 30).map(({ key }) => key);
      await getDb(ctx.db).execute(sql`
          INSERT INTO "FinancialEvidenceAlias"
            (source, value, kind, "historicalTransactionId", "provenanceKey", provenance, "scopeEvidence")
          SELECT ${"monarch"}, 'synthetic-unique:' || f.id, 'transaction_ref',
            f.id, 'legacy:synthetic-unique:' || f.id, '{"kind":"legacy_reference"}', '{}'
          FROM "FinancialTransaction" f WHERE f.id = ANY(${textArrayParam(ids)}::uuid[])
        `);
      await changed(ctx.db, {
        table: financialTransaction,
        ids,
        columns: ["postedDate"],
      });
      expect(
        await getDb(ctx.db).execute(
          sql`SELECT key FROM "SyntheticKernelWake" WHERE kind = 'bankEvent' AND starts_with(key, 'work:transaction-ref:')`,
          "objects",
        ),
      ).toEqual([]);
      expect(
        await getDb(ctx.db)
          .select({ name: vendorTable.name })
          .from(vendorTable)
          .where(eq(vendorTable.name, created)),
      ).toEqual([{ name: created }]);
    } finally {
      await getDb(ctx.db).execute(
        sql`DROP TRIGGER IF EXISTS synthetic_kernel_wake ON "ScopeDirty"`,
      );
      await getDb(ctx.db).execute(
        sql`DROP FUNCTION IF EXISTS synthetic_kernel_wake()`,
      );
      await getDb(ctx.db).execute(sql`DROP TABLE "SyntheticKernelWake"`);
    }
    const totals = await getDb(ctx.db).execute<{
      purchases: number;
      expenses: number;
      allocations: number;
      bindings: number;
      cost: string;
      allocated: string;
    }>(sql`SELECT
      (SELECT count(*)::int FROM "Purchase" WHERE "deletedAt" IS NULL) purchases,
      (SELECT count(*)::int FROM "Expense" WHERE "deletedAt" IS NULL) expenses,
      (SELECT count(*)::int FROM "FinancialTransactionAllocation" WHERE "deletedAt" IS NULL) allocations,
      (SELECT count(*)::int FROM "EvidenceBinding" WHERE "scopeKind"='purchaseEvent' AND "factKind"=${"statementObservation"}) bindings,
      (SELECT sum("costMinor")::text FROM "Expense" WHERE "deletedAt" IS NULL) cost,
      (SELECT sum("amountMinor")::text FROM "FinancialTransactionAllocation" WHERE "deletedAt" IS NULL) allocated`);
    expect(totals.rows[0]).toEqual({
      purchases: count + seededScopes.length,
      expenses: count + seededScopes.length,
      allocations: count + seededScopes.length,
      bindings: count,
      cost: String(count * 1000 + seededScopes.length * 1250),
      allocated: String(count * 1000 + seededScopes.length * 1250),
    });
  });

  it.each(["member", "agent"] as const)(
    "voids an already-booked statement transaction via finance.apply (%s)",
    async (callerKind) => {
      const setup = await fixture(`void-booked-${callerKind}`);
      await applyKernelCharge(setup);
      const [obs] = await getDb(ctx.db).select().from(sourceTransactionRecord);
      const [before] = await getDb(ctx.db).select().from(financialTransaction);
      expect(before?.status).toBe("posted");
      const actor =
        callerKind === "agent"
          ? { ...ctx.actor, agentId: "member-session:synthetic" }
          : ctx.actor;
      const result = await decideStatement(
        ctx.db,
        actor,
        statementDecisionInput.parse({
          observationId: obs!.shortcode,
          application: { action: "void" },
        }),
      );
      expect(result.status).toBe("applied");
      const [after] = await getDb(ctx.db)
        .select()
        .from(financialTransaction)
        .where(eq(financialTransaction.id, before!.id));
      expect(after?.status).toBe("void");
    },
  );

  it("voids an unaccepted statement observation via finance.apply as an agent", async () => {
    const setup = await fixture("void-unaccepted-agent");
    const [obs] = await getDb(ctx.db).select().from(sourceTransactionRecord);
    const result = await decideStatement(
      ctx.db,
      { ...ctx.actor, agentId: "member-session:synthetic" },
      statementDecisionInput.parse({
        observationId: obs!.shortcode,
        accountId: setup.account.output.id,
        application: { action: "void", kindOverride: "purchase" },
      }),
    );
    expect(result.status).toBe("applied");
    expect(result.transactionId).toBeTruthy();
    const [after] = await getDb(ctx.db).select().from(financialTransaction);
    expect(after?.status).toBe("void");
  });
});

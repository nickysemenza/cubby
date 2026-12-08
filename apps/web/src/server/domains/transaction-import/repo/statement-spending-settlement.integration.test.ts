import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import {
  statementMerchantKey,
  statementMerchantSupportInput,
} from "@cubby/schemas/statement-answers";
import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it } from "vitest";

import { shiftPlainDate } from "~/lib/household-date";
import { MERCHANT_IDENTITY_SUPPORT_FEATURE } from "~/server/ai/policy/features";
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
  drift,
  ask,
  answer,
  recordKey,
  scopeDirty,
  scopeState,
} from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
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
import { updateFinancialAccount } from "~/server/domains/financial-account/repo/financial-account";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { updateFinancialTransaction } from "~/server/domains/financial-transaction/repo/financial-transaction";
import { manualTransactionEvidence } from "~/server/domains/financial-transaction/repo/manual-evidence";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { expenseRecords } from "~/server/domains/financial-transaction/repo/purchase-event-records";
import { purchaseAsks } from "~/server/domains/purchase-money/service/purchase-asks";
import { deletePurchases } from "~/server/domains/purchase/repo/purchase";
import { decideStatement } from "~/server/domains/transaction-import/repo/statement-decisions";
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
import { recordSubject, evidenceRow } from "~/server/kernel/declare";
import { askEnvelope, inputHashOf } from "~/server/kernel/envelope";
import { productionKernel } from "~/server/kernel/kernel";

import { recordSourceTransactionRecords } from "./source-transaction-record";
import { createStatementSpendingHelpers } from "./statement-spending.fixtures";

describe("statement spending settlement, cohorts, and budgets", () => {
  const ctx = withTestDb();
  afterEach(() => setCfEnv(undefined));
  const {
    fixture,
    expectDuplicateHold,
    applyKernelCharge,
    ledgerRows,
    addSpending,
    decideObservation,
    liveMoney,
    expectFixedPoint,
    recordRow,
  } = createStatementSpendingHelpers(ctx);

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
});

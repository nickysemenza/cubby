import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { reconcileBankTransaction } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import {
  answerNeedsYouCluster,
  answerNeedsYouQuestion,
} from "~/domains/needs-you/server/repo/answer-needs-you";
import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { saveMemberStandingRule } from "~/domains/standing-rules/server/repo/standing-rules";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  financialTransaction,
  sourceTransactionRecord,
  standingRule,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";

describe("answerNeedsYouQuestion and bank triage sign guards", () => {
  const ctx = withTestDb();

  async function seedAccountAndObs(params: {
    fingerprint: string;
    providerTransactionId: string;
    providerAmount: number;
    merchant: string;
    rawDescription: string;
    accountName?: string;
    externalAccountId?: string;
  }) {
    const member = await createRepoEntity(ctx, "ledgerParty", {
      name: `Synthetic Member ${params.fingerprint}`,
      kind: "member",
    });
    const externalAccountId =
      params.externalAccountId ?? `syn-ny-${params.fingerprint}`;
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: params.accountName ?? `Synthetic Card ${params.fingerprint}`,
      ledgerPartyId: member.output.id,
      identity: { kind: "credit_card", network: "visa" },
      sourceAliases: [
        {
          source: "monarch",
          alias: `${params.accountName ?? `Synthetic Card ${params.fingerprint}`} (...9999)`,
          externalAccountId,
        },
      ],
    });
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: `${params.fingerprint}.json`,
          fingerprint: params.fingerprint,
          dateKind: "posted",
          rowCountDeclared: 1,
          notes: null,
        },
        rows: [
          {
            rowPosition: 1,
            providerTransactionId: params.providerTransactionId,
            providerAccountId: externalAccountId,
            accountDescriptor: `${params.accountName ?? `Synthetic Card ${params.fingerprint}`} (...9999)`,
            statementDate: "2026-11-01",
            providerAmount: params.providerAmount,
            merchant: params.merchant,
            rawDescription: params.rawDescription,
            sourceCategory: "Uncategorized",
            providerStatus: "posted",
            providerNotes: null,
            providerData: {
              transaction: {
                id: params.providerTransactionId,
                account_id: externalAccountId,
              },
              account: { id: externalAccountId },
            },
          },
        ],
      }),
      ctx.actor,
    );
    const rows = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        eq(
          sourceTransactionRecord.providerTransactionId,
          params.providerTransactionId,
        ),
      );
    const owner = rows.find((r) => r.id === r.eventId)!;
    const obs = rows.find((r) => r.id === owner.currentObservationId)!;
    return { account, obs };
  }

  it("refuses a lost close without writing the classification decision", async () => {
    const q = getDb(ctx.db);
    const { obs } = await seedAccountAndObs({
      fingerprint: "syn-ny-close-race",
      providerTransactionId: "mon-ny-close-race",
      providerAmount: -20,
      merchant: "Synthetic Fee",
      rawDescription: "SYN FEE",
    });
    const question = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `triage:bank:${obs.id}`,
      kind: "triage_decision",
      clusterKey: "triage:syn-close-race",
      prompt: "What kind of transaction is this?",
      primaryEntity: "sourceTransactionRecord",
      primaryEntityId: obs.id,
      primaryShortcode: obs.shortcode,
      actions: [
        {
          id: "kind:fee",
          label: "Fee",
          kind: "classify_kind",
          payload: { kind: "fee" },
        },
      ],
    });

    // Suppress the conditional update so RETURNING is empty, like a dismissal
    // winning between the read and write.
    await q.execute(sql`
      CREATE FUNCTION suppress_synthetic_needs_you_answer() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END; $$;
    `);
    await q.execute(sql`
      CREATE TRIGGER suppress_synthetic_needs_you_answer
      BEFORE UPDATE ON ${needsYouQuestion}
      FOR EACH ROW WHEN (NEW.status = 'answered')
      EXECUTE FUNCTION suppress_synthetic_needs_you_answer();
    `);
    try {
      await expect(
        answerNeedsYouQuestion(ctx.db, ctx.actor, {
          questionId: question!.id,
          actionId: "kind:fee",
        }),
      ).rejects.toMatchObject({ reason: "JOB_NOT_FOUND" });
      expect(
        await q
          .select()
          .from(decision)
          .where(eq(decision.subject, `bank:${obs.eventId}`)),
      ).toHaveLength(0);
    } finally {
      await q.execute(
        sql`DROP TRIGGER suppress_synthetic_needs_you_answer ON ${needsYouQuestion}`,
      );
      await q.execute(sql`DROP FUNCTION suppress_synthetic_needs_you_answer()`);
    }
    await expect(
      answerNeedsYouQuestion(ctx.db, ctx.actor, {
        questionId: question!.id,
        actionId: "kind:fee",
      }),
    ).resolves.toMatchObject({ notice: "Classified as fee." });
  });

  it("refuses contradictory-sign classify_kind answers before writing any Decision and keeps the question open", async () => {
    const q = getDb(ctx.db);

    // Positive outflow ($40): classifying as "refund" must refuse before writing a Decision.
    const { obs: outflowObs } = await seedAccountAndObs({
      fingerprint: "syn-ny-outflow",
      providerTransactionId: "mon-ny-outflow",
      providerAmount: -40,
      merchant: "Synthetic Hardware",
      rawDescription: "SYN HARDWARE 40",
    });
    const outflowQuestion = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `triage:bank:${outflowObs.id}`,
      kind: "triage_decision",
      clusterKey: "triage:syn-hardware",
      prompt: "What kind of transaction is this statement record?",
      primaryEntity: "sourceTransactionRecord",
      primaryEntityId: outflowObs.id,
      primaryShortcode: outflowObs.shortcode,
      actions: [
        {
          id: "kind:refund",
          label: "refund",
          kind: "classify_kind",
          payload: { kind: "refund" },
        },
      ],
    });
    const outflowQuestionId = outflowQuestion!.id;
    await expect(
      answerNeedsYouQuestion(ctx.db, ctx.actor, {
        questionId: outflowQuestionId,
        actionId: "kind:refund",
      }),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringMatching(/refund amounts must be negative/i),
    });

    const [outflowQAfter] = await q
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, outflowQuestionId));
    expect(outflowQAfter?.status).toBe("open");
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${outflowObs.eventId}`)),
    ).toHaveLength(0);

    // Negative inflow (-$40): classifying as "purchase" or "fee" must refuse before writing a Decision.
    const { obs: inflowObs } = await seedAccountAndObs({
      fingerprint: "syn-ny-inflow",
      providerTransactionId: "mon-ny-inflow",
      providerAmount: 40,
      merchant: "Synthetic Credit Co",
      rawDescription: "SYN CREDIT CO 40",
    });
    const inflowQuestion = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `triage:bank:${inflowObs.id}`,
      kind: "triage_decision",
      clusterKey: "triage:syn-credit",
      prompt: "What kind of transaction is this statement record?",
      primaryEntity: "sourceTransactionRecord",
      primaryEntityId: inflowObs.id,
      primaryShortcode: inflowObs.shortcode,
      actions: [
        {
          id: "kind:purchase",
          label: "purchase",
          kind: "classify_kind",
          payload: { kind: "purchase" },
        },
        {
          id: "kind:fee",
          label: "fee",
          kind: "classify_kind",
          payload: { kind: "fee" },
        },
      ],
    });
    const inflowQuestionId = inflowQuestion!.id;

    for (const [actionId, pattern] of [
      ["kind:purchase", /purchase amounts must be positive/i],
      ["kind:fee", /fee amounts must be positive/i],
    ] as const) {
      await expect(
        answerNeedsYouQuestion(ctx.db, ctx.actor, {
          questionId: inflowQuestionId,
          actionId,
        }),
      ).rejects.toMatchObject({
        reason: "CONSTRAINT_VIOLATION",
        message: expect.stringMatching(pattern),
      });
    }

    const [inflowQAfter] = await q
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, inflowQuestionId));
    expect(inflowQAfter?.status).toBe("open");
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${inflowObs.eventId}`)),
    ).toHaveLength(0);
    expect(
      await q
        .select()
        .from(financialTransaction)
        .where(notDeleted(financialTransaction)),
    ).toHaveLength(0);
  });

  it("ignores wrong-sign standing rules during bank reconciliation without throwing and holds for review", async () => {
    const q = getDb(ctx.db);
    const { account, obs } = await seedAccountAndObs({
      fingerprint: "syn-wrong-sign-rule",
      providerTransactionId: "mon-wrong-sign-rule",
      providerAmount: 65, // negative Cubby amount (inflow)
      merchant: "Synthetic Rule Merchant",
      rawDescription: "SYN RULE MERCHANT 65",
    });

    const rule = await saveMemberStandingRule(
      ctx.db,
      {
        label: "Synthetic wrong-sign rule",
        match: {
          domain: "finance",
          accountId: account.output.id,
          direction: "either",
          field: "merchant",
          patternKind: "exact",
          pattern: "Synthetic Rule Merchant",
        },
        outcome: {
          domain: "finance",
          kind: "purchase",
        },
      },
      ctx.actor,
    );

    const outcome = await reconcileBankTransaction(ctx.db, obs.id, {
      actor: ctx.actor,
    });
    expect(outcome).toEqual({
      kind: "needs_review",
      sourceRecordId: obs.id,
      reason: "unclassified_statement_kind",
    });
    expect(
      await q
        .select()
        .from(financialTransaction)
        .where(notDeleted(financialTransaction)),
    ).toHaveLength(0);

    const [ruleAfter] = await q
      .select({ hitCount: standingRule.hitCount })
      .from(standingRule)
      .where(eq(standingRule.shortcode, rule.shortcode));
    expect(ruleAfter?.hitCount).toBe(0);
  });

  it("refuses Needs you classify_kind when reconcile auto-attaches to an allocated twin of another kind (E1)", async () => {
    const q = getDb(ctx.db);
    const { account, obs } = await seedAccountAndObs({
      fingerprint: "syn-ny-e1",
      providerTransactionId: "mon-ny-e1",
      providerAmount: -55,
      merchant: "Synthetic E1 Merchant",
      rawDescription: "SYN E1 MERCHANT",
    });
    const member = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic E1 Buyer",
      kind: "member",
    });
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic E1 Merchant",
    });
    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-11-01",
      purchaserOverrideId: member.output.id,
      defaultTrade: "other",
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: pur.output.id,
      name: "Synthetic E1 Item",
      cost: 55,
      date: "2026-11-01",
    });
    // Use account's own ledgerPartyId so settlement conflict check passes.
    await q.execute(
      `UPDATE "Purchase" SET "purchaserOverrideId" = (SELECT "ledgerPartyId" FROM "FinancialAccount" WHERE id = '${account.entityId}') WHERE id = '${pur.entityId}'`,
    );
    const allocatedTwin = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "pending",
      amount: 55,
      transactionDate: "2026-11-01",
      merchant: "Synthetic E1 Merchant",
      rawDescription: "SYN E1 MERCHANT",
      purchaseId: pur.output.id,
    });

    const question = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `triage:bank:${obs.id}`,
      kind: "triage_decision",
      clusterKey: "triage:syn-e1",
      prompt: "What kind of transaction is this statement record?",
      primaryEntity: "sourceTransactionRecord",
      primaryEntityId: obs.id,
      primaryShortcode: obs.shortcode,
      actions: [
        {
          id: "kind:account_transfer",
          label: "account transfer",
          kind: "classify_kind",
          payload: { kind: "account_transfer" },
        },
      ],
    });

    await expect(
      answerNeedsYouQuestion(ctx.db, ctx.actor, {
        questionId: question!.id,
        actionId: "kind:account_transfer",
      }),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining(allocatedTwin.output.id),
    });

    const [qAfter] = await q
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, question!.id));
    expect(qAfter?.status).toBe("open");
    const [occAfter] = await q
      .select({
        acceptedTransactionId: sourceTransactionRecord.acceptedTransactionId,
      })
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, obs.eventId));
    expect(occAfter?.acceptedTransactionId).toBeNull();
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${obs.eventId}`)),
    ).toHaveLength(0);
  });

  it("checks classify_kind sign against effective booked amount on proven household loan rows", async () => {
    const q = getDb(ctx.db);
    const household = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Loan Household",
      kind: "household",
    });
    const lender = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Mortgage Co",
    });
    await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Home Mortgage",
      ledgerPartyId: household.output.id,
      providerVendorId: lender.output.id,
      identity: { kind: "loan" },
      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic Home Mortgage (...1234)",
          externalAccountId: "syn-loan-acct-1",
        },
      ],
    });

    // Escrow disbursement ("PROPERTY TAX") reported with positive providerAmount (+1200):
    // raw sourceTransactionRecord.amount is -120000n, but effective booked amount is +120000n.
    const recordLoanRow = (
      fingerprint: string,
      observedAt: string,
      providerStatus: "pending" | "posted",
    ) =>
      recordSourceTransactionRecords(
        ctx.db,
        recordSourceTransactionRecordsInput.parse({
          import: {
            source: "monarch",
            label: `${fingerprint}.json`,
            fingerprint,
            observedAt,
            dateKind: "posted",
            rowCountDeclared: 1,
            notes: null,
          },
          rows: [
            {
              rowPosition: 1,
              providerTransactionId: "mon-loan-escrow-1",
              providerAccountId: "syn-loan-acct-1",
              accountDescriptor: "Synthetic Home Mortgage (...1234)",
              statementDate: "2026-11-15",
              providerAmount: 1200,
              merchant: "PROPERTY TAX",
              rawDescription: "PROPERTY TAX DISBURSEMENT",
              sourceCategory: "Taxes",
              providerStatus,
              providerNotes: null,
              providerData: {
                transaction: {
                  id: "mon-loan-escrow-1",
                  account_id: "syn-loan-acct-1",
                },
                account: { id: "syn-loan-acct-1" },
              },
            },
          ],
        }),
        ctx.actor,
      );
    await recordLoanRow(
      "syn-loan-escrow",
      "2026-11-15T10:00:00.000Z",
      "pending",
    );
    const rows = await q
      .select()
      .from(sourceTransactionRecord)
      .where(
        eq(sourceTransactionRecord.providerTransactionId, "mon-loan-escrow-1"),
      );
    const owner = rows.find((r) => r.id === r.eventId)!;
    const loanObs = rows.find((r) => r.id === owner.currentObservationId)!;
    // Confirm raw amount is negative while effective booked amount is positive.
    expect(loanObs.amount).toBe(-120_000n);
    // A newer version arrives; the older version's card must still judge signs
    // by the booked amount.
    await recordLoanRow(
      "syn-loan-escrow-2",
      "2026-11-16T10:00:00.000Z",
      "posted",
    );

    const question = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `triage:bank:${loanObs.id}`,
      kind: "triage_decision",
      clusterKey: "triage:syn-loan-escrow",
      prompt: "What kind of transaction is this statement record?",
      primaryEntity: "sourceTransactionRecord",
      primaryEntityId: loanObs.id,
      primaryShortcode: loanObs.shortcode,
      actions: [
        {
          id: "kind:refund",
          label: "refund",
          kind: "classify_kind",
          payload: { kind: "refund" },
        },
        {
          id: "kind:purchase",
          label: "purchase",
          kind: "classify_kind",
          payload: { kind: "purchase" },
        },
      ],
    });

    // Refund contradicts positive effective amount (+120000n) -> refused before any Decision.
    await expect(
      answerNeedsYouQuestion(ctx.db, ctx.actor, {
        questionId: question!.id,
        actionId: "kind:refund",
      }),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringMatching(/refund amounts must be negative/i),
    });
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${loanObs.eventId}`)),
    ).toHaveLength(0);

    // Purchase matches positive effective amount (+120000n) -> accepted and booked positive.
    const member = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Mortgage Reviewer",
      kind: "member",
    });
    const answer = await answerNeedsYouCluster(
      ctx.db,
      ctx.actor,
      { memberPartyId: member.entityId },
      {
        clusterKey: "triage:syn-loan-escrow",
        questionIds: [question!.id],
        actionId: "kind:purchase",
        saveAsStandingRule: true,
      },
    );
    expect(answer).toMatchObject({ applied: 1, skipped: 0 });
    const [savedRule] = await q
      .select({ match: standingRule.match })
      .from(standingRule);
    expect(savedRule?.match).toMatchObject({ direction: "outflow" });
    // The import books the newer version, using the kind just chosen.
    const [event] = await q
      .select({ currentId: sourceTransactionRecord.currentObservationId })
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, loanObs.eventId));
    expect(event!.currentId).not.toBe(loanObs.id);
    await reconcileBankTransaction(ctx.db, event!.currentId!, {
      actor: ctx.actor,
    });
    const [bookedLoanTx] = await q
      .select()
      .from(financialTransaction)
      .where(notDeleted(financialTransaction));
    expect(bookedLoanTx).toMatchObject({
      kind: "purchase",
      amount: 120_000n,
    });
  });

  it("keeps the card and decision pending when a standing rule cannot be saved", async () => {
    const q = getDb(ctx.db);
    const { obs } = await seedAccountAndObs({
      fingerprint: "syn-ny-unusable-rule",
      providerTransactionId: "mon-ny-unusable-rule",
      providerAmount: -20,
      merchant: "123",
      rawDescription: "123!",
    });
    const member = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Rule Reviewer",
      kind: "member",
    });
    const question = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: `triage:bank:${obs.id}`,
      kind: "triage_decision",
      clusterKey: "triage:syn-unusable-rule",
      prompt: "What kind of transaction is this?",
      primaryEntity: "sourceTransactionRecord",
      primaryEntityId: obs.id,
      primaryShortcode: obs.shortcode,
      actions: [
        {
          id: "kind:fee",
          label: "Fee",
          kind: "classify_kind",
          payload: { kind: "fee" },
        },
      ],
    });
    const answer = (saveAsStandingRule: boolean) =>
      answerNeedsYouCluster(
        ctx.db,
        ctx.actor,
        { memberPartyId: member.entityId },
        {
          clusterKey: "triage:syn-unusable-rule",
          questionIds: [question!.id],
          actionId: "kind:fee",
          saveAsStandingRule,
        },
      );
    await expect(answer(true)).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringMatching(
        /usable merchant or statement description/i,
      ),
    });
    const [stored] = await q
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, question!.id));
    expect(stored?.status).toBe("open");
    expect(await q.select().from(standingRule)).toHaveLength(0);
    expect(
      await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${obs.eventId}`)),
    ).toHaveLength(0);
    await expect(answer(false)).resolves.toMatchObject({
      applied: 1,
      ruleShortcode: null,
    });
  });

  it("skips one refused card in a cluster answer without undoing its siblings, and refuses when nothing applies", async () => {
    const q = getDb(ctx.db);
    const seeded: {
      tag: string;
      obs: Awaited<ReturnType<typeof seedAccountAndObs>>["obs"];
      questionId: string;
    }[] = [];
    for (const [tag, providerAmount] of [
      ["bad", 55],
      ["ok1", -20],
      ["ok2", -30],
    ] as const) {
      const { obs } = await seedAccountAndObs({
        fingerprint: `syn-ny-cluster-${tag}`,
        providerTransactionId: `mon-ny-cluster-${tag}`,
        providerAmount,
        merchant: `Synthetic Cluster ${tag}`,
        rawDescription: `SYN CLUSTER ${tag}`,
      });
      // A fee is a positive amount, so the inflow row must refuse it.
      const question = await upsertNeedsYouQuestion(ctx.db, {
        dedupeKey: `triage:bank:${obs.id}`,
        kind: "triage_decision",
        clusterKey: "triage:syn-cluster",
        prompt: "What kind of transaction is this statement record?",
        primaryEntity: "sourceTransactionRecord",
        primaryEntityId: obs.id,
        primaryShortcode: obs.shortcode,
        actions: [
          {
            id: "kind:fee",
            label: "fee",
            kind: "classify_kind",
            payload: { kind: "fee" },
          },
        ],
        // Proposed for another answer, so the saved rule must ignore it.
        metadata: {
          aiSuggestion: {
            actionId: "kind:account_transfer",
            confidence: 0.9,
            rationale: "Synthetic pick.",
            proposedRule: {
              label: "Synthetic transfer rule",
              match: {
                domain: "finance",
                direction: "either",
                field: "descriptor",
                patternKind: "contains",
                pattern: "syn",
              },
              outcome: { domain: "finance", kind: "account_transfer" },
            },
          },
        },
      });
      seeded.push({ tag, obs, questionId: question!.id });
    }

    const member = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic Cluster Member",
      kind: "member",
    });
    const answer = () =>
      answerNeedsYouCluster(
        ctx.db,
        ctx.actor,
        { memberPartyId: member.entityId },
        {
          clusterKey: "triage:syn-cluster",
          actionId: "kind:fee",
          questionIds: seeded.map(({ questionId }) => questionId),
          saveAsStandingRule: true,
        },
      );
    const rules = () =>
      q
        .select({ match: standingRule.match, hitCount: standingRule.hitCount })
        .from(standingRule);
    expect(await answer()).toMatchObject({ applied: 2, skipped: 1 });
    // The saved rule comes from a card that applied, not the refused one.
    const saved = await rules();
    expect(saved).toMatchObject([
      { match: { pattern: "Synthetic Cluster ok1" }, hitCount: 2 },
    ]);
    // Only the refused card is left, so answering again reports why.
    await expect(answer()).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
    });

    expect(await rules()).toEqual(saved);
    for (const { tag, obs, questionId } of seeded) {
      const [question] = await q
        .select({ status: needsYouQuestion.status })
        .from(needsYouQuestion)
        .where(eq(needsYouQuestion.id, questionId));
      const decisions = await q
        .select()
        .from(decision)
        .where(eq(decision.subject, `bank:${obs.eventId}`));
      expect(question?.status === "open").toBe(tag === "bad");
      expect(decisions).toHaveLength(tag === "bad" ? 0 : 1);
    }
  });
});

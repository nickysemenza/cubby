import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { reconcileBankTransaction } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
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
});

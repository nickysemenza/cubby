import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { mergeTwinFinancialTransactions } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  expense,
  financialTransaction,
  sourceTransactionRecord,
  transactionImport,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { insertManyWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { sourceTransactionRecordOperatorReport } from "./report-source-record-operator";
import { recordSourceTransactionRecords } from "./source-intake";
import { updateSourceObservationJudgments } from "./source-occurrence";
import { updateSourceTransactionRecords } from "./source-transaction-record";
import { decideStatement } from "./statement-decisions";
import { finalizeStatementHistoryDrain } from "./statement-history";

const date = "2024-01-04";
const observedAt = "2024-01-05T00:00:00.000Z";

function collection(fingerprint: string, id: string, amount = -42) {
  return recordSourceTransactionRecordsInput.parse({
    import: {
      source: "monarch",
      label: fingerprint,
      fingerprint,
      dateKind: "transaction",
      rowCountDeclared: 1,
      observedAt,
    },
    rows: [
      {
        accountDescriptor: "Synthetic checking",
        statementDate: date,
        providerAmount: amount,
        rawDescription: "",
        providerStatus: "posted",
        providerTransactionId: id,
        providerAccountId: "sample-account",
        providerData: {
          transaction: { id, account_id: "sample-account" },
          account: { id: "sample-account", displayName: "Synthetic checking" },
        },
      },
    ],
  });
}

describe("Statement import state and associations", () => {
  const ctx = withTestDb("mcp");

  const readRecord = async (
    batchId: typeof transactionImport.$inferSelect.id,
  ) => {
    const [record] = await unwrapDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.batchId, batchId));
    if (!record) throw new Error("Expected retained source evidence");
    return record;
  };
  const record = async (fingerprint: string, id: string, amount?: number) => {
    const receipt = await recordSourceTransactionRecords(
      ctx.db,
      collection(fingerprint, id, amount),
      ctx.actor,
    );
    return readRecord(receipt.batchId!);
  };

  it("refuses incomplete evidence in both preview and apply without saving a batch", async () => {
    const input = {
      ...collection("missing coverage", "pending"),
      complete: true,
    };
    for (const dryRun of [true, false]) {
      await expect(
        recordSourceTransactionRecords(ctx.db, { ...input, dryRun }, ctx.actor),
      ).rejects.toThrow("Completion requires explicit coverage");
    }
    expect(
      await unwrapDb(ctx.db).select().from(transactionImport),
    ).toHaveLength(0);
  });

  it("stores a blank original and replays an older filled collection by its retained fingerprint", async () => {
    const original = collection("blank original", "with-merchant");
    const row = {
      ...original.rows[0]!,
      merchant: "Synthetic display merchant",
    };
    const retained = collection(
      "old description fallback",
      "legacy-description",
    );
    const retainedRow = { ...retained.rows[0]!, merchant: row.merchant };
    const historical = await recordSourceTransactionRecords(
      ctx.db,
      {
        ...retained,
        rows: [{ ...retainedRow, rawDescription: row.merchant }],
      },
      ctx.actor,
    );
    const replay = await recordSourceTransactionRecords(
      ctx.db,
      {
        ...retained,
        rows: [retainedRow],
      },
      ctx.actor,
    );
    expect(replay).toMatchObject({
      batchId: historical.batchId,
      inserted: 0,
      alreadyInThisBatch: 1,
    });
    expect((await readRecord(historical.batchId!)).rawDescription).toBe(
      row.merchant,
    );

    const receipt = await recordSourceTransactionRecords(
      ctx.db,
      {
        ...original,
        rows: [row],
      },
      ctx.actor,
    );
    expect((await readRecord(receipt.batchId!)).rawDescription).toBe("");
  });

  it("leaves the refresh count at zero on a retained collection replay", async () => {
    // The database clock is later than this explicit first observation.
    const initial = collection("before", "same-provider");
    await recordSourceTransactionRecords(
      ctx.db,
      {
        ...initial,
        import: { ...initial.import, observedAt: "2020-01-01T00:00:00.000Z" },
      },
      ctx.actor,
    );
    const input = collection("undated", "same-provider");
    const next = {
      ...input,
      import: { ...input.import, observedAt: undefined },
    };
    const receipt = await recordSourceTransactionRecords(
      ctx.db,
      next,
      ctx.actor,
    );
    const [batch] = await unwrapDb(ctx.db)
      .select()
      .from(transactionImport)
      .where(eq(transactionImport.id, receipt.batchId!));
    expect(batch?.observedAt).toBeInstanceOf(Date);
    const replay = {
      ...input,
      import: { ...input.import, observedAt: batch!.observedAt.toISOString() },
    };
    expect(
      await recordSourceTransactionRecords(ctx.db, replay, ctx.actor),
    ).toMatchObject({ alreadyInThisBatch: 1, refreshed: 0 });
  });

  it("blocks an owner cycle through a sibling and clears replaced-owner fields when selecting a local revision", async () => {
    const left = await record("left anchor", "left");
    const right = await record("right anchor", "right");
    const leftRevision = await record("left revision", "left", -44);
    const rightRevision = await record("right revision", "right", -45);
    expect(leftRevision.eventId).toBe(left.id);
    expect(rightRevision.eventId).toBe(right.id);
    const replace = (selected: typeof left, successor: typeof left) =>
      withTransaction(ctx.db, (tx) =>
        updateSourceObservationJudgments(
          tx,
          [selected.id],
          { supersededByRowId: successor.id },
          ctx.actor,
        ),
      );

    await replace(left, right);
    expect(await readRecord(left.batchId)).toMatchObject({
      supersededByEventId: right.id,
      replacementObservationId: right.id,
    });
    await expect(replace(rightRevision, left)).rejects.toThrow("form a cycle");
    expect(await readRecord(right.batchId)).toMatchObject({
      supersededByEventId: null,
    });

    await replace(left, leftRevision);
    expect(await readRecord(left.batchId)).toMatchObject({
      currentObservationId: leftRevision.id,
      supersededByEventId: null,
      replacementObservationId: null,
    });
  });

  it("can restore the prior sibling after releasing its replacement", async () => {
    const original = await record("original sibling", "versioned");
    const revision = await record("next sibling", "versioned", -48);
    const choose = (
      selected: typeof original,
      successor: typeof original | null,
    ) =>
      withTransaction(ctx.db, (tx) =>
        updateSourceObservationJudgments(
          tx,
          [selected.id],
          { supersededByRowId: successor?.id ?? null },
          ctx.actor,
        ),
      );
    await choose(original, revision);
    await expect(choose(revision, original)).rejects.toThrow("form a cycle");
    await choose(original, null);
    await choose(revision, original);
    expect(await readRecord(original.batchId)).toMatchObject({
      currentObservationId: original.id,
      supersededByEventId: null,
      replacementObservationId: null,
    });
  });

  it("uses the revision's facts and the owner's accepted link in the operator report", async () => {
    const owner = await record("operator anchor", "claim");
    const revision = await record("operator revision", "claim", -43);
    const { entityId: accountId, output: account } = await createRepoEntity(
      ctx,
      "financialAccount",
      {
        name: "Synthetic mapped checking",
        identity: { kind: "bank_account", accountType: "checking" },
      },
    );
    const { entityId: acceptedTransactionId, output: transaction } =
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: account.id,
        kind: "purchase",
        status: "posted",
        amount: 43,
        transactionDate: date,
      });
    await unwrapDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({
        accountId,
        acceptedTransactionId,
        withdrawnAt: new Date(observedAt),
        withdrawalImportId: revision.batchId,
      })
      .where(eq(sourceTransactionRecord.id, owner.id));

    const report = await sourceTransactionRecordOperatorReport(
      ctx.db,
      revision.shortcode,
    );
    expect(report.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "operator:claim",
          rows: expect.arrayContaining([
            expect.objectContaining({
              key: "accepted",
              id: transaction.id,
              title: "Withdrawn",
              state: { kind: "skipped", label: "Withdrawn" },
            }),
          ]),
        }),
        expect.objectContaining({
          key: "operator:siblings",
          rows: expect.arrayContaining([
            expect.objectContaining({
              id: owner.shortcode,
              trailing: transaction.id,
            }),
          ]),
        }),
      ]),
    );
  });

  it("writes ignored disposition over a prior open choice with the correct actor", async () => {
    const observation = await record("rejected", "reject");
    await withTransaction(ctx.db, (tx) =>
      updateSourceObservationJudgments(
        tx,
        [observation.id],
        { disposition: "open" },
        ctx.actor,
      ),
    );
    await decideStatement(
      ctx.db,
      { ...ctx.actor, channel: "system" },
      statementDecisionInput.parse({
        observationId: observation.shortcode,
        application: { action: "reject" },
      }),
    );
    const report = await sourceTransactionRecordOperatorReport(
      ctx.db,
      observation.shortcode,
    );
    expect(report.operator?.summary).toMatch(/^Ignored/);
    const choices = await unwrapDb(ctx.db)
      .select()
      .from(decision)
      .where(eq(decision.subject, `bank:${observation.id}`));
    expect(choices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ channel: "rejection", actorKind: "system" }),
        expect.objectContaining({
          channel: "assignment",
          slot: "disposition",
          value: "ignored",
        }),
      ]),
    );
  });

  it("refuses a void attachment, unresolved account and self-rejected target atomically", async () => {
    const observation = await record("ignored attachment", "attachment");
    await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: observation.shortcode,
        application: { action: "reject" },
      }),
    );
    const { output: account } = await createRepoEntity(
      ctx,
      "financialAccount",
      {
        name: "Synthetic checking",
        identity: { kind: "bank_account", accountType: "checking" },
      },
    );
    const { output: target } = await createRepoEntity(
      ctx,
      "financialTransaction",
      {
        accountId: account.id,
        kind: "purchase",
        status: "void",
        amount: 42,
        transactionDate: date,
      },
    );
    const request = {
      observationId: observation.shortcode,
      application: { action: "attach", transactionId: target.id },
    };
    const unknownAccount = parseShortcodeFor(
      "financialAccount",
      account.id.replace(/.$/u, account.id.endsWith("Z") ? "Y" : "Z"),
    );
    for (const [input, message] of [
      [
        { ...request, accountId: unknownAccount },
        "financial account is not live",
      ],
      [
        {
          ...request,
          application: {
            ...request.application,
            rejectedCandidateIds: [target.id],
          },
        },
        "cannot also be listed",
      ],
      [request, "Could not attach|Statement line skipped"],
    ] as const) {
      await expect(
        decideStatement(ctx.db, ctx.actor, statementDecisionInput.parse(input)),
      ).rejects.toThrow(new RegExp(message, "u"));
      expect(await readRecord(observation.batchId)).toMatchObject({
        acceptedTransactionId: null,
        disposition: "ignored",
      });
    }
  });

  it("retains a booked transaction when rejecting its only source observation", async () => {
    const observation = await record("booked source", "booked");
    const { entityId: accountId, output: account } = await createRepoEntity(
      ctx,
      "financialAccount",
      {
        name: "Synthetic booking account",
        identity: { kind: "bank_account", accountType: "checking" },
      },
    );
    const booked = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      amount: 42,
      transactionDate: date,
    });
    const line = await createRepoEntity(ctx, "expense", {
      name: "Synthetic booked line",
      cost: 42,
      date,
      trade: "other",
    });
    await unwrapDb(ctx.db)
      .update(expense)
      .set({ bookingTransactionCode: booked.output.id })
      .where(eq(expense.id, line.entityId));
    await unwrapDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({ accountId, acceptedTransactionId: booked.entityId })
      .where(eq(sourceTransactionRecord.id, observation.id));

    expect(
      await decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: observation.shortcode,
          application: { action: "reject" },
        }),
      ),
    ).toMatchObject({ status: "rejected", transactionId: booked.output.id });
    const [transaction] = await unwrapDb(ctx.db)
      .select({ deletedAt: financialTransaction.deletedAt })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, booked.entityId));
    expect(transaction?.deletedAt).toBeNull();
    expect(await readRecord(observation.batchId)).toMatchObject({
      acceptedTransactionId: null,
      disposition: "ignored",
    });
  });

  it("uses the effective match state for a filtered legacy update", async () => {
    const observation = await record("legacy filter", "legacy");
    await updateSourceTransactionRecords(
      ctx.db,
      {
        selector: { filter: { matchState: "unmatched" } },
        data: { notes: "Synthetic note" },
      },
      ctx.actor,
    );
    expect(
      await unwrapDb(ctx.db)
        .select()
        .from(decision)
        .where(eq(decision.subject, `sourceObservation:${observation.id}`)),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slot: "notes", value: "Synthetic note" }),
      ]),
    );
  });
  it("attaches by the canonical transaction when asked for a merged shortcode", async () => {
    const observation = await record("redirected transaction", "redirect");
    const { output: account } = await createRepoEntity(
      ctx,
      "financialAccount",
      {
        name: "Synthetic redirect account",
        identity: { kind: "bank_account", accountType: "checking" },
      },
    );
    const predecessor = () =>
      createRepoEntity(ctx, "financialTransaction", {
        kind: "purchase",
        amount: 42,
        status: "posted",
        transactionDate: date,
        accountId: account.id,
        rawDescription: "Synthetic predecessor",
      });
    const keeper = await predecessor();
    const loser = await predecessor();
    await mergeTwinFinancialTransactions(
      ctx.db,
      keeper.entityId,
      loser.entityId,
      ctx.actor,
      { skipDownstream: true },
    );

    expect(
      await decideStatement(
        ctx.db,
        ctx.actor,
        statementDecisionInput.parse({
          observationId: observation.shortcode,
          application: { action: "attach", transactionId: loser.output.id },
        }),
      ),
    ).toMatchObject({ status: "applied", transactionId: keeper.output.id });
    expect(await readRecord(observation.batchId)).toMatchObject({
      acceptedTransactionId: keeper.entityId,
    });
  });

  it("reaches eligible proof after a full page of assumed bookings that stay assumed", async () => {
    const { entityId: accountId } = await createRepoEntity(
      ctx,
      "financialAccount",
      {
        name: "Synthetic card",
        identity: { kind: "credit_card", network: "visa" },
      },
    );
    const idPrefix = crypto.randomUUID().slice(0, -6);
    const transactionIdAt = (position: number) =>
      parseEntityId(
        "financialTransaction",
        `${idPrefix}${String(position).padStart(6, "0")}`,
      );
    const candidateId = transactionIdAt(1000);
    const row = {
      accountId,
      kind: "purchase" as const,
      status: "posted" as const,
      amount: 275n,
      transactionDate: date,
      proofTier: "assumed" as const,
    };
    const inert = Array.from({ length: 1000 }, (_, i) => ({
      ...row,
      id: transactionIdAt(i),
      kind: "other" as const,
    }));
    await insertManyWithShortcode(ctx.db, "financialTransaction", [
      ...inert,
      {
        ...row,
        id: candidateId,
        sourceCategory: "Public Transit",
        rawDescription: "SYNTHETIC TRANSIT TAP",
        merchant: "Synthetic Transit",
      },
    ]);
    expect(
      await withMoneyLock(ctx.db, (tx) =>
        finalizeStatementHistoryDrain(tx, ctx.actor),
      ),
    ).toMatchObject({ assumedUpgraded: 1 });
    const [promoted] = await unwrapDb(ctx.db)
      .select({ proofTier: financialTransaction.proofTier })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, candidateId));
    expect(promoted?.proofTier).toBe("proven");
  });
});

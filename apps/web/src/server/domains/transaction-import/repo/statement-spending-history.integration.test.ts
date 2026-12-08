import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { eq, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  STATEMENT_TRANSACTION_KIND_FEATURE,
  STATEMENT_COUNTERPARTY_FEATURE,
} from "~/server/ai/policy/features";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import {
  statementHistorySelection,
  ask,
  answer,
} from "~/server/db/kernel-schema";
import { sourceTransactionRecord } from "~/server/db/schema";
import { statementAsks } from "~/server/domains/financial-transaction/service/statement-asks";
import { purchaseAsks } from "~/server/domains/purchase-money/service/purchase-asks";
import { decideStatement } from "~/server/domains/transaction-import/repo/statement-decisions";
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import { changed, decide, reconcileNow } from "~/server/kernel/api";
import { expireAsks } from "~/server/kernel/ask";
import { readAskRetryWork } from "~/server/kernel/ask-gap";
import { askEnvelope, inputHashOf } from "~/server/kernel/envelope";
import { productionKernel } from "~/server/kernel/kernel";

import {
  acceptStatementHistory,
  resumeInterruptedHistory,
} from "./statement-history";
import { createStatementSpendingHelpers } from "./statement-spending.fixtures";

describe("statement spending history selection and pacing", () => {
  const ctx = withTestDb();
  afterEach(() => setCfEnv(undefined));
  const { retainedHistory, answerHistory, refuseHistoryFunding, ledgerRows } =
    createStatementSpendingHelpers(ctx);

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
});

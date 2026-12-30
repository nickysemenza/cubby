/** Synthetic scope checks: what a Needs you read counts and an answer may touch. */
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { asc, eq, inArray } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { reconcileBankTransaction } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import {
  answerNeedsYouCluster,
  answerNeedsYouQuestion,
} from "~/domains/needs-you/server/repo/answer-needs-you";
import { countOpenNeedsYouQuestions } from "~/domains/needs-you/server/repo/needs-you";
import {
  readNeedsYouForRecord,
  readNeedsYouQuestions,
} from "~/domains/needs-you/server/repo/read-needs-you";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { getDb } from "~/server/db/helpers/core";
import { financialAccount, sourceTransactionRecord } from "~/server/db/schema";
import {
  needsYouQuestion,
  openQuestionForMember,
} from "~/server/db/tables/needs-you";

type Seed = Partial<typeof needsYouQuestion.$inferInsert>;

const DISMISS = {
  id: "dismiss",
  kind: "dismiss" as const,
  label: "Dismiss",
  payload: {},
};
const FINANCE = {
  primaryEntity: "financialTransaction",
  primaryShortcode: "FTX-TST2",
};
const PANTRY = { primaryEntity: "product", primaryShortcode: "PRD-TST2" };

describe("Needs you scope", () => {
  const ctx = withTestDb();

  /** Inserts questions a minute apart, oldest first, returning their ids. */
  async function seed(rows: readonly Seed[]) {
    const inserted = await getDb(ctx.db)
      .insert(needsYouQuestion)
      .values(
        rows.map((row, index) => ({
          dedupeKey: `synthetic:${crypto.randomUUID()}`,
          kind: "triage_decision" as const,
          clusterKey: "synthetic",
          prompt: "Synthetic question?",
          primaryEntityId: crypto.randomUUID(),
          actions: [DISMISS],
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)),
          ...FINANCE,
          ...row,
        })),
      )
      .returning({ id: needsYouQuestion.id });
    return inserted.map(({ id }) => id);
  }

  const snapshot = (ids: readonly string[]) =>
    getDb(ctx.db)
      .select()
      .from(needsYouQuestion)
      .where(inArray(needsYouQuestion.id, [...ids]))
      .orderBy(asc(needsYouQuestion.createdAt), asc(needsYouQuestion.id));

  async function members() {
    const [mine, other] = await Promise.all(
      ["Synthetic Reader", "Synthetic Other"].map((name) =>
        createRepoEntity(ctx, "ledgerParty", { name, kind: "member" }),
      ),
    );
    return { mine: mine!.entityId, other: other!.entityId };
  }

  it("filters by member and domain before it counts, groups and pages", async () => {
    const { mine, other } = await members();
    // 100 older pantry groups would fill the first page on their own.
    await seed(
      Array.from({ length: 100 }, (_, index) => ({
        ...PANTRY,
        clusterKey: `pantry:${index}`,
        urgency: "alert" as const,
        createdAt: new Date(Date.UTC(2025, 0, 1, 0, index)),
      })),
    );
    await seed(
      Array.from({ length: 101 }, (_, index) => ({
        clusterKey: `finance:${String(index).padStart(3, "0")}`,
      })),
    );
    const late = new Date(Date.UTC(2026, 5, 1));
    const [, shared, own] = await seed([
      // The mixed group's oldest question is not finance.
      { ...PANTRY, clusterKey: "mixed", urgency: "alert", createdAt: late },
      { clusterKey: "mixed", createdAt: late },
      {
        clusterKey: "mixed",
        memberPartyId: mine,
        createdAt: new Date(late.getTime() + 1000),
      },
      { clusterKey: "mixed", memberPartyId: other, urgency: "alert" },
      { clusterKey: "hidden", memberPartyId: other, urgency: "alert" },
    ]);

    const read = (offset: number) =>
      readNeedsYouQuestions(ctx.db, {
        memberPartyId: mine,
        domain: "finance",
        limit: 100,
        offset,
      });
    const first = await read(0);
    expect(first).toMatchObject({
      totalCount: 103,
      alertCount: 0,
      missingFactCount: 103,
      clusterCount: 102,
    });
    expect(first.groups).toHaveLength(100);
    expect(first.groups[0]?.clusterKey).toBe("finance:000");

    const second = await read(100);
    expect(second.groups).toMatchObject([
      { clusterKey: "finance:100", count: 1 },
      {
        clusterKey: "mixed",
        count: 2,
        urgency: "missing_fact",
        sample: { id: shared },
      },
    ]);

    const drill = await readNeedsYouQuestions(ctx.db, {
      memberPartyId: mine,
      domain: "finance",
      clusterKey: "mixed",
    });
    expect(drill.items.map(({ id }) => id)).toEqual([shared, own]);
    expect(drill.groups).toMatchObject([{ clusterKey: "mixed", count: 2 }]);
  });

  it("shows the oldest valid fallback when every alert in a cluster is unreadable", async () => {
    const [, fallback, , , validAlert] = await seed([
      { clusterKey: "fallback", urgency: "alert", actions: [] },
      { clusterKey: "fallback" },
      { clusterKey: "fallback" },
      { clusterKey: "prefer-alert" },
      { clusterKey: "prefer-alert", urgency: "alert" },
      { clusterKey: "prefer-alert", urgency: "alert" },
    ]);
    const result = await readNeedsYouQuestions(ctx.db);
    expect(result.groups).toMatchObject([
      {
        clusterKey: "fallback",
        urgency: "alert",
        count: 3,
        sample: { id: fallback, urgency: "missing_fact" },
      },
      {
        clusterKey: "prefer-alert",
        urgency: "alert",
        count: 3,
        sample: { id: validAlert, urgency: "alert" },
      },
    ]);
    expect(
      (await readNeedsYouQuestions(ctx.db, { urgency: "alert" })).groups,
    ).toMatchObject([
      { clusterKey: "prefer-alert", sample: { id: validAlert } },
    ]);
  });

  it("answers only selected questions that still qualify, and leaves every other row unchanged", async () => {
    const { mine, other } = await members();
    const rows = await seed([
      ...Array.from({ length: 51 }, () => ({})),
      { memberPartyId: other },
      { ...PANTRY },
      { clusterKey: "elsewhere" },
      // A similar answer under another id is not the one shown.
      { actions: [{ ...DISMISS, id: "dismiss:other" }] },
      // Answered between preview and submission.
      { status: "answered" },
    ]);
    const [hidden, pantry, elsewhere, similar, stale] = rows.slice(51);
    const picked = [rows[0]!, rows[1]!];
    const untouched = rows.slice(2);
    const before = await snapshot(untouched);

    const answer = (questionIds: string[], domain?: "finance") =>
      answerNeedsYouCluster(
        ctx.db,
        ctx.actor,
        { memberPartyId: mine, domain },
        { clusterKey: "synthetic", actionId: "dismiss", questionIds },
      );
    const ineligible = [
      hidden!,
      pantry!,
      elsewhere!,
      similar!,
      stale!,
      crypto.randomUUID(),
    ];
    expect(
      await answer([...picked, picked[0]!, ...ineligible], "finance"),
    ).toEqual({
      applied: 2,
      skipped: 6,
      // 49 unselected plus the similar-answer card; not hidden or pantry.
      remaining: 50,
    });
    expect((await snapshot(picked)).map(({ status }) => status)).toEqual([
      "dismissed",
      "dismissed",
    ]);
    expect(await snapshot(untouched)).toEqual(before);

    for (const questionIds of [[], [hidden!], [similar!], [stale!], picked])
      await expect(answer(questionIds)).rejects.toMatchObject({
        reason: "CONSTRAINT_VIOLATION",
      });
    expect(await snapshot(untouched)).toEqual(before);

    // Without a domain the pantry question is in scope too.
    expect(await answer([pantry!])).toMatchObject({
      applied: 1,
      skipped: 0,
      remaining: 50,
    });
  });

  it("shows and answers only shared and own questions, and only shared ones without a member", async () => {
    const { mine, other } = await members();
    const record = crypto.randomUUID();
    const row = { primaryEntityId: record };
    const repair = {
      ...row,
      ...PANTRY,
      actions: [],
      metadata: { repairAsk: { slot: "order" } },
    };
    const legacyRepair = {
      ...row,
      ...PANTRY,
      actions: [],
      metadata: { repairAsks: [] },
    };
    const [shared, own, hidden, myRepair, ownerless, legacyOwn] = await seed([
      row,
      { ...row, memberPartyId: mine },
      { ...row, memberPartyId: other, urgency: "alert" },
      // Nothing it asked is still open.
      { ...repair, memberPartyId: mine },
      { ...repair },
      // Legacy deploy-window row stays hidden from ordinary questions too.
      { ...legacyRepair, memberPartyId: mine },
    ]);

    for (const [memberPartyId, visible] of [
      [mine, [shared, own]],
      [other, [shared, hidden]],
      [null, [shared]],
      [undefined, [shared]],
    ] as const) {
      const list = await readNeedsYouQuestions(ctx.db, {
        memberPartyId,
        clusterKey: "synthetic",
      });
      expect(new Set(list.items.map(({ id }) => id))).toEqual(new Set(visible));
      // MCP events and operator reports never include repair questions.
      const ordinary = await getDb(ctx.db)
        .select({ id: needsYouQuestion.id })
        .from(needsYouQuestion)
        .where(openQuestionForMember(memberPartyId));
      expect(new Set(ordinary.map(({ id }) => id))).toEqual(new Set(visible));
      const alertCount = memberPartyId === other ? 1 : 0;
      expect(list).toMatchObject({ totalCount: visible.length, alertCount });
      expect(
        await countOpenNeedsYouQuestions(ctx.db, memberPartyId),
      ).toMatchObject({ totalCount: visible.length, alertCount });
      expect(
        (
          await readNeedsYouForRecord(ctx.db, {
            entity: FINANCE.primaryEntity,
            entityId: record,
            memberPartyId,
          })
        ).map(({ id }) => id),
      ).toEqual(visible);
    }
    expect(
      await readNeedsYouQuestions(ctx.db, {
        memberPartyId: mine,
        questionId: hidden,
      }),
    ).toMatchObject({ items: [], groups: [] });

    const all = [shared!, own!, hidden!, myRepair!, ownerless!, legacyOwn!];
    const before = await snapshot(all);
    const answer = (questionId: string, memberPartyId?: string) =>
      answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        { questionId, actionId: "dismiss" },
        memberPartyId ? { memberPartyId } : undefined,
      );
    for (const [questionId, memberPartyId] of [
      [hidden!, mine],
      [own!, other],
      [own!, undefined],
      [myRepair!, mine],
      [legacyOwn!, mine],
      [ownerless!, mine],
      [ownerless!, undefined],
    ] as const)
      await expect(answer(questionId, memberPartyId)).rejects.toMatchObject({
        reason: "JOB_NOT_FOUND",
      });
    expect(await snapshot(all)).toEqual(before);

    await answer(own!, mine);
    await answer(shared!, mine);
    expect((await snapshot(all)).map(({ status }) => status)).toEqual([
      "dismissed",
      "dismissed",
      "open",
      "open",
      "open",
      "open",
    ]);
  });

  it("maps only the answered or selected statement rows when the account answer is standing", async () => {
    const { mine } = await members();
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Unmapped Card",
      identity: { kind: "credit_card", network: "visa" },
    });
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "syn-scope.json",
          fingerprint: "syn-scope",
          dateKind: "posted",
          rowCountDeclared: 4,
          notes: null,
        },
        rows: [1, 2, 3, 4].map((rowPosition) => ({
          rowPosition,
          providerTransactionId: `mon-scope-${rowPosition}`,
          providerAccountId: "syn-scope-account",
          accountDescriptor: "Synthetic Unmapped (...4321)",
          statementDate: `2026-11-0${rowPosition}`,
          providerAmount: -10 * rowPosition,
          merchant: `Synthetic Scope ${rowPosition}`,
          rawDescription: `SYN SCOPE ${rowPosition}`,
          sourceCategory: "Uncategorized",
          providerStatus: "posted",
          providerNotes: null,
          providerData: {
            transaction: {
              id: `mon-scope-${rowPosition}`,
              account_id: "syn-scope-account",
            },
            account: { id: "syn-scope-account" },
          },
        })),
      }),
      ctx.actor,
    );
    const events = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        eq(sourceTransactionRecord.providerAccountId, "syn-scope-account"),
      );
    for (const event of events.filter(({ id, eventId }) => id === eventId))
      expect(
        await reconcileBankTransaction(ctx.db, event.currentObservationId!, {
          actor: ctx.actor,
        }),
      ).toMatchObject({ kind: "needs_account" });

    const open = await readNeedsYouQuestions(ctx.db, { memberPartyId: mine });
    expect(open.groups).toMatchObject([{ count: 4 }]);
    const clusterKey = open.groups[0]!.clusterKey;
    const { items } = await readNeedsYouQuestions(ctx.db, {
      memberPartyId: mine,
      clusterKey,
    });
    const [single, first, second, unselected] = items.map(({ id }) => id);
    const actionId = `map_account:${account.entityId}`;
    const statements = () =>
      getDb(ctx.db)
        .select({
          id: sourceTransactionRecord.id,
          accountId: sourceTransactionRecord.accountId,
          updatedAt: sourceTransactionRecord.updatedAt,
        })
        .from(sourceTransactionRecord)
        .where(
          eq(sourceTransactionRecord.providerAccountId, "syn-scope-account"),
        )
        .orderBy(asc(sourceTransactionRecord.id));

    // One answer saves the alias but settles no other question or record.
    const others = [first!, second!, unselected!];
    const waiting = await snapshot(others);
    expect(waiting[0]?.actions[0]?.payload.standing).toBe(true);
    const [asked] = await snapshot([single!]);
    const [askedRecord] = await getDb(ctx.db)
      .select({ eventId: sourceTransactionRecord.eventId })
      .from(sourceTransactionRecord)
      .where(
        inArray(sourceTransactionRecord.id, [
          asked!.primaryEntityId as (typeof events)[number]["id"],
        ]),
      );
    const answered = new Set<string>([
      asked!.primaryEntityId,
      askedRecord!.eventId,
    ]);
    const untouched = async () =>
      (await statements()).filter(({ id }) => !answered.has(id));
    const recordsBefore = await untouched();
    expect(recordsBefore.length).toBeGreaterThanOrEqual(3);
    await answerNeedsYouQuestion(
      ctx.db,
      ctx.actor,
      { questionId: single!, actionId },
      { memberPartyId: mine },
    );
    expect(await snapshot([single!])).toMatchObject([{ status: "answered" }]);
    expect(await snapshot(others)).toEqual(waiting);
    expect(await untouched()).toEqual(recordsBefore);
    expect(
      (
        await getDb(ctx.db)
          .select({ aliases: financialAccount.sourceAliases })
          .from(financialAccount)
          .where(eq(financialAccount.id, account.entityId))
      )[0]?.aliases,
    ).toMatchObject([{ alias: "Synthetic Unmapped (...4321)" }]);

    const before = await snapshot([unselected!]);
    expect(
      await answerNeedsYouCluster(
        ctx.db,
        ctx.actor,
        { memberPartyId: mine },
        { clusterKey, actionId, questionIds: [first!, second!] },
      ),
    ).toMatchObject({ applied: 2, skipped: 0, remaining: 1 });
    expect(await snapshot([unselected!])).toEqual(before);
  });

  it("reads pre-existing questions with retired action kinds or extra aiSuggestion keys", async () => {
    const mine = (
      await createRepoEntity(ctx, "ledgerParty", {
        name: "Synthetic legacy reader",
        kind: "member",
      })
    ).entityId;

    await seed([
      {
        clusterKey: "synthetic-legacy",
        prompt: "Legacy question with retired fields",
        actions: [
          {
            id: "retired-action",
            label: "Retired",
            kind: "retired_legacy_kind" as never,
            payload: {},
          },
          DISMISS,
        ],
        metadata: {
          aiSuggestion: {
            actionId: "dismiss",
            confidence: 0.9,
            rationale: "Stored before schema contraction.",
            retiredExtra: { label: "old payload" },
          },
        },
      },
    ]);

    const list = await readNeedsYouQuestions(ctx.db, {
      memberPartyId: mine,
      clusterKey: "synthetic-legacy",
    });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({
      prompt: "Legacy question with retired fields",
      actions: [
        { id: "dismiss", kind: "dismiss", label: "Dismiss", standing: false },
      ],
      aiSuggestion: {
        actionId: "dismiss",
        confidence: 0.9,
        rationale: "Stored before schema contraction.",
      },
    });
  });
});

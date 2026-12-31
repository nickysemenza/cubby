/** Synthetic scope checks: what a Needs you read counts and an answer may touch. */
import type { ActorContext } from "@cubby/schemas/context";
import { runEntityId } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { and, asc, eq, inArray } from "drizzle-orm";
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
import { machineryHandlers } from "~/domains/work/server/operations/machinery.server";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  financialAccount,
  ledgerParty,
  purchase,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import {
  needsYouQuestion,
  openQuestionForMember,
} from "~/server/db/tables/needs-you";
import { buildOperatorBaseline } from "~/server/generic/entity-report/repo/operator-baseline";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { memberSessionAgent } from "~/server/lib/member-actor";
import { createTestRequestContext } from "~/server/testing/request-context";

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

  /** The production handlers, called as the signed-in member or a variant. */
  function machinery(overrides: Partial<ActorContext> = {}) {
    const base = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const request = {
      principal: systemPrincipal({
        ...base,
        actorContext: { ...base.actorContext, ...overrides },
      }),
      signal: new AbortController().signal,
      headers: new Headers(),
    };
    const { decide, decideCluster, needsYou } = machineryHandlers.operations;
    return {
      needsYou: (data: Parameters<typeof needsYou>[0]["data"]) =>
        needsYou({ data, request }),
      decide: (questionId: string, actionId: string) =>
        decide({ data: { questionId, actionId }, request }),
      decideCluster: (
        clusterKey: string,
        questionIds: string[],
        actionId = "dismiss",
      ) =>
        decideCluster({ data: { clusterKey, actionId, questionIds }, request }),
    };
  }

  /** Makes a seeded party the one the handlers sign in as. */
  const signInAs = (id: Awaited<ReturnType<typeof members>>["mine"]) =>
    getDb(ctx.db)
      .update(ledgerParty)
      .set({ userId: ctx.actor.userId })
      .where(eq(ledgerParty.id, id));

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
      // Another member's repair question is never answered for them.
      { memberPartyId: other, metadata: { repairAsk: { slot: "order" } } },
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

  it("shows a direct member the household's ordinary questions, anyone else shared and own, and no one a settled repair", async () => {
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

    for (const [memberPartyId, directMember, visible] of [
      [mine, false, [shared, own]],
      [other, false, [shared, hidden]],
      [mine, true, [shared, own, hidden]],
      [other, true, [shared, own, hidden]],
      [null, false, [shared]],
      [undefined, undefined, [shared]],
      // Acting directly opens nothing without a live member.
      [null, true, [shared]],
    ] as const) {
      const list = await readNeedsYouQuestions(ctx.db, {
        memberPartyId,
        directMember,
        clusterKey: "synthetic",
      });
      expect(new Set(list.items.map(({ id }) => id))).toEqual(new Set(visible));
      // MCP events and operator reports never include repair questions.
      const ordinary = await getDb(ctx.db)
        .select({ id: needsYouQuestion.id })
        .from(needsYouQuestion)
        .where(openQuestionForMember(memberPartyId, undefined, directMember));
      expect(new Set(ordinary.map(({ id }) => id))).toEqual(new Set(visible));
      const alertCount = visible.some((id) => id === hidden) ? 1 : 0;
      expect(list).toMatchObject({ totalCount: visible.length, alertCount });
      expect(
        await countOpenNeedsYouQuestions(
          ctx.db,
          memberPartyId,
          null,
          directMember,
        ),
      ).toMatchObject({ totalCount: visible.length, alertCount });
      expect(
        new Set(
          (
            await readNeedsYouForRecord(ctx.db, {
              entity: FINANCE.primaryEntity,
              entityId: record,
              memberPartyId,
              directMember,
            })
          ).map(({ id }) => id),
        ),
      ).toEqual(new Set(visible));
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

    await answer(own!, other);
    await answer(shared!, mine);
    await answer(hidden!, mine);
    const after = await snapshot(all);
    expect(after[1]).toMatchObject({
      answeredActionId: "dismiss",
      answeredByUserId: ctx.actor.userId,
    });
    expect(after.map(({ status }) => status)).toEqual([
      "dismissed",
      "dismissed",
      "dismissed",
      "open",
      "open",
      "open",
    ]);
  });

  it("lets a direct member see and answer another member's questions as themselves", async () => {
    const { mine, other } = await members();
    await signInAs(mine);
    const q = getDb(ctx.db);
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Seller",
    });
    const [first, second] = await Promise.all(
      ["2026-03-01", "2026-03-02"].map((date) =>
        createRepoEntity(ctx, "purchase", {
          vendorId: seller.output.id,
          date,
          defaultTrade: "other",
        }),
      ),
    );
    const about = {
      memberPartyId: other,
      primaryEntity: "purchase",
      primaryEntityId: first!.entityId,
      primaryShortcode: first!.output.id,
    };
    const buyer = {
      id: "purchaser:other",
      label: "Synthetic Other",
      kind: "set_purchaser" as const,
      payload: { partyId: other },
    };
    const distinct = {
      ...about,
      kind: "duplicate_or_conflict" as const,
      secondaryEntity: "purchase",
      secondaryEntityId: second!.entityId,
      secondaryShortcode: second!.output.id,
      actions: [
        {
          id: "distinct",
          label: "Keep separate",
          kind: "keep_distinct" as const,
          payload: {},
        },
        DISMISS,
      ],
    };
    const purchaser = {
      ...about,
      kind: "ambiguous_purchaser" as const,
      actions: [buyer],
    };
    const [duplicate, triage, buyers, ...bulk] = await seed([
      distinct,
      { ...about, kind: "triage_decision" },
      purchaser,
      { ...distinct, clusterKey: "bulk-duplicate" },
      { ...about, clusterKey: "bulk-triage" },
      { ...purchaser, clusterKey: "bulk-purchaser" },
      { ...about, kind: "unmapped_account", clusterKey: "bulk-account" },
      { ...about, kind: "world_anomaly", clusterKey: "bulk-anomaly" },
    ]);

    const direct = machinery();
    const listed = await direct.needsYou({ clusterKey: "synthetic" });
    if (!listed.ok) throw new Error("Expected the household's questions");
    expect(listed.data.items.map(({ id }) => id)).toEqual([
      duplicate,
      triage,
      buyers,
    ]);
    expect(listed.data).toMatchObject({ clusterCount: 6 });

    for (const [id, actionId] of [
      [duplicate!, "distinct"],
      [triage!, "dismiss"],
      [buyers!, buyer.id],
    ] as const)
      expect(await direct.decide(id, actionId)).toMatchObject({ ok: true });
    for (const [index, [clusterKey, actionId]] of (
      [
        ["bulk-duplicate", "distinct"],
        ["bulk-triage", "dismiss"],
        ["bulk-purchaser", buyer.id],
        ["bulk-account", "dismiss"],
        ["bulk-anomaly", "dismiss"],
      ] as const
    ).entries())
      expect(
        await direct.decideCluster(clusterKey, [bulk[index]!], actionId),
      ).toMatchObject({
        ok: true,
        data: { applied: 1, skipped: 0, remaining: 0 },
      });

    // Every closed row names who answered, not whose question it was.
    for (const row of await snapshot([duplicate!, triage!, buyers!, ...bulk]))
      expect(row).toMatchObject({
        status: expect.stringMatching(/^(answered|dismissed)$/),
        memberPartyId: other,
        answeredByUserId: ctx.actor.userId,
      });
    expect(
      await q
        .select({ purchaser: purchase.purchaserOverrideId })
        .from(purchase)
        .where(eq(purchase.id, first!.entityId)),
    ).toEqual([{ purchaser: other }]);
    const audits = await q
      .select({ userId: auditLog.userId, changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityId, first!.entityId),
          eq(auditLog.action, "update"),
        ),
      );
    expect(audits.map(({ changes }) => Object.keys(changes ?? {}))).toEqual(
      expect.arrayContaining([["distinctFrom"], ["purchaserOverrideId"]]),
    );
    expect(new Set(audits.map(({ userId }) => userId))).toEqual(
      new Set([ctx.actor.userId]),
    );
    expect(
      await q
        .select({ actorId: decision.actorId })
        .from(decision)
        .where(eq(decision.kind, "distinct")),
    ).toEqual([{ actorId: ctx.actor.userId }, { actorId: ctx.actor.userId }]);
  });

  it("keeps an open repair question with the member whose browser it uses", async () => {
    const { mine, other } = await members();
    await signInAs(mine);
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Repair Seller",
    });
    const bought = await createRepoEntity(ctx, "purchase", {
      vendorId: seller.output.id,
      date: "2026-03-01",
      defaultTrade: "other",
    });
    await getDb(ctx.db)
      .update(purchase)
      .set({ purchaserOverrideId: other })
      .where(eq(purchase.id, bought.entityId));
    const [repair] = await seed([
      {
        memberPartyId: other,
        clusterKey: "repair",
        primaryEntity: "purchase",
        primaryEntityId: bought.entityId,
        primaryShortcode: bought.output.id,
        metadata: {
          repairAsk: {
            slot: "order",
            order: {
              orderKey: "synthetic-1",
              orderId: "synthetic-1",
              url: "https://shop.example/orders/synthetic-1",
              saved: null,
              had: null,
            },
          },
        },
      },
    ]);
    const before = await snapshot([repair!]);

    const ids = async (memberPartyId: string) =>
      (
        await readNeedsYouQuestions(ctx.db, {
          memberPartyId,
          directMember: true,
          clusterKey: "repair",
        })
      ).items.map(({ id }) => id);
    expect(await ids(other)).toEqual([repair]);
    expect(await ids(mine)).toEqual([]);

    const direct = machinery();
    expect(await direct.needsYou({ questionId: repair! })).toMatchObject({
      ok: true,
      data: { totalCount: 0, items: [] },
    });
    expect(await direct.decide(repair!, "dismiss")).toMatchObject({
      ok: false,
      error: { reason: "JOB_NOT_FOUND" },
    });
    expect(await direct.decideCluster("repair", [repair!])).toMatchObject({
      ok: false,
      error: { reason: "CONSTRAINT_VIOLATION" },
    });
    expect(await snapshot([repair!])).toEqual(before);
  });

  it("lists a record's questions in its operator report as the record itself does, compared candidates included", async () => {
    const { mine, other } = await members();
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Compared Seller",
    });
    const bought = await createRepoEntity(ctx, "purchase", {
      vendorId: seller.output.id,
      date: "2026-03-01",
      defaultTrade: "other",
    });
    const primary = {
      primaryEntity: "purchase",
      primaryEntityId: bought.entityId,
      primaryShortcode: bought.output.id,
    };
    const compared = {
      primaryEntity: "purchase",
      primaryShortcode: "PUR-TST2",
      kind: "duplicate_or_conflict" as const,
      metadata: {
        candidates: [
          {
            entity: "purchase",
            id: bought.entityId,
            shortcode: bought.output.id,
          },
        ],
      },
    };
    const [shared, own, theirs, candidate, theirCandidate] = await seed([
      primary,
      { ...primary, memberPartyId: mine },
      { ...primary, memberPartyId: other },
      compared,
      { ...compared, memberPartyId: other },
      // Its member's alone, so no operator report shows it.
      { ...primary, memberPartyId: mine, metadata: { repairAsks: [] } },
      // Another record's candidates are not this record's.
      { ...compared, metadata: { candidates: [] } },
    ]);
    const everyone = [shared, candidate];
    const household = [...everyone, own, theirs, theirCandidate];

    for (const [viewer, directMember, visible] of [
      [mine, true, household],
      [other, true, household],
      [mine, false, everyone],
      [null, false, everyone],
    ] as const) {
      const { blocks } = await buildOperatorBaseline(
        ctx.db,
        "purchase",
        bought.output.id,
        Date.now(),
        viewer,
        directMember,
      );
      const needs = blocks.find(
        (block) => block.kind === "records" && block.key === "operator:needs",
      );
      expect(
        new Set(
          needs?.kind === "records" ? needs.rows.map(({ key }) => key) : [],
        ),
      ).toEqual(new Set(visible.map((id) => `need:${id}`)));
      const onRecord = await readNeedsYouForRecord(ctx.db, {
        entity: "purchase",
        entityId: bought.entityId,
        memberPartyId: directMember ? viewer : null,
        directMember,
      });
      expect(new Set(onRecord.map(({ id }) => id))).toEqual(new Set(visible));
    }
  });

  it("refuses answers from anyone but a member acting directly, and shows them only shared questions", async () => {
    const { mine, other } = await members();
    const all = await seed([
      {},
      { memberPartyId: mine },
      { memberPartyId: other },
    ]);
    const before = await snapshot(all);
    const refuses = async (caller: ReturnType<typeof machinery>) => {
      for (const response of [
        await caller.decide(all[0]!, "dismiss"),
        await caller.decideCluster("synthetic", all),
      ])
        expect(response).toMatchObject({
          ok: false,
          error: { reason: "HOUSEHOLD_MEMBER_REQUIRED" },
        });
      expect(await caller.needsYou({ clusterKey: "synthetic" })).toMatchObject({
        ok: true,
        data: { totalCount: 1, items: [{ id: all[0] }] },
      });
    };

    // Signed in, but no live member party.
    await refuses(machinery());
    await signInAs(mine);
    for (const overrides of [
      { channel: "system" },
      { runId: runEntityId.parse(crypto.randomUUID()) },
      { generation: "synthetic-generation" },
      { agentId: "pi:synthetic" },
      { agentId: "member-pi:synthetic" },
      {
        channel: "mcp",
        agentId: memberSessionAgent("client-a"),
        oauthClientId: "client-b",
      },
    ] satisfies Partial<ActorContext>[])
      await refuses(machinery(overrides));
    expect(await snapshot(all)).toEqual(before);

    // The member's own connected agent acts as the member.
    const connected = machinery({
      channel: "mcp",
      agentId: memberSessionAgent("client-a"),
      oauthClientId: "client-a",
    });
    expect(await connected.decideCluster("synthetic", all)).toMatchObject({
      ok: true,
      data: { applied: 3, skipped: 0, remaining: 0 },
    });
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

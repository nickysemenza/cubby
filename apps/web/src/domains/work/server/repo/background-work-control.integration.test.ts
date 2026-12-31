import { buildActorContext } from "@cubby/schemas/context";
import { userId } from "@cubby/schemas/identifiers";
import {
  AGENT_AUTHORIZATION_REQUIRED,
  AGENT_AUTHORIZATION_WAIT,
  coordinatorModelFor,
} from "@cubby/schemas/import-run-agent";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

import { householdDateTime } from "~/lib/household-date";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { user } from "~/server/db/auth.schema";
import { createDatabase } from "~/server/db/database-runtime";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run as runTable, runOperation } from "~/server/db/schema";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { memberSessionAgent } from "~/server/lib/member-actor";
import { executeOperation } from "~/server/operation-runtime/operation.server";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";
import { createTestRequestContext } from "~/server/testing/request-context";
import { parseBackgroundJobMessage } from "~/server/worker/background-jobs";

import { runBackgroundWorkNow } from "./background-work-control";
import {
  readBackgroundWork,
  readBackgroundWorkSnapshot,
} from "./background-work-read";

describe("cross-member Background Work control", () => {
  const ctx = withTestDb();
  const queueSend = vi.fn(async (_message: unknown) => {});

  beforeEach(() => {
    queueSend.mockClear();
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: { send: queueSend },
      }),
    );
  });
  afterEach(() => setCfEnv(undefined));

  const setupHousehold = async () => {
    const viewerParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic viewing member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const ownerId = userId.parse(crypto.randomUUID());
    await getDb(ctx.db).insert(user).values({
      id: ownerId,
      name: "Synthetic owning member",
      email: "owner@example.test",
    });
    const ownerParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic owning member",
      kind: "member",
      userId: ownerId,
    });
    const ownerActor = buildActorContext(ownerId, "web");
    return {
      viewerParty,
      owner: { userId: ownerId, party: ownerParty, actor: ownerActor },
    };
  };

  const insertRun = async (
    owner: Awaited<ReturnType<typeof setupHousehold>>["owner"],
    overrides: {
      purpose: "mail_import" | "purchase_repair" | "shop_sync";
      status: "running" | "paused" | "paused_auth" | "paused_offline";
      routine?: boolean;
      failureCode?: string | null;
      progress?: {
        memberRequestedAt?: string;
        deferredUntil?: string;
        waitingUntil?: string;
      };
    },
  ) =>
    insertWithShortcode(ctx.db, "run", {
      ledgerPartyId: owner.party.id,
      actorUserId: owner.userId,
      actorName: "Synthetic owning member",
      actorEmail: "owner@example.test",
      actorLedgerPartyShortcode: owner.party.shortcode,
      actorLedgerPartyName: owner.party.name,
      actorLedgerPartyKind: owner.party.kind,
      trigger: "scheduled",
      purpose: overrides.purpose,
      coordinatorModel:
        overrides.purpose === "shop_sync"
          ? null
          : coordinatorModelFor(overrides.purpose),
      status: overrides.status,
      routine: overrides.routine ?? false,
      failureCode: overrides.failureCode ?? null,
      progress: overrides.progress ? fromPartial(overrides.progress) : null,
    });

  it("lets a direct household member trigger Run now on another member's routine Run held for quiet hours", async () => {
    const { owner } = await setupHousehold();
    const run = await insertRun(owner, {
      purpose: "mail_import",
      status: "running",
      routine: true,
    });
    const quietNow = householdDateTime("2026-12-08", 23 * 60 + 30);

    // Stub system clock so runBackgroundWorkNow's internal readBackgroundWork observes quiet hours too.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(quietNow);
    try {
      const siblingView = await readBackgroundWork(
        ctx.db,
        ctx.actor,
        {},
        quietNow,
      );
      const item = siblingView.items.find(
        (entry) => entry.run?.id === run.shortcode,
      );
      expect(item).toMatchObject({
        kind: "run",
        producer: "mail_import",
        state: "waiting",
        reason: "Waiting for quiet hours to end",
        canRunNow: true,
      });

      queueSend.mockClear();
      const result = await runBackgroundWorkNow(ctx.db, ctx.actor, item!.id);
      expect(result).toEqual({ started: true });
      expect(queueSend).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "run_step",
          runId: run.id,
          purpose: "mail_import",
          reason: "member_run_now",
        }),
        undefined,
      );

      // A direct member acting via a connected MCP agent shares the same permission (ADR 0044).
      queueSend.mockClear();
      const connectedAgent = buildActorContext(ctx.actor.userId, "mcp", {
        oauthClientId: "synthetic-client",
        agentId: memberSessionAgent("synthetic-client"),
      });
      // Already promoted, so it runs as member work and is not promoted twice.
      expect(
        await runBackgroundWorkNow(ctx.db, connectedAgent, item!.id),
      ).toEqual({ started: false });
      expect(queueSend).not.toHaveBeenCalled();
      const next = await insertRun(owner, {
        purpose: "mail_import",
        status: "running",
        routine: true,
      });
      const after = await readBackgroundWork(ctx.db, connectedAgent, {});
      const nextItem = after.items.find(
        (entry) => entry.run?.id === next.shortcode,
      );
      queueSend.mockClear();
      expect(
        await runBackgroundWorkNow(ctx.db, connectedAgent, nextItem!.id),
      ).toEqual({ started: true });
      expect(queueSend).toHaveBeenCalledTimes(1);

      // The promotion lasts on the Run, which still belongs to its owner.
      const [promoted] = await getDb(ctx.db)
        .select()
        .from(runTable)
        .where(eq(runTable.id, run.id));
      expect(promoted).toMatchObject({
        actorUserId: owner.userId,
        ledgerPartyId: owner.party.id,
        routine: true,
        progress: { memberRequestedAt: expect.any(String) },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a promoted Run as active overnight, and what a deferred Run waits for", async () => {
    const { owner } = await setupHousehold();
    const night = householdDateTime("2026-12-08", 23 * 60 + 30);
    const noon = householdDateTime("2026-12-08", 12 * 60);
    const quietEnd = householdDateTime("2026-12-09", 7 * 60).toISOString();
    const at = (from: Date, minutes: number) =>
      new Date(from.getTime() + minutes * 60_000).toISOString();
    const memberRequestedAt = at(noon, -5);
    const QUIET = "Waiting for quiet hours to end";
    const RETRY = "Waiting to retry";
    const active = {
      state: "active",
      reason: "In progress",
      workClass: "immediate",
      canRunNow: false,
      eligibleAt: null,
    };
    const waiting = (
      reason: string,
      eligibleAt: string,
      workClass = "immediate",
      canRunNow = false,
    ) => ({ state: "waiting", reason, workClass, canRunNow, eligibleAt });

    const cases = [
      [night, { memberRequestedAt }, active],
      // A deferral already past holds nothing.
      [night, { memberRequestedAt, deferredUntil: at(night, -1) }, active],
      [night, { memberRequestedAt, deferredUntil: "not a time" }, active],
      [
        night,
        { memberRequestedAt, deferredUntil: at(night, 10) },
        waiting(RETRY, at(night, 10)),
      ],
      // A full pool overnight holds a member's Run until morning too.
      [
        night,
        { memberRequestedAt, deferredUntil: quietEnd },
        waiting(QUIET, quietEnd),
      ],
      [
        noon,
        { memberRequestedAt, deferredUntil: at(noon, 10) },
        waiting(RETRY, at(noon, 10)),
      ],
      [night, {}, waiting(QUIET, quietEnd, "routine", true)],
      [
        night,
        { deferredUntil: quietEnd },
        waiting(QUIET, quietEnd, "routine", true),
      ],
      // The queue counts whole seconds, so the two rarely match exactly.
      [
        night,
        { deferredUntil: at(new Date(quietEnd), 0.5) },
        waiting(QUIET, at(new Date(quietEnd), 0.5), "routine", true),
      ],
      [
        night,
        { deferredUntil: at(night, 10) },
        waiting(RETRY, at(night, 10), "routine"),
      ],
      [
        noon,
        { deferredUntil: at(noon, 10) },
        waiting(RETRY, at(noon, 10), "routine"),
      ],
      // Of two waits the later one counts.
      [
        noon,
        { deferredUntil: at(noon, 10), waitingUntil: at(noon, 30) },
        waiting("Paused until eligible", at(noon, 30), "routine"),
      ],
      [
        noon,
        { deferredUntil: at(noon, 30), waitingUntil: at(noon, 10) },
        waiting(RETRY, at(noon, 30), "routine"),
      ],
    ] as const;
    for (const [now, progress, expected] of cases) {
      const run = await insertRun(owner, {
        purpose: "mail_import",
        status: "running",
        routine: true,
        progress,
      });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      try {
        const view = await readBackgroundWork(ctx.db, ctx.actor, {});
        const item = view.items.find(
          (entry) => entry.run?.id === run.shortcode,
        );
        const { started } = await runBackgroundWorkNow(
          ctx.db,
          ctx.actor,
          item!.id,
        );
        // `progress` names the failing case.
        expect({ progress, item, started }).toMatchObject({
          progress,
          item: expected,
          started: expected.canRunNow,
        });
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("names what a routine Run waits on overnight when that is not quiet hours", async () => {
    const { owner } = await setupHousehold();
    const night = householdDateTime("2026-12-08", 23 * 60 + 30);
    const quietEndDate = householdDateTime("2026-12-09", 7 * 60);
    const quietEnd = quietEndDate.toISOString();
    const pastQuiet = new Date(
      quietEndDate.getTime() + 30 * 60_000,
    ).toISOString();
    const beforeQuietEnds = new Date(night.getTime() + 600_000).toISOString();
    const SIGN_IN = AGENT_AUTHORIZATION_WAIT;
    const OFFLINE = "Waiting for its device to come online";
    const mail = "mail_import" as const;
    const cases = [
      [
        {
          purpose: mail,
          status: "paused_auth",
          failureCode: AGENT_AUTHORIZATION_REQUIRED,
        },
        { reason: SIGN_IN, eligibleAt: null },
      ],
      [
        {
          purpose: mail,
          status: "paused_auth",
          failureCode: AGENT_AUTHORIZATION_REQUIRED,
          progress: { deferredUntil: quietEnd },
        },
        { reason: SIGN_IN, eligibleAt: quietEnd },
      ],
      [
        { purpose: mail, status: "paused_offline" },
        { reason: OFFLINE, eligibleAt: null },
      ],
      [
        {
          purpose: mail,
          status: "paused",
          failureCode: "synthetic_blocker",
          progress: { deferredUntil: quietEnd },
        },
        { reason: "Waiting for synthetic blocker", eligibleAt: quietEnd },
      ],
      [
        {
          purpose: "shop_sync",
          status: "running",
          progress: { waitingUntil: pastQuiet },
        },
        {
          reason: "Waiting for Shop to become eligible",
          eligibleAt: pastQuiet,
        },
      ],
      [
        {
          purpose: mail,
          status: "running",
          progress: { waitingUntil: pastQuiet },
        },
        { reason: "Paused until eligible", eligibleAt: pastQuiet },
      ],
      // Eligible before morning, so quiet hours are what holds it.
      [
        {
          purpose: mail,
          status: "running",
          progress: { waitingUntil: beforeQuietEnds },
        },
        { reason: "Waiting for quiet hours to end", eligibleAt: quietEnd },
      ],
    ] as const;
    for (const [overrides, expected] of cases) {
      const run = await insertRun(owner, { ...overrides, routine: true });
      const view = await readBackgroundWork(ctx.db, owner.actor, {}, night);
      const item = view.items.find((entry) => entry.run?.id === run.shortcode);
      // `overrides` names the failing case.
      expect({ overrides, item }).toMatchObject({
        overrides,
        item: { ...expected, state: "waiting", canRunNow: false },
      });
    }
  });

  it("refuses Run now and keeps a wait recorded after the eligibility read", async () => {
    const { owner } = await setupHousehold();
    const night = householdDateTime("2026-12-08", 23 * 60 + 30);
    const later = new Date(night.getTime() + 600_000).toISOString();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(night);
    try {
      for (const wait of [{ deferredUntil: later }, { waitingUntil: later }]) {
        const run = await insertRun(owner, {
          purpose: "mail_import",
          status: "running",
          routine: true,
        });
        const view = await readBackgroundWork(ctx.db, ctx.actor, {});
        const item = view.items.find(
          (entry) => entry.run?.id === run.shortcode,
        );
        expect(item?.canRunNow).toBe(true);
        const progressNow = async () =>
          (
            await getDb(ctx.db)
              .select({ progress: runTable.progress })
              .from(runTable)
              .where(eq(runTable.id, run.id))
          )[0]?.progress;

        // The step holds the row while Run now reads the Run as eligible and
        // reaches its update, then commits the new wait.
        const { loser } = await raceUniqueInsert(ctx, {
          winner: ({ releaseSignal, markWinnerReady }) =>
            withTransactionDatabase(ctx.db, async (tx) => {
              await getDb(tx)
                .update(runTable)
                .set({ progress: fromPartial(wait) })
                .where(eq(runTable.id, run.id));
              markWinnerReady();
              await releaseSignal;
            }),
          loser: () => runBackgroundWorkNow(ctx.db, ctx.actor, item!.id),
        });
        expect(loser).toEqual({ started: false });
        expect(await progressNow()).toEqual(wait);

        // Pressing it again meets the saved wait and leaves it alone too.
        expect(await runBackgroundWorkNow(ctx.db, ctx.actor, item!.id)).toEqual(
          { started: false },
        );
        expect(await progressNow()).toEqual(wait);
      }
      expect(queueSend).not.toHaveBeenCalledWith(
        expect.objectContaining({ kind: "run_step" }),
        undefined,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a sign-in prompt over the next check of the same Run", async () => {
    const { owner } = await setupHousehold();
    const noon = householdDateTime("2026-12-08", 12 * 60);
    const run = await insertRun(owner, {
      purpose: "mail_import",
      status: "paused_auth",
      failureCode: AGENT_AUTHORIZATION_REQUIRED,
      progress: {
        deferredUntil: new Date(noon.getTime() + 600_000).toISOString(),
      },
    });
    const view = await readBackgroundWork(ctx.db, owner.actor, {}, noon);
    expect(
      view.items.find((entry) => entry.run?.id === run.shortcode),
    ).toMatchObject({
      state: "waiting",
      reason: AGENT_AUTHORIZATION_WAIT,
      canRunNow: false,
    });
  });

  it("wakes a promoted Run only after its operation receipt commits", async () => {
    const { owner } = await setupHousehold();
    const run = await insertRun(owner, {
      purpose: "mail_import",
      status: "running",
      routine: true,
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(householdDateTime("2026-12-08", 23 * 60 + 30));
    try {
      const view = await readBackgroundWork(ctx.db, ctx.actor, {});
      const item = view.items.find((entry) => entry.run?.id === run.shortcode);
      // What a consumer on another connection reads as each step arrives.
      const seen: unknown[] = [];
      queueSend.mockImplementation(async (message) => {
        if (parseBackgroundJobMessage(message)?.kind !== "run_step") return;
        const [row] = await getDb(ctx.db)
          .select({ progress: runTable.progress })
          .from(runTable)
          .where(eq(runTable.id, run.id));
        const receipts = await getDb(ctx.db)
          .select({ state: runOperation.state })
          .from(runOperation);
        seen.push({ progress: row?.progress, receipts });
      });
      const context = requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      const runNow = () =>
        executeOperation({
          operation: "machinery.runNow",
          type: "mutation",
          input: { itemId: item!.id },
          inputSchema: z.object({ itemId: z.string() }),
          outputSchema: z.object({ started: z.boolean() }),
          request: {
            headers: new Headers({ "idempotency-key": "synthetic-run-now" }),
            signal: new AbortController().signal,
            principal: systemPrincipal(context, {
              channel: "browser",
              credential: "cookie",
            }),
          },
          run: (selected, input) =>
            runBackgroundWorkNow(
              selected.db,
              selected.actorContext,
              input.itemId,
            ),
        });
      expect(await runNow()).toMatchObject({
        ok: true,
        data: { started: true },
      });
      const committed = {
        progress: { memberRequestedAt: expect.any(String) },
        receipts: [{ state: "completed" }],
      };
      expect(seen).toEqual([committed]);

      // A replay answers from the receipt and sends nothing.
      expect(await runNow()).toMatchObject({
        ok: true,
        data: { started: true },
      });
      expect(seen).toHaveLength(1);
    } finally {
      queueSend.mockReset();
      vi.useRealTimers();
    }
  });

  it("sends no wake when the promotion rolls back", async () => {
    const { owner } = await setupHousehold();
    const run = await insertRun(owner, {
      purpose: "mail_import",
      status: "running",
      routine: true,
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(householdDateTime("2026-12-08", 23 * 60 + 30));
    try {
      const view = await readBackgroundWork(ctx.db, ctx.actor, {});
      const item = view.items.find((entry) => entry.run?.id === run.shortcode);
      queueSend.mockClear();
      await expect(
        withTransactionDatabase(ctx.db, async (tx) => {
          await runBackgroundWorkNow(tx, ctx.actor, item!.id);
          throw new Error("Synthetic receipt failure");
        }),
      ).rejects.toThrow("Synthetic receipt failure");
      expect(queueSend).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the Authorize agent OAuth prompt owner-only so a sibling never sees the wrong sign-in message", async () => {
    const { owner } = await setupHousehold();
    const run = await insertRun(owner, {
      purpose: "mail_import",
      status: "paused_auth",
      failureCode: AGENT_AUTHORIZATION_REQUIRED,
    });
    const daytimeNow = householdDateTime("2026-12-08", 12 * 60);

    const ownerView = await readBackgroundWork(
      ctx.db,
      owner.actor,
      {},
      daytimeNow,
    );
    expect(
      ownerView.items.find((entry) => entry.run?.id === run.shortcode),
    ).toMatchObject({
      reason: AGENT_AUTHORIZATION_WAIT,
      canRunNow: false,
    });

    const siblingView = await readBackgroundWork(
      ctx.db,
      ctx.actor,
      {},
      daytimeNow,
    );
    expect(
      siblingView.items.find((entry) => entry.run?.id === run.shortcode),
    ).toMatchObject({
      reason: "Waiting for sign-in to be renewed",
      canRunNow: false,
    });
    expect(
      siblingView.groups.some(
        (group) => group.reason === AGENT_AUTHORIZATION_WAIT,
      ),
    ).toBe(false);
  });

  it("refuses cross-member Run now for owner-only purposes, delegated agents, and non-members", async () => {
    const { owner } = await setupHousehold();
    const mailRun = await insertRun(owner, {
      purpose: "mail_import",
      status: "running",
      routine: true,
    });
    const repairRun = await insertRun(owner, {
      purpose: "purchase_repair",
      status: "running",
      routine: true,
    });
    const quietNow = householdDateTime("2026-12-08", 23 * 60 + 30);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(quietNow);
    try {
      const ownerView = await readBackgroundWork(
        ctx.db,
        owner.actor,
        {},
        quietNow,
      );
      const mailItem = ownerView.items.find(
        (entry) => entry.run?.id === mailRun.shortcode,
      );
      const repairItem = ownerView.items.find(
        (entry) => entry.run?.id === repairRun.shortcode,
      );
      expect(mailItem?.canRunNow).toBe(true);
      expect(repairItem?.canRunNow).toBe(true);

      // Owner-only purchase_repair stays private to its owner.
      queueSend.mockClear();
      const siblingView = await readBackgroundWork(
        ctx.db,
        ctx.actor,
        {},
        quietNow,
      );
      expect(
        siblingView.items.find(
          (entry) => entry.run?.id === repairRun.shortcode,
        ),
      ).toBeUndefined();
      expect(
        await runBackgroundWorkNow(ctx.db, ctx.actor, repairItem!.id),
      ).toEqual({ started: false });

      // A Cubby agent (not a direct member) cannot trigger another member's Run now.
      const cubbyAgent = buildActorContext(ctx.actor.userId, "mcp", {
        agentId: "pi:synthetic-run:model",
      });
      expect(
        await runBackgroundWorkNow(ctx.db, cubbyAgent, mailItem!.id),
      ).toEqual({ started: false });

      // A user without a live member LedgerParty cannot trigger another member's Run now.
      const outsiderId = userId.parse(crypto.randomUUID());
      await getDb(ctx.db).insert(user).values({
        id: outsiderId,
        name: "Synthetic outsider",
        email: "outsider@example.test",
      });
      const outsider = buildActorContext(outsiderId, "web");
      expect(
        await runBackgroundWorkNow(ctx.db, outsider, mailItem!.id),
      ).toEqual({ started: false });
      expect(queueSend).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes the retained night Background Work snapshot after Run now promotes a quiet-held Run", async () => {
    const { owner } = await setupHousehold();
    const freshness = new DatabaseFreshnessFake();
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: { send: queueSend },
        DB_FRESHNESS: freshness.namespace,
      }),
    );
    const day = householdDateTime("2026-12-08", 22 * 60 + 50);
    const night = householdDateTime("2026-12-08", 23 * 60 + 30);
    const throwingDb = createDatabase(() => {
      throw new Error("Night snapshot read must not touch Postgres");
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const run = await insertRun(owner, {
        purpose: "mail_import",
        status: "running",
        routine: true,
      });

      // Prime the retained copy during daytime.
      vi.setSystemTime(day);
      await readBackgroundWorkSnapshot(ctx.db, owner.actor, {}, day);

      // During quiet hours, the retained copy projects the Run as waiting with Run now available.
      vi.setSystemTime(night);
      const before = await readBackgroundWorkSnapshot(
        throwingDb,
        owner.actor,
        {},
        night,
      );
      const beforeItem = before.items.find(
        (entry) => entry.run?.id === run.shortcode,
      );
      expect(beforeItem).toMatchObject({
        state: "waiting",
        canRunNow: true,
      });
      expect(before.observedAt).toBe(day.toISOString());

      // Promote with Run now (Postgres is awake for the mutation).
      const promotedAt = new Date(night.getTime() + 60_000);
      vi.setSystemTime(promotedAt);
      expect(
        await runBackgroundWorkNow(ctx.db, owner.actor, beforeItem!.id),
      ).toEqual({ started: true });

      // The very next night snapshot read (zero Postgres) sees the promoted Run as active.
      const after = await readBackgroundWorkSnapshot(
        throwingDb,
        owner.actor,
        {},
        new Date(promotedAt.getTime() + 10_000),
      );
      const afterItem = after.items.find(
        (entry) => entry.run?.id === run.shortcode,
      );
      expect(afterItem).toMatchObject({
        state: "active",
        workClass: "immediate",
        canRunNow: false,
      });
      expect(after.observedAt).toBe(promotedAt.toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces null party ownership to false for Runs with no linked LedgerParty", async () => {
    const { owner } = await setupHousehold();
    const freshness = new DatabaseFreshnessFake();
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: { send: queueSend },
        DB_FRESHNESS: freshness.namespace,
      }),
    );
    const day = householdDateTime("2026-12-08", 12 * 60);
    // Household-controlled Run with ledgerPartyId: null owned by another user so
    // `actorUserId IN (system, viewer) OR party.userId = viewer` would yield `false OR NULL`
    // without SQL coalesce.
    const unlinkedRun = await insertWithShortcode(ctx.db, "run", {
      ledgerPartyId: null,
      actorUserId: owner.userId,
      actorName: "Synthetic owning member",
      actorEmail: "owner@example.test",
      actorLedgerPartyShortcode: null,
      actorLedgerPartyName: null,
      actorLedgerPartyKind: null,
      trigger: "scheduled",
      purpose: "shop_sync",
      coordinatorModel: null,
      status: "paused_auth",
      failureCode: AGENT_AUTHORIZATION_REQUIRED,
      routine: true,
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(day);
    try {
      const siblingView = await readBackgroundWorkSnapshot(
        ctx.db,
        ctx.actor,
        {},
        day,
      );
      const item = siblingView.items.find(
        (entry) => entry.run?.id === unlinkedRun.shortcode,
      );
      expect(item).toMatchObject({
        kind: "run",
        producer: "shop_sync",
        state: "waiting",
        // ownedByViewer coalesced to false -> non-owner sign-in text, never owner OAuth prompt.
        reason: "Waiting for sign-in to be renewed",
        canRunNow: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

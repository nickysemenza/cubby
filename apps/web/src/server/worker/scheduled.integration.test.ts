import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { fromPartial } from "@total-typescript/shoehorn";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { quietHoursEnd } from "~/lib/household-date";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv, withCfEnv } from "~/server/cf-env";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { createTestSqlStorage } from "~/server/machinery/cron-gate/cron-gate.fixtures";
import { CronGateDurableObjectImpl } from "~/server/machinery/cron-gate/durable-object-impl";
import { CRON_SCHEDULES } from "~/server/worker-identity";
import type { DirectPageClaim } from "~/server/workflows/background-tasks/direct-page";
import { executeBackgroundJobV4 } from "~/server/workflows/background-tasks/dispatch-v4";
import { publishBackgroundTasks } from "~/server/workflows/background-tasks/publish";
import { discoverPurchases } from "~/server/workflows/catch-up";

import {
  DISCOVERY_REPAIR_DELAY_SECONDS,
  type BackgroundJobMessage,
} from "./background-jobs";
import { handleScheduledInvocation } from "./scheduled";

const ctx = withTestDb();

afterEach(() => {
  setCfEnv(undefined);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const cronGateEnv = (
  tick: (scheduledTimeMs: number) => Promise<unknown>,
  sent: unknown[] = [],
) =>
  fromPartial<Env>({
    CF_VERSION_METADATA: { id: "synthetic" },
    CRON_GATE: { getByName: () => fromPartial({ tick }) },
    BACKGROUND_QUEUE: {
      send: async (body: unknown) => {
        sent.push(body);
      },
      sendBatch: async (batch: Iterable<{ body: unknown }>) => {
        for (const { body } of batch) sent.push(body);
      },
    },
  });

it("keeps idle nights database-free and reaches local 07:00 across both DST changes", async () => {
  for (const [instant, morning] of [
    ["2026-03-08T07:00:00Z", "2026-03-08T14:00:00.000Z"],
    ["2026-11-01T06:00:00Z", "2026-11-01T15:00:00.000Z"],
  ]) {
    const at = new Date(instant!);
    vi.useFakeTimers({ toFake: ["Date"], now: at });
    expect(quietHoursEnd(at)?.toISOString()).toBe(morning);
    const tick = vi.fn(async () => ({ dueJobs: [] }));
    await handleScheduledInvocation(
      { scheduledTime: +at, cron: CRON_SCHEDULES.mailCheck },
      cronGateEnv(tick),
    );
    expect(tick).not.toHaveBeenCalled();
    vi.useRealTimers();
  }
});

it("delegates daytime cron ticks to CronGateDO and enqueues each due job once", async () => {
  const daytime = new Date("2026-01-15T18:00:00Z");
  vi.stubGlobal(Symbol.for("cubby.test.admission-clock-offset"), 0);
  vi.useFakeTimers({ toFake: ["Date"], now: daytime });
  const tick = vi.fn(async () => ({
    dueJobs: [
      "shop-sync",
      "mailbox-discovery",
      "calendar-sync",
      "purchase-discovery",
    ],
  }));
  const sent: unknown[] = [];
  await handleScheduledInvocation(
    { scheduledTime: +daytime, cron: CRON_SCHEDULES.mailCheck },
    cronGateEnv(tick, sent),
  );
  expect(tick).toHaveBeenCalledWith(+daytime);
  expect(sent).toEqual([
    expect.objectContaining({ kind: "scheduled_job", jobKey: "shop-sync" }),
    expect.objectContaining({
      kind: "scheduled_job",
      jobKey: "mailbox-discovery",
    }),
    expect.objectContaining({ kind: "scheduled_job", jobKey: "calendar-sync" }),
    // Told apart from an older Worker's bare message, which may be a repair.
    {
      version: 4,
      kind: "scheduled_job",
      jobKey: "purchase-discovery",
      cursor: { wake: "sweep" },
    },
  ]);
});

it("paginates purchase-discovery through all phases and backs off when mail_import capacity is full", async () => {
  // Seed 51 synthetic Shipments so convergeShipmentsPage (page size 50) must paginate.
  for (let index = 0; index < 51; index++) {
    await insertWithShortcode(ctx.db, "shipment", {
      name: `Synthetic shipment ${index + 1}`,
    });
  }

  const queued: { body: BackgroundJobMessage; delaySeconds?: number }[] = [];
  const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
  const claimSweep = vi.spyOn(gate, "claimSweep");
  const env = fromPartial<Env>({
    CF_VERSION_METADATA: { id: "synthetic" },
    GOOGLE_CLIENT_ID: "synthetic-google-id",
    GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
    CRON_GATE: {
      idFromName: () => fromPartial({}),
      get: () => gate,
      getByName: () => gate,
    },
    BACKGROUND_QUEUE: {
      sendBatch: async (
        batch: Iterable<{ body: BackgroundJobMessage; delaySeconds?: number }>,
      ) => {
        for (const item of batch) queued.push(item);
      },
    },
  });

  await withCfEnv(env, async () => {
    await executeBackgroundJobV4(ctx.db, {
      version: 4,
      kind: "scheduled_job",
      jobKey: "purchase-discovery",
      manual: true,
    });
    // Multi-page singleton sweep loops both shipment pages and remaining phases
    // inside one queue delivery under a single CronGateDO claim.
    expect(queued).toEqual([]);
    expect(claimSweep).toHaveBeenCalledTimes(1);
    expect((await gate.status()).activeSlots).toEqual({});

    // Fill all 4 active mail_import Run slots and verify delayed backoff + cap.
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    for (let index = 0; index < 4; index++) {
      await insertWithShortcode(ctx.db, "run", {
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic actor",
        actorEmail: "synthetic@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyName: party.name,
        actorLedgerPartyKind: party.kind,
        trigger: "discovery",
        purpose: "mail_import",
        coordinatorModel: coordinatorModelFor("mail_import"),
        status: "running",
      });
    }
    queued.length = 0;
    await executeBackgroundJobV4(ctx.db, {
      version: 4,
      kind: "scheduled_job",
      jobKey: "purchase-discovery",
      cursor: { phase: "pending_emails" },
    });
    expect(queued).toHaveLength(1);
    expect(queued[0]?.delaySeconds).toBeGreaterThanOrEqual(10);
    expect(queued[0]?.delaySeconds).toBeLessThanOrEqual(15);
    expect(queued[0]?.body).toMatchObject({
      kind: "scheduled_job",
      jobKey: "purchase-discovery",
      cursor: { phase: "pending_emails", capacityWaits: 1 },
    });
    // `/system/pipelines` reads the wait off the chain's lease progress.
    await executeBackgroundJobV4(ctx.db, queued[0]!.body);
    expect((await gate.status()).sweeps).toEqual([
      expect.objectContaining({
        pool: "purchase_discovery",
        phase: "pending_emails (waiting on capacity)",
      }),
    ]);

    // Past the wait cap, mail admission yields to the convergence passes.
    const capped = await discoverPurchases(
      ctx.db,
      { phase: "pending_emails", capacityWaits: 40 },
      {
        deadline: new Date(Date.now() + 25_000),
        signal: new AbortController().signal,
        fence: async () => {},
        renew: async () => true,
        fenced: async (work) => work(ctx.db),
      },
    );
    expect(capped).toMatchObject({
      done: false,
      cursor: { phase: "shipments", after: expect.any(String) },
    });
  });
});

it.each([
  ["a heavy phase needs more time", 16_000, "finance_duplicates", false],
  ["looking for stored mail used it up", 25_000, "photo_duplicates", true],
])(
  "continues purchase-discovery in a new delivery when %s",
  async (_, spentMs, phase, phaseFirst) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
    const queued: BackgroundJobMessage[] = [];
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    let spent = false;
    const env = fromPartial<Env>({
      CF_VERSION_METADATA: { id: "synthetic" },
      // First read when the page looks for stored mail.
      get GOOGLE_CLIENT_ID() {
        if (!spent) vi.setSystemTime(Date.now() + spentMs);
        spent = true;
        return "synthetic-google-id";
      },
      GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
      CRON_GATE: {
        idFromName: () => fromPartial({}),
        get: () => gate,
        getByName: () => gate,
      },
      BACKGROUND_QUEUE: {
        sendBatch: async (batch: Iterable<{ body: BackgroundJobMessage }>) => {
          for (const { body } of batch) queued.push(body);
        },
      },
    });

    await withCfEnv(env, async () => {
      await executeBackgroundJobV4(ctx.db, {
        version: 4,
        kind: "scheduled_job",
        jobKey: "purchase-discovery",
        cursor: {
          phase: "photo_duplicates",
          sweepStartedAt: new Date().toISOString(),
        },
        manual: true,
      });
      expect(queued).toEqual([
        expect.objectContaining({
          jobKey: "purchase-discovery",
          cursor: expect.objectContaining({ phase, phaseFirst }),
        }),
      ]);
      const [next] = queued.splice(0);
      await executeBackgroundJobV4(ctx.db, next!);
      expect(queued).toEqual([]);
    });
  },
);

it("runs purchase-discovery convergence passes without Google OAuth", async () => {
  for (let index = 0; index < 51; index++) {
    await insertWithShortcode(ctx.db, "shipment", {
      name: `Synthetic shipment ${index + 1}`,
    });
  }
  const claim: DirectPageClaim = {
    deadline: new Date(Date.now() + 25_000),
    signal: new AbortController().signal,
    fence: async () => {},
    renew: async () => true,
    fenced: async (work) => work(ctx.db),
  };

  const first = await discoverPurchases(ctx.db, null, claim);
  expect(first).toMatchObject({
    done: false,
    cursor: { phase: "shipments", after: expect.any(String) },
  });

  const last = await discoverPurchases(
    ctx.db,
    { phase: "finance_duplicates" },
    claim,
  );
  expect(last).toEqual({ cursor: null, done: true });
});

it("wakes each discovery scope once per commit and polls the mailbox once", async () => {
  const sent: { body: unknown; delaySeconds?: number }[] = [];
  const env = fromPartial<Env>({
    BACKGROUND_QUEUE: {
      sendBatch: async (
        batch: Iterable<{ body: unknown; delaySeconds?: number }>,
      ) => {
        sent.push(...batch);
      },
    },
  });
  const wake = (scope: "mail" | "repair") => ({
    kind: "maintenance.purchase-discovery" as const,
    wake: scope,
    requestedAt: new Date().toISOString(),
  });
  await withCfEnv(env, () =>
    withTransactionDatabase(ctx.db, async (tx) => {
      await publishBackgroundTasks(tx, [wake("mail"), wake("repair")], {
        source: "synthetic",
      });
      await publishBackgroundTasks(tx, [wake("mail")], { source: "synthetic" });
      expect(sent).toEqual([]);
    }),
  );
  const job = { version: 4, kind: "scheduled_job" };
  const discovery = { ...job, jobKey: "purchase-discovery" };
  expect(sent).toHaveLength(3);
  expect(sent).toEqual(
    expect.arrayContaining([
      { body: { ...discovery, cursor: { wake: "mail" } } },
      {
        body: {
          ...discovery,
          cursor: { wake: "repair", at: expect.any(Number) },
        },
        delaySeconds: DISCOVERY_REPAIR_DELAY_SECONDS,
      },
      { body: { ...job, jobKey: "mailbox-discovery" } },
    ]),
  );
});

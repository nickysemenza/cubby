import type { LedgerPartyId, RunId } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  MAIL_DISCOVERY_ADMISSION_WAIT,
  type MailboxDiscoveryScope,
} from "@cubby/schemas/mailbox-research";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, expect, it, vi } from "vite-plus/test";

import * as mailImportRun from "~/domains/purchase-import/server/repo/mail-import-run";
import { setHistoricalMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import * as purchaseGap from "~/domains/retailer-capture/server/operations/admit-purchase-gap";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import {
  readRunRollups,
  runStalledSql,
} from "~/domains/run/server/repo/run-rollup";
import type { ShopRead, ShopOrders } from "~/domains/shop/server/policy/read";
import { runBackgroundWorkNow } from "~/domains/work/server/repo/background-work-control";
import { readBackgroundWork } from "~/domains/work/server/repo/background-work-read";
import { admissionClockOffset, householdDateTime } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { run, shopSyncWindowReceipt } from "~/server/db/schema";
import {
  WorkDeferredError,
  WorkRetainedOriginalPendingError,
} from "~/server/errors/work-errors";
import type { ExternalAccountRpc } from "~/server/generic/external-account/rpc";
import { insertManyWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { createTestSqlStorage } from "~/server/machinery/cron-gate/cron-gate.fixtures";
import { CronGateDurableObjectImpl } from "~/server/machinery/cron-gate/durable-object-impl";
import { parseBackgroundJobMessage } from "~/server/worker/background-jobs";
import { reconcileOrphanedHostedRuns } from "~/server/workflows/catch-up";

import * as coordinatorHost from "./hosted-coordinator";
import {
  MailDiscoveryBackpressureError,
  resumeClaimedWorkflowRun,
} from "./lifecycle";
import { executeRunStepJob, withDirectRunExecution } from "./run-step-executor";

const { advanceHostedMailDiscoveryPage } = vi.hoisted(() => ({
  advanceHostedMailDiscoveryPage: vi.fn<
    () => Promise<{
      done: boolean;
      cursor?: { phase: string; index: number };
    }>
  >(),
}));

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- Inject cancellation, restart and database failures at the provider page boundary.
vi.mock("~/server/workflows/runs/hosted-mail-discovery", () => ({
  advanceHostedMailDiscoveryPage,
}));

const ctx = withTestDb();
const mailboxId = "synthetic-mailbox@example.test";
const cursor = { phase: "save", index: 1 };

afterEach(() => {
  advanceHostedMailDiscoveryPage.mockReset();
  vi.restoreAllMocks();
});

async function createMember() {
  return insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic discovery member",
    kind: "member",
    userId: ctx.actor.userId,
  });
}

async function seedFreshShopSyncs(partyId: LedgerPartyId) {
  const now = new Date();
  for (const mode of ["tracking", "incremental"] as const) {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "shop_sync",
      trigger: "scheduled",
      ledgerPartyId: partyId,
      execution: false,
      input: { kind: "shop_sync", mode, from: "2026-01-01", to: "2026-01-01" },
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", startedAt: now, endedAt: now })
      .where(eq(run.id, id));
  }
}

async function mailRun({
  status = "running",
  failureCode = null,
  released = false,
  scope = { kind: "mailbox", mode: "new_mail" },
}: {
  status?: typeof run.$inferSelect.status;
  failureCode?: string | null;
  released?: boolean;
  scope?: MailboxDiscoveryScope;
} = {}): Promise<RunId> {
  const id = await ensureRun(ctx.db, ctx.actor, {
    purpose: "mail_discovery",
    trigger: "scheduled",
    execution: false,
    // Insert as completed so the fixture can set other states alongside an active Run.
    status: "completed",
    input: mailboxDiscoveryInput.parse({ mailboxId, scopedQueries: [] }),
  });
  const now = new Date();
  await getDb(ctx.db)
    .update(run)
    .set({
      status,
      failureCode,
      endedAt: status === "completed" ? now : null,
      updatedAt: new Date(now.getTime() - 60_000),
      progress: sql`${JSON.stringify({
        ...mailboxDiscoveryProgress.parse({
          attempt: 1,
          phase: status === "completed" ? "completed" : "paused",
          discoveryScope: scope,
          ...(released ? { fundingReleasedAt: new Date().toISOString() } : {}),
        }),
        discoveryStepCursor: cursor,
      })}::jsonb`,
    })
    .where(eq(run.id, id));
  return id;
}

async function read(id: RunId) {
  const [row] = await getDb(ctx.db).select().from(run).where(eq(run.id, id));
  expect(row).toBeDefined();
  return row!;
}

/** Every queued Run step with its delay; Run writes also queue derived work. */
const stepSends = (send: { mock: { calls: unknown[][] } }) =>
  send.mock.calls.filter(
    ([body]) => parseBackgroundJobMessage(body)?.kind === "run_step",
  );

/** Runs `work` with the household clock set to a local time on one winter day. */
async function atHouseholdTime(
  minutes: number,
  work: (clock: { set: (minutes: number) => void }) => Promise<void>,
) {
  const at = (value: number) => householdDateTime("2026-12-08", value);
  vi.stubGlobal(Symbol.for("cubby.test.admission-clock-offset"), 0);
  vi.useFakeTimers({ toFake: ["Date"], now: at(minutes) });
  try {
    await work({ set: (value) => vi.setSystemTime(at(value)) });
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

function makeQueue(send = vi.fn(async (_message: unknown) => {})) {
  const runJobs = () =>
    send.mock.calls
      .map(([body]) => parseBackgroundJobMessage(body))
      .filter(
        (job) => job?.kind === "run_step" || job?.kind === "record_analysis",
      );
  return {
    send,
    runJobs,
    env: fromPartial<Env>({ BACKGROUND_QUEUE: { send } }),
  };
}

it("keeps a cancelled discovery's cursor and sibling OAuth pause when its in-flight page stops", async () => {
  await createMember();
  const paused = await mailRun({
    status: "paused_auth",
    failureCode: "gmail_reconnect_required",
  });
  const id = await mailRun();
  advanceHostedMailDiscoveryPage.mockImplementation(async () => {
    await getDb(ctx.db)
      .update(run)
      .set({ status: "cancelled", endedAt: new Date() })
      .where(eq(run.id, id));
    return { done: true };
  });

  const { env, runJobs } = makeQueue();
  const outcome = await withCfEnv(env, () =>
    executeRunStepJob(ctx.db, { runId: id, purpose: "mail_discovery" }),
  );

  expect(outcome).toMatchObject({ status: "skipped" });
  expect((await read(id)).progress).toMatchObject({
    discoveryStepCursor: cursor,
  });
  expect((await read(paused)).retiredAt).toBeNull();
  expect(runJobs()).toEqual([]);
});

it("keeps the new attempt's cursor when an old page returns another page", async () => {
  await createMember();
  const id = await mailRun();
  const newCursor = { phase: "list", index: 0 };
  advanceHostedMailDiscoveryPage.mockImplementation(async () => {
    await getDb(ctx.db)
      .update(run)
      .set({
        progress: sql`${JSON.stringify({ attempt: 2, discoveryStepCursor: newCursor })}::jsonb`,
      })
      .where(eq(run.id, id));
    return { done: false, cursor: { phase: "list", index: 2 } };
  });
  const { env, runJobs } = makeQueue();

  await expect(
    withCfEnv(env, () =>
      executeRunStepJob(ctx.db, { runId: id, purpose: "mail_discovery" }),
    ),
  ).resolves.toMatchObject({ status: "skipped" });
  expect((await read(id)).progress).toMatchObject({
    attempt: 2,
    discoveryStepCursor: newCursor,
  });
  expect(runJobs()).toEqual([]);
});

it("releases a routine mailbox and advances its connection retry counter", async () => {
  await createMember();
  const id = await mailRun();
  advanceHostedMailDiscoveryPage.mockRejectedValue(
    new MailDiscoveryBackpressureError(
      true,
      new Error("Synthetic connection loss"),
    ),
  );
  const { env, runJobs } = makeQueue();

  await expect(
    withCfEnv(env, () =>
      executeRunStepJob(ctx.db, { runId: id, purpose: "mail_discovery" }),
    ),
  ).resolves.toMatchObject({ status: "waiting" });
  expect(await read(id)).toMatchObject({
    status: "paused",
    failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
    progress: { discoveryStepCursor: cursor, databaseRetry: { failures: 1 } },
  });
  expect(runJobs()).toEqual([
    expect.objectContaining({
      kind: "run_step",
      reason: "backpressure",
      runId: id,
    }),
  ]);
});

it("only the delivery that consumes a persisted funding release processes its page", async () => {
  await createMember();
  const id = await mailRun({
    status: "paused_auth",
    failureCode: "execution_limit",
    released: true,
  });
  const pageStarted = Promise.withResolvers<void>();
  const pageFinished = Promise.withResolvers<void>();
  advanceHostedMailDiscoveryPage.mockImplementation(async () => {
    pageStarted.resolve();
    await pageFinished.promise;
    return { done: false, cursor };
  });
  const { env, send } = makeQueue();
  const bothAtGate = Promise.withResolvers<void>();
  let atGate = 0;
  env.CRON_GATE = fromPartial({
    idFromName: () => fromPartial({}),
    get: () =>
      fromPartial({
        checkProviderGate: async () => {
          if (++atGate === 1)
            return {
              admitted: false as const,
              cause: "rate_limited" as const,
              retryAtMs: Date.now() + 5_000,
            };
          if (atGate === 3) bothAtGate.resolve();
          await bothAtGate.promise;
          return { admitted: true as const };
        },
      }),
  });
  const deliver = (reason: string) =>
    withCfEnv(env, () =>
      executeRunStepJob(ctx.db, {
        runId: id,
        purpose: "mail_discovery",
        reason,
      }),
    );

  await expect(deliver("quiet_hours")).resolves.toMatchObject({
    status: "waiting",
    detail: "rate_limited",
  });
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ reason: "funding_ready" }),
    expect.objectContaining({ delaySeconds: expect.any(Number) }),
  );
  const originalDeliveries = Promise.all([
    deliver("quiet_hours"),
    deliver("provider_capacity"),
  ]);
  await pageStarted.promise;
  try {
    await expect(deliver("funding_ready")).resolves.toMatchObject({
      status: "skipped",
      detail: "funding_release_changed",
    });
    expect(advanceHostedMailDiscoveryPage).toHaveBeenCalledOnce();
  } finally {
    pageFinished.resolve();
  }
  const outcomes = await originalDeliveries;
  expect(outcomes.map(({ status }) => status).sort()).toEqual([
    "continued",
    "skipped",
  ]);
  expect(await read(id)).toMatchObject({
    status: "running",
    failureCode: null,
  });
  expect((await read(id)).progress).not.toHaveProperty("fundingReleasedAt");
  expect(advanceHostedMailDiscoveryPage).toHaveBeenCalledOnce();
});

it("replays completed Mail discovery cleanup after the provider discarded the cursor", async () => {
  await createMember();
  const oauthPause = await mailRun({
    status: "paused_auth",
    failureCode: "gmail_reconnect_required",
  });
  const fundingPause = await mailRun({
    status: "paused_auth",
    failureCode: "execution_limit",
    released: true,
  });
  const memberPause = await mailRun({ status: "paused_auth" });
  const completed = await mailRun();
  const backpressure = new MailDiscoveryBackpressureError(
    true,
    new Error("Synthetic continuation database outage"),
  );
  advanceHostedMailDiscoveryPage.mockImplementation(async () => {
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "completed",
        endedAt: new Date(),
        progress: mailboxDiscoveryProgress.parse({
          attempt: 1,
          phase: "completed",
          discoveryScope: { kind: "mailbox", mode: "new_mail" },
        }),
      })
      .where(eq(run.id, completed));
    throw backpressure;
  });
  const { env, send } = makeQueue();
  const deliver = () =>
    withCfEnv(env, () =>
      executeRunStepJob(ctx.db, {
        runId: completed,
        purpose: "mail_discovery",
      }),
    );

  await expect(deliver()).rejects.toBe(backpressure);
  await expect(deliver()).resolves.toMatchObject({
    status: "terminal",
    runStatus: "completed",
  });
  expect((await read(completed)).progress).toMatchObject({
    hostedDiscoveryFinalizedAttempt: 1,
  });
  expect((await read(oauthPause)).retiredAt).toBeInstanceOf(Date);
  expect((await read(fundingPause)).retiredAt).toBeNull();
  expect((await read(memberPause)).retiredAt).toBeNull();
  expect(advanceHostedMailDiscoveryPage).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "record_analysis" }),
    undefined,
  );
});

it("keeps a newer funding pause when an old claimed release arrives", async () => {
  await createMember();
  const id = await mailRun({
    status: "paused_auth",
    failureCode: "execution_limit",
  });

  await withDirectRunExecution(ctx.db, id, 1, () =>
    resumeClaimedWorkflowRun(
      ctx.db,
      { runId: id, attempt: 1, purpose: "mail_discovery" },
      "funding_ready",
    ),
  );
  expect(await read(id)).toMatchObject({
    status: "paused_auth",
    failureCode: "execution_limit",
  });
});

it("defers routine completion replay during quiet hours", async () => {
  // Integration setup shifts the admission clock to Pacific midday.
  vi.spyOn(Date, "now").mockReturnValue(
    Date.parse("2026-12-29T08:00:00Z") - admissionClockOffset(),
  );
  await createMember();
  const id = await mailRun({ status: "completed" });
  const { env, send } = makeQueue();

  await expect(
    withCfEnv(env, () =>
      executeRunStepJob(ctx.db, { runId: id, purpose: "mail_discovery" }),
    ),
  ).resolves.toMatchObject({ status: "waiting", detail: "quiet_hours" });
  expect(stepSends(send)).toEqual([
    [
      expect.objectContaining({ kind: "run_step", reason: "quiet_hours" }),
      expect.objectContaining({ delaySeconds: expect.any(Number) }),
    ],
  ]);
});

it("revives a hosted orphan even when older unsupported Runs exceed the scan limit", async () => {
  const now = new Date();
  const id = await ensureRun(ctx.db, ctx.actor, {
    purpose: "maintenance",
    trigger: "scheduled",
    execution: false,
  });
  await getDb(ctx.db)
    .update(run)
    .set({ updatedAt: new Date(now.getTime() - 180_000) })
    .where(eq(run.id, id));

  await insertManyWithShortcode(
    ctx.db,
    "run",
    Array.from({ length: 50 }, () => ({
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic member",
      actorEmail: "synthetic-member@example.test",
      purpose: "member_session" as const,
      status: "running" as const,
      trigger: "manual" as const,
      updatedAt: new Date(now.getTime() - 240_000),
    })),
  );
  const { env, send } = makeQueue();
  expect(
    await withCfEnv(env, () => reconcileOrphanedHostedRuns(ctx.db, now)),
  ).toBe(1);
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "run_step",
      runId: id,
      purpose: "maintenance",
    }),
    undefined,
  );
});

it.each([
  { label: "missing metadata", pagination: undefined },
  {
    label: "the current cursor",
    pagination: { has_next_page: true, cursor: "synthetic-page" },
  },
])(
  "keeps the dated Shop checkpoint without a receipt on $label",
  async ({ pagination }) => {
    const member = await createMember();
    await seedFreshShopSyncs(member.id);
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "shop_sync",
      trigger: "manual",
      ledgerPartyId: member.id,
      execution: false,
      input: {
        kind: "shop_sync",
        mode: "backfill",
        from: "2026-01-01",
        to: "2026-01-01",
      },
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        progress: {
          attempt: 1,
          shopCursor: {
            from: "2026-01-01",
            to: "2026-01-01",
            recent: true,
            cursor: "synthetic-page",
          },
        },
      })
      .where(eq(run.id, id));
    const orders = fromPartial<ShopOrders>({
      orders: [],
      shipments: [],
      pagination,
    });
    const account = fromPartial<ExternalAccountRpc>({
      status: async () => ({
        connected: true,
        authMode: "device",
        accountEmail: "shop@example.test",
        issue: null,
        retryAfterMs: 0,
        device: null,
      }),
      consumePrefetchedOrders: async () => ({ state: "none" }),
      searchOrders: async (): Promise<ShopRead<ShopOrders>> => ({
        ok: true,
        data: orders,
      }),
    });
    const { env, send } = makeQueue();

    await expect(
      withCfEnv(
        { ...env, EXTERNAL_ACCOUNT: fromPartial({ getByName: () => account }) },
        () => executeRunStepJob(ctx.db, { runId: id, purpose: "shop_sync" }),
      ),
    ).resolves.toMatchObject({ status: "waiting" });
    expect(await read(id)).toMatchObject({
      status: "running",
      progress: {
        shopCursor: { cursor: "synthetic-page", consecutiveFailures: 1 },
      },
    });
    expect(
      await getDb(ctx.db)
        .select()
        .from(shopSyncWindowReceipt)
        .where(eq(shopSyncWindowReceipt.runId, id)),
    ).toHaveLength(0);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "run_step" }),
      expect.anything(),
    );
  },
);

it.each(["missing binding", "rejected send"])(
  "retries summary handoff after a Shop completion and a %s",
  async (failure) => {
    const member = await createMember();
    await seedFreshShopSyncs(member.id);
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "shop_sync",
      trigger: "manual",
      ledgerPartyId: member.id,
      execution: false,
      input: { kind: "shop_sync", mode: "backfill", scope: "all" },
    });
    const searchOrders = vi.fn(async (): Promise<ShopRead<ShopOrders>> => ({
      ok: true,
      data: { orders: [], shipments: [], pagination: { has_next_page: false } },
    }));
    const account = fromPartial<ExternalAccountRpc>({
      status: async () => ({
        connected: true,
        authMode: "device",
        accountEmail: "shop@example.test",
        issue: null,
        retryAfterMs: 0,
        device: null,
      }),
      consumePrefetchedOrders: async () => ({ state: "none" }),
      searchOrders,
      cancelPendingFetch: async () => {},
    });
    const env = fromPartial<Env>({
      EXTERNAL_ACCOUNT: { getByName: () => account },
    });
    const send = vi.fn(async (message: unknown) => {
      if (
        typeof message === "object" &&
        message &&
        "kind" in message &&
        message.kind === "record_analysis"
      ) {
        throw new Error("Synthetic summary queue outage");
      }
    });
    const step = (env: Env) =>
      withCfEnv(env, () =>
        executeRunStepJob(ctx.db, { runId: id, purpose: "shop_sync" }),
      );

    await expect(
      step(
        failure === "missing binding"
          ? env
          : { ...env, ...makeQueue(send).env },
      ),
    ).rejects.toThrow(
      failure === "missing binding"
        ? "Could not enqueue the ended Run summary."
        : "Synthetic summary queue outage",
    );
    expect((await read(id)).status).toBe("completed");

    const recovered = makeQueue();
    await expect(step({ ...env, ...recovered.env })).resolves.toMatchObject({
      status: "terminal",
      runStatus: "completed",
      detail: "already_terminal",
    });
    expect(recovered.send).toHaveBeenCalledExactlyOnceWith(
      { version: 4, kind: "record_analysis", entity: "run", recordId: id },
      undefined,
    );
    expect(searchOrders).toHaveBeenCalledOnce();
  },
);

it("prevents simultaneous deliveries of the same mail_discovery attempt from overwriting or regressing progress", async () => {
  await createMember();
  const id = await mailRun();
  const firstEntered = Promise.withResolvers<void>();
  const secondEntered = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  let callCount = 0;
  advanceHostedMailDiscoveryPage.mockImplementation(async () => {
    const mine = ++callCount;
    if (mine === 1) {
      firstEntered.resolve();
      await releaseFirst.promise;
      // Slower delivery returns an older cursor (regressed relative to delivery 2).
      return { done: false, cursor: { phase: "save", index: 1 } };
    }
    secondEntered.resolve();
    await releaseSecond.promise;
    // Faster delivery advances to page 2.
    return { done: false, cursor: { phase: "list", index: 2 } };
  });

  const { env, runJobs } = makeQueue();
  const delivery1 = withCfEnv(env, () =>
    executeRunStepJob(ctx.db, { runId: id, purpose: "mail_discovery" }),
  );
  await firstEntered.promise;
  const delivery2 = withCfEnv(env, () =>
    executeRunStepJob(ctx.db, { runId: id, purpose: "mail_discovery" }),
  );
  await secondEntered.promise;

  // Let delivery 2 commit first, then delivery 1 finish late.
  releaseSecond.resolve();
  const outcome2 = await delivery2;
  releaseFirst.resolve();
  const outcome1 = await delivery1;

  expect(outcome2).toMatchObject({ status: "continued", detail: "next_page" });
  expect(outcome1).toMatchObject({
    status: "skipped",
    detail: "checkpoint_advanced",
  });
  expect((await read(id)).progress).toMatchObject({
    discoveryStepCursor: { phase: "list", index: 2 },
    discoveryStepSeq: 1,
  });
  // Only the winning delivery enqueued the next_page continuation.
  expect(runJobs()).toHaveLength(1);
});

it("handles universal WorkDeferredError in executeRunStepJob (wrapped epoch-0, ADR 0030 overnight deferral for member runs, and enqueue failure)", async () => {
  await createMember();
  const memberRunId = await ensureRun(ctx.db, ctx.actor, {
    purpose: "mail_discovery",
    trigger: "manual",
    cause: "member_request",
    execution: false,
    status: "completed",
    input: mailboxDiscoveryInput.parse({ mailboxId, scopedQueries: [] }),
  });
  const noonPt = householdDateTime("2026-12-08", 12 * 60);
  await getDb(ctx.db)
    .update(run)
    .set({
      status: "running",
      endedAt: null,
      progress: sql`${JSON.stringify({
        ...mailboxDiscoveryProgress.parse({
          attempt: 1,
          phase: "listing",
          discoveryScope: { kind: "mailbox", mode: "new_mail" },
        }),
        discoveryStepCursor: cursor,
      })}::jsonb`,
    })
    .where(eq(run.id, memberRunId));

  vi.stubGlobal(Symbol.for("cubby.test.admission-clock-offset"), 0);
  vi.useFakeTimers({ toFake: ["Date"], now: noonPt });
  try {
    // Wrapped WorkRetainedOriginalPendingError (new Date(0)) clamps to >= 15s.
    advanceHostedMailDiscoveryPage.mockRejectedValueOnce(
      new Error("wrapped", { cause: new WorkRetainedOriginalPendingError() }),
    );
    const daytimeQueue = makeQueue();
    const daytimeOutcome = await withCfEnv(daytimeQueue.env, () =>
      executeRunStepJob(ctx.db, {
        runId: memberRunId,
        purpose: "mail_discovery",
      }),
    );
    expect(daytimeOutcome).toMatchObject({
      status: "waiting",
      delaySeconds: 15,
    });
    expect(daytimeQueue.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: "run_step",
        runId: memberRunId,
        purpose: "mail_discovery",
      }),
      { delaySeconds: 15 },
    );

    // Enqueue returning false (no BACKGROUND_QUEUE) MUST throw so CF Queue retries.
    advanceHostedMailDiscoveryPage.mockRejectedValueOnce(
      new WorkDeferredError(
        "rate limited",
        new Date(noonPt.getTime() + 45_000),
        "rate_limit",
      ),
    );
    await expect(
      withCfEnv(fromPartial<Env>({}), () =>
        executeRunStepJob(ctx.db, {
          runId: memberRunId,
          purpose: "mail_discovery",
        }),
      ),
    ).rejects.toThrow("Could not enqueue the mail_discovery Run step.");

    // ADR 0030: member-requested Run hitting rate_limit during quiet hours (01:00 PT) defers until 07:00 PT.
    const oneAmPt = householdDateTime("2026-12-08", 1 * 60);
    const sevenAmPt = householdDateTime("2026-12-08", 7 * 60);
    vi.setSystemTime(oneAmPt);
    advanceHostedMailDiscoveryPage.mockRejectedValueOnce(
      new WorkDeferredError(
        "gmail 429",
        new Date(oneAmPt.getTime() + 30_000),
        "rate_limit",
      ),
    );
    const nightQueue = makeQueue();
    const nightOutcome = await withCfEnv(nightQueue.env, () =>
      executeRunStepJob(ctx.db, {
        runId: memberRunId,
        purpose: "mail_discovery",
      }),
    );
    const expectedMorningSeconds = Math.ceil(
      (sevenAmPt.getTime() - oneAmPt.getTime()) / 1_000,
    );
    expect(nightOutcome).toMatchObject({
      status: "waiting",
      delaySeconds: expectedMorningSeconds,
    });
    expect(stepSends(nightQueue.send)).toEqual([
      [
        expect.objectContaining({
          kind: "run_step",
          runId: memberRunId,
          purpose: "mail_discovery",
        }),
        { delaySeconds: expectedMorningSeconds },
      ],
    ]);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

const ONE_AM = 60;
const SEVEN_AM = 7 * 60;
const NOON = 12 * 60;
const UNTIL_SEVEN_SECONDS = (SEVEN_AM - ONE_AM) * 60;

/** Marks a discovery as a member's own request, which may run overnight. */
const memberRun = (id: RunId) =>
  getDb(ctx.db)
    .update(run)
    .set({ cause: "member_request" })
    .where(eq(run.id, id));

it("holds a member Run until 07:00 when every coordinator slot is taken overnight", async () => {
  await createMember();
  await atHouseholdTime(ONE_AM, async (clock) => {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
      cause: "member_request",
      execution: false,
      status: "running",
    });
    const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
    const fill = async () => {
      for (const holder of ["a", "b", "c", "d"])
        await gate.acquireSlot("coordinator", holder, holder, { maxSlots: 4 });
    };
    const step = async (reason?: string) => {
      const { env, send } = makeQueue();
      const outcome = await withCfEnv(
        {
          ...env,
          CRON_GATE: fromPartial({
            idFromName: () => fromPartial({}),
            get: () => gate,
          }),
        },
        () =>
          executeRunStepJob(ctx.db, {
            runId: id,
            purpose: "mail_import",
            reason,
          }),
      );
      return { outcome, sends: stepSends(send) };
    };

    await fill();
    const night = await step();
    expect(night.outcome).toMatchObject({
      status: "waiting",
      detail: "coordinator_slot_unavailable",
      delaySeconds: UNTIL_SEVEN_SECONDS,
    });
    expect(night.sends).toEqual([
      [
        expect.objectContaining({ reason: "slot_unavailable" }),
        { delaySeconds: UNTIL_SEVEN_SECONDS },
      ],
    ]);
    // A member's restart is tried at once, not dropped as an early duplicate.
    expect((await step("member_wake")).outcome).toMatchObject({
      detail: "coordinator_slot_unavailable",
    });
    expect((await step()).outcome).toMatchObject({
      status: "skipped",
      detail: "deferred",
    });

    clock.set(NOON);
    await fill();
    expect((await step()).outcome).toMatchObject({ delaySeconds: 15 });
  });
});

it.each(["admission", "conflict"] as const)(
  "holds a member's discovery until 07:00 when its mailbox is busy overnight (%s)",
  async (kind) => {
    await createMember();
    await setHistoricalMailImport(ctx.db, true);
    await atHouseholdTime(ONE_AM, async () => {
      // The Run already working in this mailbox.
      await mailRun();
      const id = await mailRun(
        kind === "admission"
          ? { status: "paused", failureCode: MAIL_DISCOVERY_ADMISSION_WAIT }
          : { scope: { kind: "query", key: "synthetic-query" } },
      );
      await memberRun(id);
      // It asked after the Run already working, which therefore keeps its place.
      await getDb(ctx.db)
        .update(run)
        .set({
          progress: sql`${run.progress} || ${JSON.stringify({ admissionRequestedAt: new Date().toISOString() })}::jsonb`,
        })
        .where(eq(run.id, id));
      const { env, send } = makeQueue();
      const outcome = await withCfEnv(env, () =>
        executeRunStepJob(ctx.db, { runId: id, purpose: "mail_discovery" }),
      );
      expect(outcome).toMatchObject({
        status: "waiting",
        detail:
          kind === "admission" ? "mail_admission" : "mail_admission_conflict",
        delaySeconds: UNTIL_SEVEN_SECONDS,
      });
      expect(stepSends(send)).toHaveLength(1);
      expect((await read(id)).progress).toMatchObject({
        deferredUntil: householdDateTime("2026-12-08", SEVEN_AM).toISOString(),
      });
      expect(advanceHostedMailDiscoveryPage).not.toHaveBeenCalled();
    });
  },
);

it("holds member funding resumes until 07:00 but runs a member's restart overnight", async () => {
  await createMember();
  await atHouseholdTime(ONE_AM, async () => {
    const paused = await mailRun({
      status: "paused_auth",
      failureCode: "execution_limit",
    });
    const released = await mailRun({
      status: "paused_auth",
      failureCode: "execution_limit",
      released: true,
    });
    await memberRun(paused);
    await memberRun(released);
    const { env, send } = makeQueue();
    const step = (runId: RunId, reason: string) =>
      withCfEnv(env, () =>
        executeRunStepJob(ctx.db, { runId, purpose: "mail_discovery", reason }),
      );
    await expect(step(paused, "funding_wait")).resolves.toMatchObject({
      status: "waiting",
      detail: "funding_wait",
      delaySeconds: UNTIL_SEVEN_SECONDS,
    });
    await expect(step(released, "funding_ready")).resolves.toMatchObject({
      status: "waiting",
      detail: "quiet_hours",
      delaySeconds: UNTIL_SEVEN_SECONDS,
    });
    expect(stepSends(send)).toHaveLength(2);
    expect(advanceHostedMailDiscoveryPage).not.toHaveBeenCalled();

    // The restart ends the funding pause, as the member's launch does.
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "running",
        failureCode: null,
        progress: sql`${run.progress} - 'fundingReleasedAt'`,
      })
      .where(eq(run.id, released));
    advanceHostedMailDiscoveryPage.mockResolvedValue({ done: false, cursor });
    await expect(step(released, "member_wake")).resolves.toMatchObject({
      status: "continued",
    });
    expect((await read(released)).progress).not.toHaveProperty("deferredUntil");
  });
});

it("records a provider's multi-hour deadline, ignores early duplicates, and clears it on resumption", async () => {
  await createMember();
  await atHouseholdTime(NOON, async (clock) => {
    const id = await mailRun();
    const until = householdDateTime("2026-12-08", 15 * 60);
    advanceHostedMailDiscoveryPage.mockRejectedValueOnce(
      new WorkDeferredError("synthetic 429", until, "rate_limit"),
    );
    const { env, send } = makeQueue();
    const step = (reason?: string) =>
      withCfEnv(env, () =>
        executeRunStepJob(ctx.db, {
          runId: id,
          purpose: "mail_discovery",
          reason,
        }),
      );
    await expect(step()).resolves.toMatchObject({
      status: "waiting",
      delaySeconds: 3 * 60 * 60,
    });
    const deferredUntil = until.toISOString();
    expect((await read(id)).progress).toMatchObject({
      deferredUntil,
      discoveryStepCursor: cursor,
    });

    // Two hours in, nothing treats the quiet Run as lost.
    clock.set(14 * 60);
    const recovery = makeQueue();
    const reconcile = () =>
      withCfEnv(recovery.env, () => reconcileOrphanedHostedRuns(ctx.db));
    expect(await reconcile()).toBe(0);
    const stuck = async () => ({
      filter:
        (
          await getDb(ctx.db)
            .select({ id: run.id })
            .from(run)
            .where(and(eq(run.id, id), runStalledSql({ now: new Date() })))
        ).length > 0,
      rollup: (await readRunRollups(ctx.db, [id], new Date()))[0]?.stalled,
    });
    expect(await stuck()).toEqual({ filter: false, rollup: false });
    await expect(step("next_page")).resolves.toEqual({
      status: "skipped",
      detail: "deferred",
    });
    expect(advanceHostedMailDiscoveryPage).toHaveBeenCalledOnce();
    expect(stepSends(send)).toHaveLength(1);

    // Its own wake runs the page and clears the deadline.
    clock.set(15 * 60);
    advanceHostedMailDiscoveryPage.mockResolvedValue({ done: false, cursor });
    await expect(step("rate_limit")).resolves.toMatchObject({
      status: "continued",
    });
    expect((await read(id)).progress).not.toHaveProperty("deferredUntil");

    // Lost afterwards, it is an ordinary orphan again.
    clock.set(16 * 60);
    expect(await reconcile()).toBe(1);
  });
});

it("does not put an old attempt's deadline on its replacement", async () => {
  await createMember();
  await atHouseholdTime(NOON, async () => {
    const id = await mailRun();
    advanceHostedMailDiscoveryPage.mockImplementation(async () => {
      await getDb(ctx.db)
        .update(run)
        .set({ progress: sql`${run.progress} || '{"attempt": 2}'::jsonb` })
        .where(eq(run.id, id));
      throw new WorkDeferredError(
        "synthetic 429",
        householdDateTime("2026-12-08", 15 * 60),
        "rate_limit",
      );
    });
    const { env } = makeQueue();
    await withCfEnv(env, () =>
      executeRunStepJob(ctx.db, { runId: id, purpose: "mail_discovery" }),
    );
    expect((await read(id)).progress).toMatchObject({ attempt: 2 });
    expect((await read(id)).progress).not.toHaveProperty("deferredUntil");
  });
});

it("runs a routine Run overnight after Run now, page after page, for its original owner", async () => {
  await createMember();
  await atHouseholdTime(ONE_AM, async () => {
    const id = await mailRun();
    await getDb(ctx.db)
      .update(run)
      .set({ routine: true })
      .where(eq(run.id, id));
    const owner = await read(id);
    advanceHostedMailDiscoveryPage.mockResolvedValue({ done: false, cursor });
    const { env, send } = makeQueue();
    const step = (reason?: string) =>
      withCfEnv(env, () =>
        executeRunStepJob(ctx.db, {
          runId: id,
          purpose: "mail_discovery",
          reason,
        }),
      );
    await expect(step()).resolves.toMatchObject({ detail: "quiet_hours" });
    expect(advanceHostedMailDiscoveryPage).not.toHaveBeenCalled();

    const view = await readBackgroundWork(ctx.db, ctx.actor, {});
    const item = view.items.find((entry) => entry.run?.id === owner.shortcode);
    expect(item).toMatchObject({ canRunNow: true });
    send.mockClear();
    await expect(
      withCfEnv(env, () => runBackgroundWorkNow(ctx.db, ctx.actor, item!.id)),
    ).resolves.toEqual({ started: true });

    // Follow the messages exactly as the queue delivers them.
    for (let page = 1; page <= 3; page++) {
      const [sent, ...others] = stepSends(send);
      expect(others).toEqual([]);
      const job = parseBackgroundJobMessage(sent?.[0]);
      expect(sent?.[1]).toBeUndefined();
      send.mockClear();
      await expect(
        step(job?.kind === "run_step" ? job.reason : undefined),
      ).resolves.toMatchObject({ status: "continued" });
      expect(advanceHostedMailDiscoveryPage).toHaveBeenCalledTimes(page);
    }
    expect(await read(id)).toMatchObject({
      actorUserId: owner.actorUserId,
      ledgerPartyId: owner.ledgerPartyId,
      cause: owner.cause,
      trigger: owner.trigger,
      routine: true,
    });
  });
});

it.each(["daylight", "waiting"] as const)(
  "does not put a coordinator's %s deadline on the generation that replaced it",
  async (state) => {
    await createMember();
    await atHouseholdTime(ONE_AM, async () => {
      const step = async (restart: boolean) => {
        const id = await ensureRun(ctx.db, ctx.actor, {
          purpose: "mail_import",
          trigger: "manual",
          cause: "member_request",
          execution: false,
          status: "running",
        });
        const started = crypto.randomUUID();
        const replacement = crypto.randomUUID();
        await getDb(ctx.db)
          .update(run)
          .set({ dispatchEventId: started, coordinatorStartedAt: new Date() })
          .where(eq(run.id, id));
        const work = vi.fn(async () => {
          if (restart)
            await getDb(ctx.db)
              .update(run)
              .set({ dispatchEventId: replacement })
              .where(eq(run.id, id));
          return state === "waiting"
            ? { state, at: Date.now() + 60 * 60_000 }
            : { state };
        });
        vi.spyOn(coordinatorHost, "loadCoordinatorRuntime").mockResolvedValue(
          fromPartial({
            deliverPurchaseDispatch: async () => undefined,
            coordinatorEnvironment: () => ({ coordinator: () => ({ work }) }),
          }),
        );
        const { env } = makeQueue();
        const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
        await expect(
          withCfEnv(
            {
              ...env,
              CRON_GATE: fromPartial({
                idFromName: () => fromPartial({}),
                get: () => gate,
              }),
            },
            () =>
              executeRunStepJob(ctx.db, { runId: id, purpose: "mail_import" }),
          ),
        ).resolves.toMatchObject({ status: "waiting", detail: state });
        expect(work).toHaveBeenCalledOnce();
        const row = await read(id);
        expect(row.dispatchEventId).toBe(restart ? replacement : started);
        await getDb(ctx.db)
          .update(run)
          .set({ status: "completed", endedAt: new Date() })
          .where(eq(run.id, id));
        return row.progress;
      };
      expect(await step(false)).toHaveProperty("deferredUntil");
      expect(await step(true)).not.toHaveProperty("deferredUntil");
    });
  },
);

it("does not let a quiet-hours delivery park a Run its member promoted meanwhile", async () => {
  await createMember();
  await atHouseholdTime(ONE_AM, async () => {
    const id = await mailRun();
    await getDb(ctx.db)
      .update(run)
      .set({ routine: true })
      .where(eq(run.id, id));
    const { shortcode } = await read(id);
    advanceHostedMailDiscoveryPage.mockResolvedValue({ done: false, cursor });
    const promotion = makeQueue();
    const promote = async () => {
      const view = await readBackgroundWork(ctx.db, ctx.actor, {});
      const item = view.items.find((entry) => entry.run?.id === shortcode);
      return withCfEnv(promotion.env, () =>
        runBackgroundWorkNow(ctx.db, ctx.actor, item!.id),
      );
    };

    // This delivery read the Run as routine. The member promotes it between
    // the delivery's send and its record of the deadline.
    const promotions: unknown[] = [];
    const stale = makeQueue(
      vi.fn(async (message: unknown) => {
        if (parseBackgroundJobMessage(message)?.kind === "run_step")
          promotions.push(await promote());
      }),
    );
    const step = (env: Env, reason?: string) =>
      withCfEnv(env, () =>
        executeRunStepJob(ctx.db, {
          runId: id,
          purpose: "mail_discovery",
          reason,
        }),
      );
    await expect(step(stale.env)).resolves.toMatchObject({
      detail: "quiet_hours",
    });
    expect(promotions).toEqual([{ started: true }]);
    const { progress } = await read(id);
    expect(progress).toHaveProperty("memberRequestedAt");
    expect(progress).not.toHaveProperty("deferredUntil");

    // One delivered after the promotion runs the page as member work.
    const { env, send } = makeQueue();
    for (const reason of ["quiet_hours", "member_run_now"])
      await expect(step(env, reason)).resolves.toMatchObject({
        status: "continued",
      });
    for (const [, options] of stepSends(send)) expect(options).toBeUndefined();
    expect(advanceHostedMailDiscoveryPage).toHaveBeenCalledTimes(2);
    expect((await read(id)).progress).not.toHaveProperty("deferredUntil");
  });
});

it("revives stranded running and queued discoveries before older completed handoffs", async () => {
  const member = await createMember();
  const now = new Date();
  const completedAt = new Date(now.getTime() - 24 * 60 * 60_000);
  await insertManyWithShortcode(
    ctx.db,
    "run",
    Array.from({ length: 51 }, (_, index) => ({
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic member",
      actorEmail: "synthetic-member@example.test",
      ledgerPartyId: member.id,
      actorLedgerPartyShortcode: member.shortcode,
      purpose: "mail_discovery" as const,
      status: "completed" as const,
      trigger: "scheduled" as const,
      endedAt: new Date(completedAt.getTime() + index * 1000),
      updatedAt: new Date(completedAt.getTime() + index * 1000),
      progress: mailboxDiscoveryProgress.parse({
        attempt: 1,
        phase: "completed",
      }),
    })),
  );

  const runningId = await mailRun({ status: "running" });
  const queuedId = await mailRun({
    status: "paused",
    failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
  });
  const staleAt = new Date(now.getTime() - 180_000);
  await getDb(ctx.db)
    .update(run)
    .set({ updatedAt: staleAt })
    .where(eq(run.id, runningId));
  await getDb(ctx.db)
    .update(run)
    .set({ updatedAt: new Date(staleAt.getTime() - 60_000) })
    .where(eq(run.id, queuedId));

  const { env, send } = makeQueue();
  expect(
    await withCfEnv(env, () => reconcileOrphanedHostedRuns(ctx.db, now)),
  ).toBe(50);

  const revivedIds = stepSends(send).map(
    ([message]) => (message as { runId: string }).runId,
  );
  expect(revivedIds[0]).toBe(runningId);
  expect(revivedIds[1]).toBe(queuedId);
  expect(revivedIds).toHaveLength(50);
});

// Failure: the look for more mail timed out after an import had completed, so
// no receipt was admitted, and the redelivery found the Run already ended.
it.each([
  "hasEmailReadyForMailImport",
  "hasPrioritySenderRecheckCandidates",
] as const)(
  "still admits receipts after an import when %s fails",
  async (probe) => {
    const member = await createMember();
    await atHouseholdTime(NOON, async () => {
      const id = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_import",
        trigger: "manual",
        cause: "member_request",
        execution: false,
        status: "running",
      });
      await getDb(ctx.db)
        .update(run)
        .set({
          dispatchEventId: crypto.randomUUID(),
          coordinatorStartedAt: new Date(),
        })
        .where(eq(run.id, id));
      vi.spyOn(coordinatorHost, "loadCoordinatorRuntime").mockResolvedValue(
        fromPartial({
          deliverPurchaseDispatch: async () => undefined,
          coordinatorEnvironment: () => ({
            coordinator: () => ({
              work: async () => {
                await getDb(ctx.db)
                  .update(run)
                  .set({ status: "completed", endedAt: new Date() })
                  .where(eq(run.id, id));
                return { state: "idle" };
              },
            }),
          }),
        }),
      );
      const look = vi
        .spyOn(mailImportRun, probe)
        .mockRejectedValue(new Error("synthetic statement timeout"));
      const receipts = vi
        .spyOn(purchaseGap, "admitReceipts")
        .mockResolvedValue(0);
      const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
      await expect(
        withCfEnv(
          {
            ...makeQueue().env,
            CRON_GATE: fromPartial({
              idFromName: () => fromPartial({}),
              get: () => gate,
            }),
          },
          () =>
            executeRunStepJob(ctx.db, { runId: id, purpose: "mail_import" }),
        ),
      ).resolves.toMatchObject({ status: "terminal", runStatus: "completed" });
      expect(look).toHaveBeenCalledOnce();
      expect(receipts).toHaveBeenCalledExactlyOnceWith(ctx.db, false, {
        purchaseIds: [],
        ledgerPartyIds: [member.id],
      });
    });
  },
);

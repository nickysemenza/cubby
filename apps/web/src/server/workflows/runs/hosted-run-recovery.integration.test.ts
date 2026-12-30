import type { RunId } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  MAIL_DISCOVERY_ADMISSION_WAIT,
} from "@cubby/schemas/mailbox-research";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import type { ShopRead, ShopOrders } from "~/domains/shop/server/policy/read";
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
import { parseBackgroundJobMessage } from "~/server/worker/background-jobs";
import { reconcileOrphanedHostedRuns } from "~/server/workflows/catch-up";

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
  await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic discovery member",
    kind: "member",
    userId: ctx.actor.userId,
  });
}

async function mailRun({
  status = "running",
  failureCode = null,
  released = false,
}: {
  status?: typeof run.$inferSelect.status;
  failureCode?: string | null;
  released?: boolean;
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
          discoveryScope: { kind: "mailbox", mode: "new_mail" },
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
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: "run_step", reason: "quiet_hours" }),
    expect.objectContaining({ delaySeconds: expect.any(Number) }),
  );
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
    await createMember();
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "shop_sync",
      trigger: "manual",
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
    await createMember();
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "shop_sync",
      trigger: "manual",
      execution: false,
      input: { kind: "shop_sync", mode: "backfill", scope: "all" },
    });
    const searchOrders = vi.fn(async (): Promise<ShopRead<ShopOrders>> => ({
      ok: true,
      data: { orders: [], shipments: [], pagination: { has_next_page: false } },
    }));
    const account = fromPartial<ExternalAccountRpc>({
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
    expect(nightQueue.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: "run_step",
        runId: memberRunId,
        purpose: "mail_discovery",
      }),
      { delaySeconds: expectedMorningSeconds },
    );
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

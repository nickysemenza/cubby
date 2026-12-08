import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { BACKGROUND_TASK_MESSAGE_VERSION } from "@cubby/schemas/queue-messages";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, expect, it, vi } from "vitest";

import { quietHoursEnd } from "~/lib/household-date";
import { setCfEnv } from "~/server/cf-env";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { machineryHandlers } from "~/server/domains/work/operations/machinery.server";
import { workQueueHandlers } from "~/server/domains/work/operations/work-queue.server";
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import { readKernelHealth } from "~/server/domains/work/repo/kernel-diagnostics";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import { systemPrincipal } from "~/server/http/authenticate";
import { runDispatchedPass, runProductionKernel } from "~/server/kernel/api";
import { claimScopes, nextWakeSql } from "~/server/kernel/claim";
import { defineModule, defineReconciler } from "~/server/kernel/declare";
import { productionKernel } from "~/server/kernel/kernel";
import { createKernel } from "~/server/kernel/kernel";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";
import { CRON_SCHEDULES } from "~/server/worker-identity";
import { handleBackgroundQueueBatch } from "~/server/workflows/background-tasks/consume";
import { drainPass, readDrainProgress } from "~/server/workflows/drain-pass";

import { startMailCheck } from "./mail-check";
import { handleScheduledInvocation } from "./scheduled";

const ctx = withTestDb();

const night = () =>
  vi.stubGlobal(
    Symbol.for("cubby.test.admission-clock-offset"),
    Date.parse("2026-01-15T10:00:00Z") - Date.now(),
  );

afterEach(() => {
  setCfEnv(undefined);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("keeps idle nights database-free and reaches local 07:00 across both DST changes", async () => {
  for (const [instant, morning] of [
    ["2026-03-08T07:00:00Z", "2026-03-08T14:00:00.000Z"],
    ["2026-11-01T06:00:00Z", "2026-11-01T15:00:00.000Z"],
  ]) {
    const at = new Date(instant!);
    vi.useFakeTimers({ toFake: ["Date"], now: at });
    expect(quietHoursEnd(at)?.toISOString()).toBe(morning);
    const watchdogTick = vi.fn();
    const machineryStub = fromPartial({ watchdogTick });
    await handleScheduledInvocation(
      { scheduledTime: +at, cron: CRON_SCHEDULES.mailCheck },
      fromPartial<Env>({
        CF_VERSION_METADATA: { id: "synthetic" },
        HOUSEHOLD_MACHINERY: {
          idFromName: (name: string) =>
            name as unknown as ReturnType<
              Env["HOUSEHOLD_MACHINERY"]["idFromName"]
            >,
          get: () => machineryStub,
          getByName: () => machineryStub,
        },
      }),
    );
    expect(watchdogTick).not.toHaveBeenCalled();
    vi.useRealTimers();
  }
});

it("delegates daytime cron ticks to HouseholdMachineryDO.watchdogTick and deduplicates duplicate checks", async () => {
  const machinery = new HouseholdMachineryFake();
  setCfEnv(fromPartial<Env>({ HOUSEHOLD_MACHINERY: machinery.namespace }));

  const daytime = new Date("2026-01-15T18:00:00Z");
  vi.stubGlobal(Symbol.for("cubby.test.admission-clock-offset"), 0);
  vi.useFakeTimers({ toFake: ["Date"], now: daytime });
  const watchdogSpy = vi.spyOn(machinery, "watchdogTick");
  await handleScheduledInvocation(
    { scheduledTime: +daytime, cron: CRON_SCHEDULES.mailCheck },
    fromPartial<Env>({
      CF_VERSION_METADATA: { id: "synthetic" },
      HOUSEHOLD_MACHINERY: machinery.namespace,
    }),
  );
  expect(watchdogSpy).toHaveBeenCalledWith(+daytime);
  for (const name of [
    "shop.discovery",
    "purchase.mailbox-discovery",
    "purchase.recorded-order-history",
    "oauth.prune",
    "product.cover-lookup",
  ]) {
    const entry = await machinery.getScheduledPass(name);
    expect(entry).not.toBeNull();
    expect(entry?.state).not.toBe("idle");
  }
  // probe.release and funding.resume are gated on DO waiting state when nothing is parked.
  expect(await machinery.getScheduledPass("probe.release")).toBeNull();
  expect(await machinery.getScheduledPass("funding.resume")).toBeNull();

  // startMailCheck respects the already-admitted slot in HouseholdMachineryDO.
  const check = { day: "2026-01-15", scheduledKey: "2026-01-15/07" };
  expect(await startMailCheck(ctx.db, check)).toMatchObject({ started: false });

  // Once a probe or funding wait is recorded, the next daytime slot schedules both passes.
  await machinery.noteParkedCause("probe", +daytime);
  await machinery.noteParkedCause("funding", +daytime);
  const evening = new Date("2026-01-16T03:00:00Z"); // 19:00 PST
  vi.setSystemTime(evening);
  await machinery.watchdogTick(+evening);
  expect((await machinery.getScheduledPass("probe.release"))?.state).toBe(
    "due",
  );
  expect((await machinery.getScheduledPass("funding.resume"))?.state).toBe(
    "due",
  );
  vi.useRealTimers();
});

it("joins one explicit overnight drain, then leaves new routine work for daylight", async () => {
  night();
  const machinery = new HouseholdMachineryFake();
  const sendBatch = vi.fn(async () => {});
  setCfEnv(
    fromPartial<Env>({
      BACKGROUND_QUEUE: { sendBatch },
      DB_FRESHNESS: new DatabaseFreshnessFake().namespace,
      HOUSEHOLD_MACHINERY: machinery.namespace,
    }),
  );
  await machinery.schedulePass({
    name: "retention",
    key: "synthetic-first",
    routine: true,
  });
  expect(await runProductionKernel(ctx.db, { budgetMs: 1_000 })).toEqual({
    ran: 0,
    exhausted: false,
  });
  const call = (agentId?: string) => {
    const context = buildKernelContext(ctx.db, ctx.actor.userId);
    return machineryHandlers.operations.drainNow({
      data: {},
      request: {
        principal: systemPrincipal({
          ...context,
          actorContext: { ...context.actorContext, agentId },
        }),
        headers: new Headers(),
        signal: new AbortController().signal,
      },
    });
  };
  expect(await call("pi:synthetic")).toMatchObject({ ok: false });
  expect(await readDrainProgress(ctx.db)).toBeNull();
  const first = await call();
  const second = await call();
  const requests = [first, second];
  const progress = await readDrainProgress(ctx.db);
  expect(progress).toMatchObject({ phase: "admitting", processed: 0 });
  expect(requests).toContainEqual(
    expect.objectContaining({
      ok: true,
      data: { id: progress?.id, existing: false },
    }),
  );
  expect(requests).toContainEqual(
    expect.objectContaining({
      ok: true,
      data: { id: progress?.id, existing: true },
    }),
  );

  // Claim and dispatch the drain pass through the background queue consumer.
  const due = machinery.claimDuePasses();
  const drainTarget = due.find((item) => item.name === drainPass.name);
  expect(drainTarget).toBeDefined();
  expect(
    machinery.claimDuePasses().find((item) => item.name === drainPass.name),
  ).toBeUndefined();

  const ack = vi.fn();
  await handleBackgroundQueueBatch(
    ctx.db,
    {
      queue: "cubby-background",
      messages: [
        {
          body: {
            version: BACKGROUND_TASK_MESSAGE_VERSION,
            queueType: "background",
            admitted: true,
            dispatchPasses: [drainTarget!],
          },
          ack,
          retry: vi.fn(),
        },
      ],
    },
    {
      captureException: (error) => {
        throw error;
      },
    },
  );
  expect(ack).toHaveBeenCalledTimes(1);
  expect(await readDrainProgress(ctx.db)).toMatchObject({
    id: progress?.id,
    phase: "idle",
  });

  // New routine work scheduled afterward remains gated until daylight.
  await machinery.schedulePass({
    name: "retention",
    key: "synthetic-later",
    routine: true,
  });
  expect(
    machinery.claimDuePasses().find((item) => item.key === "synthetic-later"),
  ).toBeUndefined();
});

it("surfaces exhausted snapshot retry state and runs member-promoted passes during quiet hours", async () => {
  night();
  const machinery = new HouseholdMachineryFake();
  setCfEnv(fromPartial<Env>({ HOUSEHOLD_MACHINERY: machinery.namespace }));
  const { registry } = await productionKernel();
  const pass = registry.passes.get("derived.snapshot")!;
  const saved = { startedAt: "2026-01-15T17:00:00.000Z", pages: 10 };

  await requestDerivedRebuild(ctx.db, { force: false });
  expect(await machinery.getScheduledPass("derived.snapshot")).toMatchObject({
    waitCause: "quiet_hours",
    attempts: 0,
  });
  expect(machinery.claimDuePasses()).toEqual([]);

  // Member-requested rebuild promotes the routine pass immediately.
  await requestDerivedRebuild(ctx.db);
  const promoted = machinery
    .claimDuePasses()
    .find((item) => item.name === pass.name);
  expect(promoted).toBeDefined();

  // Simulate an exhausted snapshot failing again on its automatic retry.
  const row = machinery.passes.get(`${pass.name}\u0000default`)!;
  row.cursor = saved;
  row.attempts = 5;
  row.maxAttempts = 5;
  row.state = "running";
  row.claimToken = promoted!.token;
  const retry = createKernel([
    defineModule({
      name: "synthetic.snapshot-retry",
      passes: [
        {
          ...pass,
          run: async (_db, cursor, claim) => {
            expect(cursor).toMatchObject(saved);
            expect(claim.retryingExhausted).toBe(true);
            throw new Error("Synthetic persistent snapshot failure");
          },
        },
      ],
    }),
  ]);
  expect(await runDispatchedPass(ctx.db, retry.registry, promoted!)).toBe(true);
  const afterFailure = await machinery.getScheduledPass(pass.name);
  expect(afterFailure).toMatchObject({
    state: "waiting",
    attempts: 6,
    claimToken: null,
  });
  expect(Date.parse(afterFailure!.nextDueAt!) - Date.now()).toBeGreaterThan(
    59 * 60_000,
  );
  const { groups } = await readBackgroundWork(ctx.db, ctx.actor, {
    summary: true,
  });
  expect(groups).toContainEqual(
    expect.objectContaining({
      label: "derived snapshot",
      nextEligibleAt: expect.any(String),
    }),
  );
  expect((await readKernelHealth(ctx.db, new Date())).stuckGroups).toEqual([
    {
      type: "pass",
      kind: pass.name,
      reason: "attempt_limit_retrying",
      count: 1,
    },
  ]);

  // Member retry resets an exhausted retention pass and makes it claimable during quiet hours.
  await machinery.schedulePass({
    name: "retention",
    key: "default",
    routine: true,
  });
  const retentionRow = machinery.passes.get("retention\u0000default")!;
  retentionRow.state = "failed";
  retentionRow.attempts = 5;
  retentionRow.maxAttempts = 5;
  retentionRow.lastError = "Synthetic failure";
  await expect(
    workQueueHandlers.operations.retry({
      data: { type: "pass", kind: "retention", key: "default" },
      request: {
        principal: systemPrincipal(
          buildKernelContext(ctx.db, ctx.actor.userId),
        ),
        headers: new Headers(),
        signal: new AbortController().signal,
      },
    }),
  ).resolves.toMatchObject({ ok: true, data: { retried: true } });
  expect(
    machinery.claimDuePasses().find((item) => item.name === "retention"),
  ).toBeDefined();
});

it("wakes an exhausted scope, keeps its cooldown on redirty and fences a lapsed revival", async () => {
  const scope = { kind: "fields", key: "synthetic:hourly-scope" };
  let failing = true;
  const kernel = createKernel([
    defineModule({
      name: "synthetic.scope-retry",
      reconcilers: [
        defineReconciler({
          scope: scope.kind,
          lane: "catalog",
          version: 1,
          reads: [],
          writes: [],
          load: async (_reads, keys) => new Map(keys.map((key) => [key, key])),
          reconcile: (_key, c) => {
            if (failing) throw new Error("Synthetic reconciliation failure");
            return c.done();
          },
        }),
      ],
    }),
  ]);
  const q = repositoryQueries(ctx.db);
  await q.execute(sql`INSERT INTO "ScopeDirty"
    ("scopeKind", "scopeKey", lane, reason, attempts, "admittedAt", "claimToken", "claimDeadline")
    VALUES (${scope.kind}, ${scope.key}, ${"catalog"}, 'synthetic', 3, now(), gen_random_uuid(), now())`);
  const run = () => kernel.run(ctx.db, { budgetMs: 1_000 });
  const next = await nextWakeSql(kernel.registry);
  const makeDue = () =>
    q.execute(
      sql`UPDATE "ScopeDirty" SET "availableAt" = now() WHERE "scopeKey" = ${scope.key}`,
    );
  const claim = () => claimScopes(q, kernel.registry, "catalog", 1);
  const state = async () =>
    (
      await q.execute<{ attempts: number; hourly: boolean; hasWake: boolean }>(
        sql`SELECT attempts, "availableAt" > now() + interval '59 minutes' AS hourly,
        ${next} = "availableAt" AS "hasWake" FROM "ScopeDirty" WHERE "scopeKey" = ${scope.key}`,
      )
    ).rows;

  await run();
  expect(await state()).toEqual([
    { attempts: 4, hourly: false, hasWake: true },
  ]);
  await makeDue();
  await run();
  await kernel.reconcileNow(ctx.db, [scope], { waitMs: 0 });
  expect(await state()).toEqual([{ attempts: 5, hourly: true, hasWake: true }]);
  expect(await claim()).toEqual([]);
  expect((await readKernelHealth(ctx.db, new Date())).stuckCount).toBe(0);
  expect(
    (await readBackgroundWork(ctx.db, ctx.actor, { summary: true })).groups,
  ).toContainEqual(
    expect.objectContaining({
      label: "Record reconciliation",
      reason: "Waiting for its next automatic retry",
      nextEligibleAt: expect.any(String),
    }),
  );

  await q.execute(
    sql`UPDATE "ScopeDirty" SET "waitCause" = ${kernelWaitCause.enum.rate_limit} WHERE "scopeKey" = ${scope.key}`,
  );
  expect(
    (await readBackgroundWork(ctx.db, ctx.actor, { summary: true })).groups,
  ).toContainEqual(
    expect.objectContaining({ reason: "Waiting for a provider rate limit" }),
  );
  expect((await readKernelHealth(ctx.db, new Date())).stuckCount).toBe(0);
  await makeDue();
  expect((await Promise.all([claim(), claim()])).flat()).toHaveLength(1);
  await q.execute(
    sql`UPDATE "ScopeDirty" SET "claimDeadline" = now() WHERE "scopeKey" = ${scope.key}`,
  );
  expect(await claim()).toEqual([]);
  expect(await state()).toEqual([{ attempts: 6, hourly: true, hasWake: true }]);
  expect((await readKernelHealth(ctx.db, new Date())).stuckGroups).toEqual([
    {
      type: "scope",
      kind: scope.kind,
      reason: "attempt_limit_retrying",
      count: 1,
    },
  ]);

  await makeDue();
  await run();
  expect(await state()).toEqual([{ attempts: 6, hourly: true, hasWake: true }]);
  failing = false;
  await kernel.reconcileNow(ctx.db, [scope], { revive: ctx.actor, waitMs: 0 });
  expect(await state()).toEqual([]);
  expect((await readKernelHealth(ctx.db, new Date())).stuckCount).toBe(0);
});

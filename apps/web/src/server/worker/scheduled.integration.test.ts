import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { BACKGROUND_TASK_MESSAGE_VERSION } from "@cubby/schemas/queue-messages";
import { runStatus } from "@cubby/schemas/run-fields";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test-setup";
import { expect, it, vi } from "vitest";

import { quietHoursEnd } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { machineryHandlers } from "~/server/domains/work/operations/machinery.server";
import { workQueueHandlers } from "~/server/domains/work/operations/work-queue.server";
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import {
  readKernelDiagnostics,
  readKernelHealth,
} from "~/server/domains/work/repo/kernel-diagnostics";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import { systemPrincipal } from "~/server/http/authenticate";
import {
  createKernel,
  defineModule,
  defineReconciler,
  runProductionKernel,
} from "~/server/kernel/api";
import { claimPass, claimScopes, nextWakeSql } from "~/server/kernel/claim";
import { productionKernel } from "~/server/kernel/kernel";
import { runOnePass } from "~/server/kernel/pass";
import { readPasses, seedPass } from "~/server/kernel/pass.fixtures";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";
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

it("keeps idle nights database-free and reaches local 07:00 across both DST changes", async () => {
  for (const [instant, morning] of [
    ["2026-03-08T07:00:00Z", "2026-03-08T14:00:00.000Z"],
    ["2026-11-01T06:00:00Z", "2026-11-01T15:00:00.000Z"],
  ]) {
    const at = new Date(instant!);
    vi.useFakeTimers({ toFake: ["Date"], now: at });
    expect(quietHoursEnd(at)?.toISOString()).toBe(morning);
    await handleScheduledInvocation(
      { scheduledTime: +at, cron: CRON_SCHEDULES.mailCheck },
      fromPartial<Env>({ CF_VERSION_METADATA: { id: "synthetic" } }),
    );
    vi.useRealTimers();
  }
});

it("recovers an import without a Pass and files one set of daytime mail work for a duplicate check", async () => {
  await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic funding member",
    kind: "member",
    userId: ctx.actor.userId,
  });
  const runId = await ensureRun(ctx.db, ctx.actor, {
    purpose: "mail_import",
    trigger: "scheduled",
    execution: false,
  });
  await repositoryQueries(ctx.db).execute(sql`
    UPDATE "Run" SET status=${runStatus.enum.paused_auth}, "failureCode"='execution_limit',
      "updatedAt"=now()-interval '1 minute' WHERE id=${runId}::uuid`);
  expect(await readPasses(ctx.db, { runId })).toHaveLength(0);

  const check = { day: "2026-01-15", scheduledKey: "2026-01-15/07" };
  expect(await startMailCheck(ctx.db, check)).toMatchObject({ started: true });
  expect(await readPasses(ctx.db, { runId })).toMatchObject([
    { name: "run.execute", doneAt: null, cursor: { coordinator: true } },
  ]);
  expect(await startMailCheck(ctx.db, check)).toMatchObject({ started: false });
  expect(await readPasses(ctx.db, { runId })).toHaveLength(1);
  // Gap admission can claim its own Pass while the census still owes its first page.
  for (const name of [
    "purchase.discovery",
    "agent-work.admission",
    "purchase.recorded-order-history",
  ])
    expect(await readPasses(ctx.db, { name })).toMatchObject([
      { doneAt: null },
    ]);
  expect(
    await readPasses(ctx.db, { name: "purchase.mailbox-discovery" }),
  ).toHaveLength(1);
  await getDb(ctx.db).execute(
    sql`UPDATE "Pass" SET "doneAt"=now(),cursor='{"waitingFor":"No eligible member"}' WHERE name='agent-work.admission'`,
  );
  await startMailCheck(ctx.db, {
    day: "2026-01-15",
    scheduledKey: "2026-01-15/19",
  });
  expect(
    (await readKernelDiagnostics(ctx.db, ctx.actor)).agentAdmissionReason,
  ).toBe("No eligible member");
});

it("joins one explicit overnight drain, then leaves new routine work for daylight", async () => {
  night();
  const permit = {
    version: BACKGROUND_TASK_MESSAGE_VERSION,
    queueType: "background" as const,
  };
  const sendBatch = vi.fn(async () => {});
  setCfEnv(
    fromPartial<Env>({
      BACKGROUND_QUEUE: { sendBatch },
      DB_FRESHNESS: new DatabaseFreshnessFake().namespace,
    }),
  );
  try {
    await seedPass(ctx.db, { name: "retention", key: "synthetic-first" });
    const availableAt = new Date(Date.now() + 120_000);
    await seedPass(ctx.db, {
      name: "retention",
      key: "synthetic-retry",
      availableAt,
      admittedAt: new Date(),
      lastError: "Synthetic retry",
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
    const requests = await Promise.all([call(), call()]);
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
    // A second delivery cannot claim the active drain.
    await expect.poll(() => claimPass(ctx.db, [drainPass])).not.toBeNull();
    expect(await claimPass(ctx.db, [drainPass])).toBeNull();
    await getDb(ctx.db).execute(sql`
      UPDATE "Pass" SET "claimToken"=NULL, "claimDeadline"=NULL WHERE name=${drainPass.name}`);
    sendBatch.mockClear();

    const shortRetry = new Date(Date.now() + 40_000);
    await seedPass(ctx.db, {
      name: "agent-work.admission",
      key: "default",
      availableAt: shortRetry,
      cursor: { waitingFor: "Synthetic short wait" },
      transientFailures: 1,
    });
    const ack = vi.fn();
    const deliver = (at?: string) =>
      handleBackgroundQueueBatch(
        ctx.db,
        {
          queue: "cubby-background",
          messages: [
            { body: { ...permit, ...(at && { at }) }, ack, retry: vi.fn() },
          ],
        },
        {
          captureException: (error) => {
            throw error;
          },
        },
      );
    await deliver();
    expect(await readDrainProgress(ctx.db)).toMatchObject({
      id: progress?.id,
      phase: "draining",
    });
    expect(
      (await readPasses(ctx.db, { name: drainPass.name }))[0]?.availableAt,
    ).toEqual(shortRetry);
    expect(sendBatch).toHaveBeenCalledWith([
      {
        body: expect.objectContaining({ at: shortRetry.toISOString() }),
        delaySeconds: expect.any(Number),
      },
    ]);
    // Joining a parked drain rechecks mail and leaves the child's backoff intact.
    expect(await call()).toMatchObject({
      ok: true,
      data: { id: progress?.id, existing: true },
    });
    expect(
      (
        await readPasses(ctx.db, { name: drainPass.name })
      )[0]?.availableAt.getTime(),
    ).toBeLessThan(shortRetry.getTime());
    expect(
      (await readPasses(ctx.db, { name: "agent-work.admission" }))[0]
        ?.availableAt,
    ).toEqual(shortRetry);
    await getDb(ctx.db).execute(
      sql`UPDATE "Pass" SET "availableAt"=now() WHERE name='agent-work.admission'`,
    );
    sendBatch.mockClear();
    await deliver(shortRetry.toISOString());
    expect(ack).toHaveBeenCalledTimes(2);
    expect(await readDrainProgress(ctx.db)).toMatchObject({
      id: progress?.id,
      phase: "idle",
    });
    expect(
      (
        await readPasses(ctx.db, { name: "retention", key: "synthetic-first" })
      )[0]?.doneAt,
    ).toBeTruthy();
    expect(
      (await readPasses(ctx.db, { name: "mail.check" })).map(
        (pass) => pass.key,
      ),
    ).not.toContain("2026-01-15/07");
    expect(
      (
        await readPasses(ctx.db, { name: "retention", key: "synthetic-retry" })
      )[0],
    ).toMatchObject({ availableAt, doneAt: null });
    expect(sendBatch).toHaveBeenCalledWith([
      {
        body: expect.objectContaining({ at: availableAt.toISOString() }),
        delaySeconds: expect.any(Number),
      },
    ]);

    await seedPass(ctx.db, { name: "retention", key: "synthetic-later" });
    expect(await runProductionKernel(ctx.db, { budgetMs: 1_000 })).toEqual({
      ran: 0,
      exhausted: false,
    });
  } finally {
    setCfEnv(undefined);
    vi.unstubAllGlobals();
  }
});

it("continues a claimed page at night while independent follow-on work waits for morning", async () => {
  const { registry } = await productionKernel();
  const pass = registry.passes.get("retention")!;
  await seedPass(ctx.db, { name: pass.name, key: "synthetic" });
  const started = await claimPass(ctx.db, [pass]);
  expect(started?.key).toBe("synthetic");
  await getDb(ctx.db).execute(
    sql`UPDATE "Pass" SET "claimToken"=NULL, "claimDeadline"=NULL WHERE key='synthetic'`,
  );
  night();
  await requestDerivedRebuild(ctx.db, { force: false });
  const passes = [...registry.passes.values()];
  expect((await claimPass(ctx.db, passes))?.name).toBe("retention");
  expect(await claimPass(ctx.db, passes)).toBeNull();
  vi.unstubAllGlobals();
  expect((await claimPass(ctx.db, passes))?.name).toBe("derived.snapshot");
});

it("resumes an exhausted snapshot at its next eligible time", async () => {
  const { registry } = await productionKernel();
  const pass = registry.passes.get("derived.snapshot")!;
  const saved = { startedAt: "2026-01-15T17:00:00.000Z", pages: 10 };
  const snapshot = { name: pass.name, key: "default" };
  await seedPass(ctx.db, {
    ...snapshot,
    cursor: saved,
    attempts: 4,
    claimToken: crypto.randomUUID(),
    claimDeadline: new Date(Date.now() - 60_000),
    admittedAt: new Date(),
  });

  expect(await claimPass(ctx.db, [pass])).toBeNull();
  const assertWait = async (attempts: number) => {
    const [row] = await readPasses(ctx.db, snapshot);
    expect(row).toMatchObject({ attempts, claimToken: null });
    expect(row!.availableAt.getTime() - Date.now()).toBeGreaterThan(
      59 * 60_000,
    );
    expect(await claimPass(ctx.db, [pass])).toBeNull();
    const { groups } = await readBackgroundWork(ctx.db, ctx.actor, {
      summary: true,
    });
    expect(groups).toContainEqual(
      expect.objectContaining({
        label: "derived snapshot",
        reason:
          attempts === 5
            ? "Waiting for its next automatic retry"
            : "Still failing · waiting for its next automatic retry",
        nextEligibleAt: expect.any(String),
      }),
    );
  };
  await assertWait(5);
  expect((await readKernelHealth(ctx.db, new Date())).stuckCount).toBe(0);
  await requestDerivedRebuild(ctx.db, { force: false });
  await assertWait(5);

  const makeDue = () =>
    getDb(ctx.db).execute(sql`
    UPDATE "Pass" SET "availableAt" = now() WHERE name = ${pass.name} AND key = ${snapshot.key}
  `);
  await makeDue();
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
  expect(await runOnePass(ctx.db, retry.registry)).toBe(true);
  await assertWait(6);
  expect((await readKernelHealth(ctx.db, new Date())).stuckGroups).toEqual([
    {
      type: "pass",
      kind: pass.name,
      reason: "attempt_limit_retrying",
      count: 1,
    },
  ]);

  await makeDue();
  expect(await claimPass(ctx.db, [pass])).toMatchObject({
    attempts: 6,
    cursor: saved,
    retryingExhausted: true,
  });
  await getDb(ctx.db).execute(sql`
    UPDATE "Pass" SET "claimDeadline" = now() - interval '1 second'
    WHERE name = ${pass.name} AND key = ${snapshot.key}
  `);
  expect(await claimPass(ctx.db, [pass])).toBeNull();
  await assertWait(6);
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

it("runs member-promoted routine Passes during quiet hours", async () => {
  night();
  const { registry } = await productionKernel();
  const passes = [...registry.passes.values()];
  const snapshot = { name: "derived.snapshot", key: "default" };
  await requestDerivedRebuild(ctx.db, { force: false });
  expect(await claimPass(ctx.db, passes)).toBeNull();

  await requestDerivedRebuild(ctx.db);
  expect(await claimPass(ctx.db, passes)).toMatchObject({
    ...snapshot,
    routine: false,
    cursor: expect.not.objectContaining({
      memberRequestedAt: expect.anything(),
    }),
  });
  await seedPass(ctx.db, {
    ...snapshot,
    cursor: { startedAt: "2000-01-01T00:00:00.000", memberRequestedAt: "x" },
    doneAt: new Date(),
  });
  await requestDerivedRebuild(ctx.db, { force: false });
  const [automatic] = await readPasses(ctx.db, snapshot);
  expect(automatic?.cursor).not.toHaveProperty("memberRequestedAt");
  expect(await claimPass(ctx.db, passes)).toBeNull();

  await seedPass(ctx.db, {
    name: "retention",
    key: "default",
    attempts: 5,
    maxAttempts: 5,
    lastError: "Synthetic failure",
  });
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
  expect(await claimPass(ctx.db, passes)).toMatchObject({
    name: "retention",
    routine: false,
  });
});

import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test-setup";
import { expect, it, vi } from "vitest";

import { quietHoursEnd } from "~/lib/household-date";
import { getDb } from "~/server/db/helpers/core";
import { workQueueHandlers } from "~/server/domains/work/operations/work-queue.server";
import { readKernelDiagnostics } from "~/server/domains/work/repo/kernel-diagnostics";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import { systemPrincipal } from "~/server/http/authenticate";
import { claimPass } from "~/server/kernel/claim";
import { productionKernel } from "~/server/kernel/kernel";
import { readPasses, seedPass } from "~/server/kernel/pass.fixtures";
import { CRON_SCHEDULES } from "~/server/worker-identity";
import { signalDaytimeAgentAdmission } from "~/server/workflows/purchase-dispatch-pass";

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

it("files one set of daytime mail work for a duplicate check", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-16T07:05:00Z") });
  try {
    await signalDaytimeAgentAdmission(ctx.db);
    expect(
      await readPasses(ctx.db, { name: "agent-work.admission" }),
    ).toHaveLength(0);
    vi.setSystemTime(new Date("2026-01-16T16:05:00Z"));
    await signalDaytimeAgentAdmission(ctx.db);
    expect(
      await readPasses(ctx.db, { name: "agent-work.admission" }),
    ).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
  expect(await startMailCheck(ctx.db, "2026-01-15/07")).toBe(true);
  expect(await startMailCheck(ctx.db, "2026-01-15/07")).toBe(false);
  // Gap admission can claim its own Pass while the census still owes its first page.
  for (const name of ["purchase.discovery", "agent-work.admission"])
    expect(await readPasses(ctx.db, { name })).toMatchObject([
      { doneAt: null },
    ]);
  expect(
    await readPasses(ctx.db, { name: "purchase.mailbox-discovery" }),
  ).toHaveLength(1);
  await getDb(ctx.db).execute(
    sql`UPDATE "Pass" SET "doneAt"=now(),cursor='{"waitingFor":"No eligible member"}' WHERE name='agent-work.admission'`,
  );
  await startMailCheck(ctx.db, "2026-01-15/19");
  expect(
    (await readKernelDiagnostics(ctx.db, ctx.actor)).agentAdmissionReason,
  ).toBe("No eligible member");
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

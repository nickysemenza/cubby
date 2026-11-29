import {
  WORK_WINDOW_SCHEDULE,
  upcomingWorkWindows,
  resolveWorkWindows,
} from "@cubby/schemas/kernel/work-windows";
import {
  backgroundTaskMessageSchema,
  type BackgroundTaskMessageInput,
} from "@cubby/schemas/queue-messages";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test-setup";
import { expect, it, vi } from "vitest";

import { getDb } from "~/server/db/helpers/core";
import { workQueueHandlers } from "~/server/domains/work/operations/work-queue.server";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import { systemPrincipal } from "~/server/http/authenticate";
import { claimPass } from "~/server/kernel/claim";
import { productionKernel } from "~/server/kernel/kernel";
import { openWorkWindowOnce } from "~/server/kernel/pass";
import { readPasses, seedPass } from "~/server/kernel/pass.fixtures";
import { CRON_SCHEDULES } from "~/server/worker-identity";
import { handleBackgroundQueueBatch } from "~/server/workflows/background-tasks/consume";
import { publishBackgroundTasks } from "~/server/workflows/background-tasks/publish";

import { handleScheduledInvocation } from "./scheduled";

const ctx = withTestDb();

// The next real openings. The Worker's clock is faked ahead to them and never
// behind database time, so times it writes stay in the database's future.
const upcoming = upcomingWorkWindows(new Date(), 4).filter(
  (window) => window.start.getTime() > Date.now(),
);
/** The next window without daily maintenance. */
const EVENING = upcoming
  .find((window) => !window.opens.includes("maintenance.daily"))!
  .start.getTime();
/** The next window that also starts daily maintenance. */
const MORNING = upcoming
  .find((window) => window.opens.includes("maintenance.daily"))!
  .start.getTime();

/** Deliver the minute cron for `scheduledTime`, `lateMs` after it fires. */
const tick = (
  scheduledTime: number,
  options: {
    lateMs?: number;
    connectionString?: string;
    queue?: Env["BACKGROUND_QUEUE"];
  } = {},
) => {
  // Only the Worker's clock moves; database time stays real.
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(scheduledTime + (options.lateMs ?? 1_000));
  return handleScheduledInvocation(
    { scheduledTime, cron: CRON_SCHEDULES.workWindows },
    fromPartial<Env>({
      DB_FRESHNESS: {
        getByName: () => ({
          acknowledgeOpening: async () => {},
          scheduledOpening: async (tick: number) => {
            const window = resolveWorkWindows(new Date(tick)).current;
            return window && Date.now() < window.admitUntil.getTime()
              ? {
                  window,
                  schedule: { version: 1, windows: WORK_WINDOW_SCHEDULE },
                }
              : null;
          },
        }),
      },
      HYPERDRIVE_BACKGROUND: {
        connectionString: options.connectionString ?? ctx.databaseUrl,
      },
      BACKGROUND_QUEUE: options.queue,
      CF_VERSION_METADATA: { id: "synthetic-version" },
    }),
  );
};
const tickEvening = () => tick(EVENING);

const requestPurchaseDiscovery = () =>
  publishBackgroundTasks(
    ctx.db,
    [
      {
        kind: "maintenance.purchase-discovery",
        requestedAt: "2026-01-15T14:00:00.000Z",
      },
    ],
    { source: "synthetic-test" },
  );

// Both daily jobs must be attempted and their failures must reject the event.
// A connection-local search path supplies real PostgreSQL failures without
// changing the leased database's schema or affecting other connections.
it("rejects daily completion with both independent database failures", async () => {
  const connection = new URL(ctx.databaseUrl);
  connection.searchParams.set("options", "-c search_path=pg_catalog");
  const applicationName = "synthetic-scheduled-maintenance";
  connection.searchParams.set("application_name", applicationName);
  try {
    await expect(
      tick(MORNING, {
        connectionString: connection.toString(),
      }),
    ).rejects.toMatchObject({
      name: "AggregateError",
      message: "Daily maintenance failed",
      errors: [expect.any(Error), expect.any(Error)],
    });
  } finally {
    // Pool shutdown can finish before PostgreSQL removes its closing backend.
    // Drain only this invocation's tagged sessions before fixture reset.
    await expect
      .poll(
        async () => {
          const remaining = await getDb(ctx.db).execute<{ pid: number }>(sql`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = ${applicationName}
      `);
          return remaining.rows;
        },
        { timeout: 1000 },
      )
      .toEqual([]);
  }
});

it("recovers a failed opening through a later queue delivery", async () => {
  const window = upcoming.find((entry) => entry.start.getTime() === EVENING)!;
  const bodies: BackgroundTaskMessageInput[] = [];
  const queue = fromPartial<Env["BACKGROUND_QUEUE"]>({
    async sendBatch(messages: Iterable<{ body: unknown }>) {
      for (const message of messages)
        bodies.push(backgroundTaskMessageSchema.parse(message.body));
    },
  });
  const broken = new URL(ctx.databaseUrl);
  broken.searchParams.set("options", "-c search_path=pg_catalog");
  await expect(
    tick(EVENING, { queue, connectionString: broken.toString() }),
  ).rejects.toThrow("Work window opening failed");
  const retry = bodies.find((body) => body.opening === window.occurrence);
  expect(retry).toMatchObject({ routine: true });
  vi.stubGlobal(Symbol.for("cubby.kernel.work-window"), () => window);
  const ack = vi.fn();
  await handleBackgroundQueueBatch(
    ctx.db,
    {
      queue: "cubby-background",
      messages: [{ body: retry, ack, retry: vi.fn() }],
    },
    {
      captureException(error) {
        throw error;
      },
    },
  );
  expect(ack).toHaveBeenCalledOnce();
  expect(await readPasses(ctx.db, { name: "work.window" })).toMatchObject([
    { key: window.occurrence },
  ]);
});

// Outside a window, and once a late invocation's window stops admitting
// routine claims, the cron must not open Postgres. An unreachable database
// proves it: any connection attempt would reject.
it("opens no database connection outside a work window or after its admission", async () => {
  const unreachable = "postgres://synthetic:synthetic@127.0.0.1:1/none";
  // The hours before and after a window, then the window delivered 39
  // minutes late.
  await expect(
    tick(EVENING - 3_600_000, { connectionString: unreachable }),
  ).resolves.toBeUndefined();
  await expect(
    tick(EVENING + 3_600_000, { connectionString: unreachable }),
  ).resolves.toBeUndefined();
  await expect(
    tick(EVENING, { lateMs: 39 * 60_000, connectionString: unreachable }),
  ).resolves.toBeUndefined();
});

// A wake sent to the queue can be lost after its intent commits. Nothing here
// delivers one: the next window's opening drains it, and the evening window
// requests mailbox planning without the daily pass.
it("recovers committed work whose wake was dropped at the next window opening", async () => {
  await requestPurchaseDiscovery();
  expect(
    await readPasses(ctx.db, { name: "purchase.mailbox-discovery" }),
  ).toHaveLength(1);
  await tickEvening();
  await expect(
    getDb(ctx.db).execute(
      sql`SELECT "doneAt" FROM "Pass" WHERE name = 'purchase.discovery'`,
      "objects",
    ),
  ).resolves.toMatchObject([{ doneAt: expect.any(String) }]);
});

it("leaves spent discovery parked through the evening opening and maintenance until Work retries it", async () => {
  const spent = { attempts: 3, maxAttempts: 3, lastError: "Synthetic failure" };
  const cursor = { censusStartedAt: "2026-01-15T13:00:00.000" };
  await seedPass(ctx.db, {
    name: "purchase.discovery",
    key: "default",
    cursor,
    ...spent,
  });
  await seedPass(ctx.db, {
    name: "email.purchase-discovery",
    key: "default",
    ...spent,
  });

  await tickEvening();
  await requestPurchaseDiscovery();
  const parked = await readPasses(ctx.db, { name: "purchase.discovery" });
  expect(parked).toMatchObject([{ ...spent, doneAt: null }]);
  expect(parked[0]?.cursor).toEqual(cursor);
  expect(
    await readPasses(ctx.db, { name: "email.purchase-discovery" }),
  ).toMatchObject([{ ...spent, doneAt: null }]);
  // Mailbox planning is requested by every new-mail window, census or not.
  expect(
    await readPasses(ctx.db, { name: "purchase.mailbox-discovery" }),
  ).toMatchObject([{ doneAt: expect.any(Date) }]);

  await expect(
    workQueueHandlers.operations.retry({
      data: { type: "pass", kind: "purchase.discovery", key: "default" },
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
    await readPasses(ctx.db, { name: "purchase.discovery" }),
  ).toMatchObject([{ attempts: 0, cursor, doneAt: null }]);
  expect(
    await readPasses(ctx.db, { name: "purchase.mailbox-discovery" }),
  ).toMatchObject([{ attempts: 0, doneAt: null }]);
  expect(
    await readPasses(ctx.db, { name: "email.purchase-discovery" }),
  ).toMatchObject([{ ...spent, doneAt: null }]);
});

// Duplicate or concurrent invocations of one occurrence start its Passes once;
// a failure part-way rolls back the occurrence with every start it made.
it("opens each window occurrence once, atomically with its starts", async () => {
  const { registry } = await productionKernel();
  const mailbox = registry.passes.get("purchase.mailbox-discovery")!;
  let runs = 0;
  const starts = async (tx: typeof ctx.db) => {
    runs++;
    await (await productionKernel()).startPass(tx, mailbox);
  };
  await expect(
    openWorkWindowOnce(ctx.db, "2026-01-15T19", async (tx) => {
      await starts(tx);
      throw new Error("Synthetic opening failure");
    }),
  ).rejects.toThrow("Synthetic opening failure");
  expect(await readPasses(ctx.db, { name: mailbox.name })).toEqual([]);
  expect(await readPasses(ctx.db, { name: "work.window" })).toEqual([]);

  const opened = await Promise.all([
    openWorkWindowOnce(ctx.db, "2026-01-15T19", starts),
    openWorkWindowOnce(ctx.db, "2026-01-15T19", starts),
  ]);
  expect(opened.sort()).toEqual([false, true]);
  expect(runs).toBe(2);
  expect(await readPasses(ctx.db, { name: mailbox.name })).toMatchObject([
    { cursor: null, doneAt: null },
  ]);
  expect(await readPasses(ctx.db, { name: "work.window" })).toMatchObject([
    { key: "2026-01-15T19", doneAt: expect.any(Date) },
  ]);
});

// A routine row overdue since yesterday is not claimable once the window
// stops admitting, while immediate work stays claimable throughout.
it("claims routine Passes only during a window's admission", async () => {
  const { registry } = await productionKernel();
  const passes = [...registry.passes.values()];
  const overdue = new Date(Date.now() - 24 * 3_600_000);
  await seedPass(ctx.db, {
    name: "retention",
    key: "default",
    availableAt: overdue,
  });
  await seedPass(ctx.db, {
    name: "calendar.invalidate",
    key: "synthetic-origin",
    cursor: { origin: "synthetic-origin", reason: "synthetic" },
    availableAt: overdue,
  });
  const now = Date.now();
  const window = (admitsForMs: number) => ({
    start: new Date(now - 39 * 60_000),
    end: new Date(now + admitsForMs + 90_000),
    admitUntil: new Date(now + admitsForMs),
    householdDate: "2026-01-15",
    occurrence: "2026-01-15T07",
    opens: [],
  });

  // 07:39: past admission, before the window ends.
  const closing = window(-30_000);
  expect(await claimPass(ctx.db, passes, closing)).toMatchObject({
    name: "calendar.invalidate",
    routine: false,
  });
  expect(await claimPass(ctx.db, passes, closing)).toBeNull();
  expect(await claimPass(ctx.db, passes, null)).toBeNull();
  expect(await claimPass(ctx.db, passes, window(60_000))).toMatchObject({
    name: "retention",
    routine: true,
  });
});

// A member's explicit rebuild or Work retry runs routine work outside a
// window; automatic cycles park, and the next one drops the promotion.
it("runs member-promoted routine Passes outside a window", async () => {
  const { registry } = await productionKernel();
  const passes = [...registry.passes.values()];
  const snapshot = { name: "derived.snapshot", key: "default" };
  await requestDerivedRebuild(ctx.db, { force: false });
  expect(await claimPass(ctx.db, passes, null)).toBeNull();

  await requestDerivedRebuild(ctx.db);
  expect(await claimPass(ctx.db, passes, null)).toMatchObject({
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
  expect(await claimPass(ctx.db, passes, null)).toBeNull();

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
  expect(await claimPass(ctx.db, passes, null)).toMatchObject({
    name: "retention",
    routine: false,
  });
});

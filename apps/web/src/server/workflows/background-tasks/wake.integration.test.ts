import {
  BACKGROUND_TASK_MESSAGE_VERSION,
  type BackgroundTaskMessage,
} from "@cubby/schemas/queue-messages";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setCfEnv } from "~/server/cf-env";
import type { DatabaseFreshnessRpc } from "~/server/db/freshness/rpc";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { startPass } from "~/server/kernel/api";
import { productionKernel } from "~/server/kernel/kernel";
import { seedPass } from "~/server/kernel/pass.fixtures";
import { kernelNextSql } from "~/server/kernel/runner";
import { handleQueueInvocation } from "~/server/worker/queue";

import { handleBackgroundQueueBatch } from "./consume";
import { clearDeliveredWakes, offerWake, wakeAt } from "./publish";

// Duplicate and stale permits must not clone wake chains.
describe("single pending future wake", () => {
  const ctx = withTestDb();
  afterEach(() => setCfEnv(undefined));

  it("retains an urgent deadline before enqueue and acknowledges its exact token after consumption", async () => {
    const sent: BackgroundTaskMessage[] = [];
    const retained = new Map<
      string,
      Parameters<DatabaseFreshnessRpc["armWakeRecovery"]>[0]
    >();
    const arm = vi.fn(
      async (input: Parameters<DatabaseFreshnessRpc["armWakeRecovery"]>[0]) => {
        retained.set(input.token, input);
      },
    );
    const ack = vi.fn(async (tokens: readonly string[]) => {
      // Consumer success includes clearing this permit's exact pending marker.
      const result = await repositoryQueries(ctx.db).execute<{
        at: string | null;
      }>(sql`SELECT at::text AS at FROM "KernelWake"`);
      expect(result.rows[0]?.at).toBeNull();
      for (const token of tokens) retained.delete(token);
    });
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          sendBatch: async (
            messages: Iterable<{ body: BackgroundTaskMessage }>,
          ) => {
            for (const { body } of messages) {
              const armed =
                body.recovery === undefined || retained.has(body.recovery);
              expect(armed).toBe(true);
              sent.push(body);
            }
          },
        },
        DB_FRESHNESS: {
          getByName: () =>
            fromPartial({ armWakeRecovery: arm, ackWakeRecovery: ack }),
        },
      }),
    );
    const at = new Date(Date.now() + 5 * 60_000);
    await offerWake(ctx.db, at, "synthetic.routine", { routine: true });
    expect(arm).not.toHaveBeenCalled();
    expect(sent[0]?.recovery).toBeUndefined();
    await offerWake(ctx.db, at, "synthetic.member-deadline");
    const permit = sent.at(-1);
    if (!permit?.recovery)
      throw new Error("Urgent permit lost its recovery token");
    expect(permit).toMatchObject({
      at: at.toISOString(),
    });
    expect(retained.get(permit.recovery)?.at).toBe(at.toISOString());
    const acknowledged = vi.fn();
    const retry = vi.fn();
    await handleBackgroundQueueBatch(
      ctx.db,
      {
        queue: "cubby-background",
        messages: [{ body: permit, ack: acknowledged, retry }],
      },
      {
        captureException: (error) => {
          throw error;
        },
      },
    );
    expect(ack).toHaveBeenCalledExactlyOnceWith([permit.recovery]);
    expect(retained.has(permit.recovery)).toBe(false);
    expect(acknowledged).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();

    const staleAt = new Date(at.getTime() - 1_000).toISOString();
    const replayId = crypto.randomUUID();
    const delayedToken = crypto.randomUUID();
    const ringToken = crypto.randomUUID();
    await offerWake(ctx.db, at, "synthetic.urgent-replay");
    await handleBackgroundQueueBatch(
      ctx.db,
      {
        queue: "cubby-background",
        messages: [
          {
            body: {
              version: BACKGROUND_TASK_MESSAGE_VERSION,
              queueType: "background",
              recoveryBatch: {
                id: replayId,
                wakes: [
                  { token: crypto.randomUUID(), at: staleAt },
                  { token: delayedToken, at: at.toISOString() },
                  { token: ringToken, ring: true },
                ],
              },
            },
            ack: acknowledged,
            retry,
          },
        ],
      },
      {
        captureException: (error) => {
          throw error;
        },
      },
    );
    expect(ack).toHaveBeenLastCalledWith(
      expect.arrayContaining([delayedToken, ringToken]),
      replayId,
    );
    expect(acknowledged).toHaveBeenCalledTimes(2);
    expect(retry).not.toHaveBeenCalled();
  });

  it("sends one permit per pending deadline, re-arms on its own delivery and ignores a past one", async () => {
    const sent: BackgroundTaskMessage[] = [];
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          sendBatch: async (
            messages: Iterable<{ body: BackgroundTaskMessage }>,
          ) => {
            for (const { body } of messages) sent.push(body);
          },
        },
      }),
    );
    const later = new Date(Date.now() + 10 * 60_000);
    const sooner = new Date(Date.now() + 5 * 60_000);

    // Two deliveries offering the same next deadline, and a later one.
    await offerWake(ctx.db, later, "synthetic.first");
    await offerWake(ctx.db, later, "synthetic.duplicate");
    await offerWake(
      ctx.db,
      new Date(later.getTime() + 60_000),
      "synthetic.late",
    );
    expect(sent.map((body) => body.at)).toEqual([later.toISOString()]);

    await offerWake(ctx.db, sooner, "synthetic.sooner");
    expect(sent.map((body) => body.at)).toEqual([
      later.toISOString(),
      sooner.toISOString(),
    ]);

    // The superseded permit leaves the pending one; the pending one's early
    // delivery clears it, so its deadline is offered again.
    await clearDeliveredWakes(ctx.db, [later.toISOString()]);
    await offerWake(ctx.db, sooner, "synthetic.stale");
    expect(sent).toHaveLength(2);
    await clearDeliveredWakes(ctx.db, [sooner.toISOString()]);
    await offerWake(ctx.db, sooner, "synthetic.early");
    expect(sent).toHaveLength(3);

    // A pending wake already past due (its permit lost) no longer blocks.
    await repositoryQueries(ctx.db).execute(
      sql`UPDATE "KernelWake" SET at = now() - interval '1 minute'`,
    );
    await offerWake(ctx.db, later, "synthetic.after-loss");
    expect(sent.at(-1)?.at).toBe(later.toISOString());

    // A deadline due before its writer commits sends nothing until the commit.
    const before = sent.length;
    await expect(
      withTransactionDatabase(ctx.db, async (tx) => {
        await wakeAt(new Date(Date.now() - 1), {
          source: "synthetic.rolled-back",
          db: tx,
        });
        expect(sent).toHaveLength(before);
        throw new Error("synthetic rollback");
      }),
    ).rejects.toThrow("synthetic rollback");
    expect(sent).toHaveLength(before);
  });

  it("offers no successor for due rows no runner claims", async () => {
    const sent: BackgroundTaskMessage[] = [];
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          sendBatch: async (
            messages: Iterable<{ body: BackgroundTaskMessage }>,
          ) => {
            for (const { body } of messages) sent.push(body);
          },
        },
      }),
    );
    const q = repositoryQueries(ctx.db);
    const next = async () =>
      (
        await q.execute<{ at: string | null }>(
          sql`SELECT (${await kernelNextSql((await productionKernel()).registry)})::text AS at`,
        )
      ).rows[0]?.at ?? null;
    const before = await next();
    // An exhausted Pass, a hosted Ask and an externally executed Ask, all due.
    await q.execute(sql`
      INSERT INTO "Pass" (name, key, cursor, attempts, "maxAttempts", "availableAt")
      VALUES ('retention', 'synthetic-exhausted', '{}'::jsonb, 5, 5, now() - interval '1 hour')`);
    for (const [hash, feature, producer, executor, hosted] of [
      ["synthetic-hosted", "purchase.agent-turn", "model", null, true],
      ["synthetic-external", "image.device", "image", "external", false],
    ] as const)
      await q.execute(sql`
        WITH ask AS (
          INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input, "maxAttempts", executor, hosted, "availableAt")
          VALUES (${hash}, ${feature}, ${producer}, '1', '{}'::jsonb, 3, ${executor}, ${hosted}, now() - interval '1 hour')
          RETURNING id
        ) INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey") SELECT id, 'fields', ${hash} FROM ask`);
    expect(await next()).toBe(before);

    // Starting the exhausted Pass again leaves it unclaimable and sends nothing.
    await startPass(ctx.db, "retention", { key: "synthetic-exhausted" });
    expect(await next()).toBe(before);
    expect(sent).toEqual([]);
  });
});

// Routine permits (ADR 0030) use their own slot and are skipped before the
// database outside a work window; nothing immediate may ride on them.
describe("routine permits", () => {
  const ctx = withTestDb();
  afterEach(() => setCfEnv(undefined));
  const capture = () => {
    const sent: { body: BackgroundTaskMessage; delaySeconds?: number }[] = [];
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          sendBatch: async (
            messages: Iterable<{
              body: BackgroundTaskMessage;
              delaySeconds?: number;
            }>,
          ) => {
            for (const message of messages) sent.push(message);
          },
        },
      }),
    );
    return sent;
  };
  const slots = async () =>
    (
      await repositoryQueries(ctx.db).execute<{
        at: string | null;
        routineAt: string | null;
      }>(
        sql`SELECT at::text AS at, "routineAt"::text AS "routineAt" FROM "KernelWake"`,
      )
    ).rows[0];
  const closeWindows = () =>
    Object.assign(globalThis, {
      [Symbol.for("cubby.kernel.work-window")]: () => null,
    });
  const delivery = (bodies: readonly unknown[]) => {
    const outcomes: string[] = [];
    return {
      outcomes,
      batch: {
        queue: "cubby-background" as const,
        messages: bodies.map((body, index) => ({
          body,
          ack: () => (outcomes[index] = "ack"),
          retry: () => (outcomes[index] = "retry"),
        })),
      },
    };
  };
  const routinePermit = {
    version: BACKGROUND_TASK_MESSAGE_VERSION,
    queueType: "background",
    routine: true,
  };

  it("never refuses or masks an immediate wake", async () => {
    const sent = capture();
    const sooner = new Date(Date.now() + 5 * 60_000);
    const later = new Date(Date.now() + 10 * 60_000);
    await offerWake(ctx.db, sooner, "synthetic.routine", { routine: true });
    await offerWake(ctx.db, later, "synthetic.routine-later", {
      routine: true,
    });
    await offerWake(ctx.db, later, "synthetic.immediate");
    expect(sent.map(({ body }) => [body.at, body.routine ?? false])).toEqual([
      [sooner.toISOString(), true],
      [later.toISOString(), false],
    ]);
    expect(sent[0]?.body.recovery).toBeUndefined();

    // Each delivery clears only its own slot.
    await clearDeliveredWakes(ctx.db, [sooner.toISOString()]);
    expect(await slots()).toMatchObject({ routineAt: expect.any(String) });
    await clearDeliveredWakes(ctx.db, [sooner.toISOString()], {
      routine: true,
    });
    expect(await slots()).toMatchObject({
      at: expect.any(String),
      routineAt: null,
    });
  });

  it("acknowledges a routine-only batch outside a window without opening the database", async () => {
    const checkPending = vi.fn(async (_token: string) => false);
    const checkReplay = vi.fn(async () => []);
    const env = fromPartial<Env>({
      DB_FRESHNESS: {
        getByName: () =>
          fromPartial({
            hasPendingWakeRecovery: checkPending,
            claimWakeRecoveryBatch: checkReplay,
          }),
      },
      HYPERDRIVE_BACKGROUND: {
        connectionString: "postgres://synthetic:synthetic@127.0.0.1:1/none",
      },
      CF_VERSION_METADATA: { id: "synthetic-version" },
    });
    const waitUntil = { waitUntil: () => undefined };
    closeWindows();
    const stale = delivery([routinePermit, routinePermit]);
    await handleQueueInvocation(stale.batch, env, waitUntil);
    expect(stale.outcomes).toEqual(["ack", "ack"]);

    const token = crypto.randomUUID();
    const immediate = {
      version: BACKGROUND_TASK_MESSAGE_VERSION,
      queueType: "background",
    };
    const staleRecovery = delivery([
      routinePermit,
      { ...immediate, recovery: token },
      {
        ...immediate,
        recoveryBatch: {
          id: crypto.randomUUID(),
          wakes: [{ token, ring: true }],
        },
      },
    ]);
    await handleQueueInvocation(staleRecovery.batch, env, waitUntil);
    expect(staleRecovery.outcomes).toEqual(["ack", "ack", "ack"]);
    expect(checkPending).toHaveBeenCalledExactlyOnceWith(token);
    expect(checkReplay).toHaveBeenCalledTimes(1);

    // An original permit in the batch reaches the kernel, which
    // here cannot connect, so the batch is retried rather than dropped.
    const live = crypto.randomUUID();
    checkPending.mockImplementation(
      async (candidate: string) => candidate === live,
    );
    const mixed = delivery([
      routinePermit,
      ...Array.from({ length: 5 }, () => ({
        ...immediate,
        recovery: crypto.randomUUID(),
      })),
      { ...immediate, recovery: live, ring: true },
      { ...immediate, recovery: token },
    ]);
    await handleQueueInvocation(mixed.batch, env, waitUntil);
    expect(mixed.outcomes).toEqual([
      "retry",
      "ack",
      "ack",
      "ack",
      "ack",
      "ack",
      "retry",
      "ack",
    ]);
    expect(checkPending).toHaveBeenCalledTimes(8);
  });

  it("offers routine work in the admitting window through the routine slot", async () => {
    const sent = capture();
    const due = new Date(Date.now() + 5 * 60_000);
    await seedPass(ctx.db, {
      name: "retention",
      key: "default",
      availableAt: due,
    });
    const delivered = new Date(Date.now() - 1_000).toISOString();
    await repositoryQueries(ctx.db).execute(
      sql`INSERT INTO "KernelWake" ("routineAt") VALUES (${delivered}::timestamp)`,
    );
    const { batch, outcomes } = delivery([{ ...routinePermit, at: delivered }]);
    await handleBackgroundQueueBatch(ctx.db, batch, {
      captureException: (error) => {
        throw error;
      },
    });
    expect(outcomes).toEqual(["ack"]);
    const routine = sent.filter(({ body }) => body.routine);
    expect(routine.map(({ body }) => body.at)).toEqual([
      new Date(Math.floor(due.getTime())).toISOString(),
    ]);
    expect(await slots()).toMatchObject({ routineAt: expect.any(String) });
    expect(sent.some(({ body }) => !body.routine && body.at)).toBe(false);
  });
});

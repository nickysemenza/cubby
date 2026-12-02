import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { receivedGatewayResponse } from "~/server/ai/gateway-egress-client";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { findPgError } from "~/server/errors/db-errors";
import { admitHouseholdGate } from "~/server/kernel/gate";
import { refusedBeforeSending } from "~/server/kernel/produce-ledger";
import { WorkDeferredError } from "~/server/kernel/work-errors";

import { runAgentTurn } from "./agent-turn-ask";
import { TurnBoundaryReached } from "./coordinator-turn-boundary";

describe("agent model turn", () => {
  const ctx = withTestDb();
  const turnState = async (generation: string) =>
    (
      await repositoryQueries(ctx.db).execute<{
        state: string;
        attempts: number;
        token: string | null;
        answers: number;
      }>(sql`
        SELECT a.state, a.attempts, a."claimToken" AS token,
          (SELECT count(*)::int FROM "Answer" r WHERE r."inputHash" = a."inputHash") AS answers
        FROM "Ask" a WHERE a.input->${"input"}->>${"generation"} = ${generation}`)
    ).rows;
  const gateWaiters = async () =>
    (
      await repositoryQueries(ctx.db).execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND objid = (hashtextextended('cubby:household-write', 0) & 4294967295)::oid`)
    ).rows[0]!.n;
  const pause = () => new Promise((resolve) => setTimeout(resolve, 25));
  /**
   * Another writer takes the household gate and holds it until the first
   * publication attempt's lock wait gives up, then lets any later one in.
   */
  const holdGate = async () => {
    const locked = Promise.withResolvers<void>();
    const holder = repositoryTransactionDatabase(ctx.db, async (tx) => {
      await admitHouseholdGate(repositoryQueries(tx));
      locked.resolve();
      while (!(await gateWaiters())) await pause();
      while (await gateWaiters()) await pause();
    });
    await locked.promise;
    return { holder };
  };

  it("stores no Answer for a failed response, re-queues a refusal or rejection and leaves it no waiters", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
    });
    const turn = async (generation: string, send: () => Promise<Response>) => {
      await repositoryQueries(ctx.db).execute(sql`
        INSERT INTO "Pass" (name,key,"runId","availableAt","waitCause","updatedAt")
        VALUES ('run.execute',${runId},${runId}::uuid,'infinity',${kernelWaitCause.enum.in_flight},now()-interval '1 minute')
        ON CONFLICT (name,key) DO UPDATE SET "availableAt"='infinity',"waitCause"=${kernelWaitCause.enum.in_flight},"updatedAt"=now()-interval '1 minute'
      `);
      const response = await runAgentTurn(
        ctx.db,
        { runId, generation, request: { turn: 1 } },
        send,
        async () => {},
      );
      const ask = await repositoryQueries(ctx.db).execute<{
        state: string;
        attempts: number;
        answers: number;
        waiters: number;
      }>(sql`SELECT DISTINCT a.state, a.attempts, (SELECT count(*)::int FROM "Answer" r WHERE r."inputHash" = a."inputHash") AS answers,
          (SELECT count(*)::int FROM "AskScope" s WHERE s."askId" = a.id AND s."cancelledAt" IS NULL) AS waiters
        FROM "Ask" a WHERE a.input->${"input"}->>${"generation"} = ${generation}`);
      expect(
        (
          await repositoryQueries(ctx.db).execute<{ due: boolean }>(sql`
        SELECT "availableAt" <= now() AS due FROM "Pass" WHERE name='run.execute' AND key=${runId}
      `)
        ).rows,
      ).toEqual([{ due: true }]);
      return { status: response.status, ask: ask.rows };
    };
    // The provider answered after the request left: the outcome is unknown.
    expect(
      await turn("synthetic-sent", () =>
        receivedGatewayResponse(
          Response.json(
            { error: { type: "server_error", message: "Synthetic outage" } },
            { status: 502 },
          ),
        ),
      ),
    ).toEqual({
      status: 502,
      ask: [{ state: "unknown", attempts: 0, answers: 0, waiters: 2 }],
    });
    const checkpoint = new TurnBoundaryReached();
    await expect(
      runAgentTurn(
        ctx.db,
        { runId, generation: "synthetic-checkpoint", request: { turn: 1 } },
        async () => {
          throw refusedBeforeSending(checkpoint);
        },
        async () => {},
      ),
    ).rejects.toBe(checkpoint);
    expect(await turnState("synthetic-checkpoint")).toEqual([
      { state: "queued", attempts: 0, token: null, answers: 0 },
    ]);
    // A definite client error proves no billable completion: a failed attempt.
    expect(
      await turn("synthetic-rejected", () =>
        receivedGatewayResponse(
          Response.json(
            {
              error: {
                type: "invalid_request_error",
                message: "Synthetic PDF is password protected",
              },
            },
            { status: 400 },
          ),
        ),
      ),
    ).toEqual({
      status: 400,
      ask: [{ state: "queued", attempts: 1, answers: 0, waiters: 0 }],
    });
    // Cubby's admission refused before any transport sent it.
    expect(
      await turn("synthetic-refused", async () =>
        Response.json(
          {
            error: {
              type: "cubby_admission_refused",
              message: "Synthetic budget",
            },
          },
          { status: 403 },
        ),
      ),
    ).toEqual({
      status: 403,
      ask: [{ state: "queued", attempts: 1, answers: 0, waiters: 0 }],
    });
  });

  it("waits to the held send lease and replays its Answer across redelivery without a second model call", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
    });
    let transmitted = 0;
    let holder: Promise<void> | undefined;
    const firstSent = Promise.withResolvers<void>();
    const respond = Promise.withResolvers<void>();
    const input = { runId, generation: "synthetic-gate", request: { turn: 1 } };
    const send = async () => {
      transmitted += 1;
      firstSent.resolve();
      await respond.promise;
      ({ holder } = await holdGate());
      return receivedGatewayResponse(Response.json({ output: "synthetic" }));
    };
    const fence = async () => {};
    const first = runAgentTurn(ctx.db, input, send, fence);
    await firstSent.promise;
    try {
      const lease = await repositoryQueries(ctx.db).execute<{
        deadline: number;
      }>(sql`
        SELECT extract(epoch from "claimDeadline")::float8 * 1000 AS deadline
        FROM "Ask" WHERE input->${"input"}->>${"generation"} = ${input.generation}
      `);
      await expect(runAgentTurn(ctx.db, input, send, fence)).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof WorkDeferredError &&
          error.reason === "provider_capacity" &&
          error.until.getTime() >= Math.floor(lease.rows[0]!.deadline),
      );
      expect(transmitted).toBe(1);
    } finally {
      respond.resolve();
    }
    expect((await first).status).toBe(200);
    await holder;
    const replay = await runAgentTurn(ctx.db, input, send, fence);
    expect(await replay.json()).toEqual({ output: "synthetic" });
    expect(transmitted).toBe(1);
    expect(await turnState("synthetic-gate")).toEqual([
      { state: "answered", attempts: 0, token: null, answers: 1 },
    ]);
  });

  it("stops retrying a busy gate once its claim moved, publishing nothing", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
    });
    const other = crypto.randomUUID();
    let transmitted = 0;
    let holder: Promise<void> | undefined;
    const turn = runAgentTurn(
      ctx.db,
      { runId, generation: "synthetic-moved", request: { turn: 1 } },
      async () => {
        transmitted += 1;
        ({ holder } = await holdGate());
        // The claim passes to another caller while this response is in hand;
        // the gate admits a retry, so only the failed renewal stops one.
        await repositoryQueries(ctx.db).execute(sql`
          UPDATE "Ask" SET "claimToken" = ${other}::uuid
          WHERE input->${"input"}->>${"generation"} = ${"synthetic-moved"}`);
        return receivedGatewayResponse(Response.json({ output: "synthetic" }));
      },
      async () => {},
    );
    await expect(turn).rejects.toSatisfy(
      (error) => findPgError(error)?.code === "55P03",
    );
    await holder;
    expect(transmitted).toBe(1);
    expect(await turnState("synthetic-moved")).toEqual([
      { state: "sent", attempts: 0, token: other, answers: 0 },
    ]);
  });
});

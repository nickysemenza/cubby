import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { receivedGatewayResponse } from "~/server/ai/gateway-egress-client";
import { setCfEnv } from "~/server/cf-env";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import {
  admitHouseholdGate,
  HouseholdWriteBusyError,
} from "~/server/kernel/gate";
import { refusedBeforeSending } from "~/server/kernel/produce-ledger";
import { WorkDeferredError } from "~/server/kernel/work-errors";

import { runAgentTurn } from "./agent-turn-ask";
import { TurnBoundaryReached } from "./coordinator-turn-boundary";

describe("agent model turn", () => {
  const ctx = withTestDb();
  afterEach(() => setCfEnv(undefined));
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
  const holdGate = async () => {
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = repositoryTransactionDatabase(ctx.db, async (tx) => {
      await admitHouseholdGate(repositoryQueries(tx));
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    return { holder, release: release.resolve };
  };
  const readDeadline = async (generation: string) =>
    (
      await repositoryQueries(ctx.db).execute<{ deadline: number }>(sql`
        SELECT extract(epoch from "claimDeadline")::float8 * 1000 AS deadline
        FROM "Ask" WHERE input->${"input"}->>${"generation"} = ${generation}
      `)
    ).rows[0]!.deadline;

  it("stores no Answer for a failed response, re-queues a refusal or rejection and leaves it no waiters", async () => {
    const wake = vi.fn(async () => ({ status: "running" }));
    const promote = vi.fn(async () => ({ status: "running" }));
    const start = vi.fn(async () => ({ status: "running" }));
    const state = vi.fn(async () => ({ status: "running" }));
    const runStub = fromPartial({ wake, promote, start, state });
    setCfEnv(
      fromPartial<Env>({
        RUN: {
          idFromName: (name: string) =>
            name as unknown as ReturnType<Env["RUN"]["idFromName"]>,
          get: () => runStub,
          getByName: () => runStub,
        },
      }),
    );
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
    });
    const turn = async (generation: string, send: () => Promise<Response>) => {
      wake.mockClear();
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
    const gate = Promise.withResolvers<Awaited<ReturnType<typeof holdGate>>>();
    const firstSent = Promise.withResolvers<void>();
    const respond = Promise.withResolvers<void>();
    const input = {
      runId,
      generation: crypto.randomUUID(),
      request: { turn: 1 },
    };
    await repositoryQueries(ctx.db).execute(sql`
      UPDATE "Run" SET "dispatchEventId" = ${input.generation}::uuid WHERE id = ${runId}::uuid`);

    const send = async () => {
      transmitted += 1;
      firstSent.resolve();
      await respond.promise;
      gate.resolve(await holdGate());
      return receivedGatewayResponse(Response.json({ output: "synthetic" }));
    };
    const fence = async () => {};
    const first = runAgentTurn(ctx.db, input, send, fence);
    await firstSent.promise;
    let deadline = 0;
    try {
      deadline = await readDeadline(input.generation);
      await expect(runAgentTurn(ctx.db, input, send, fence)).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof WorkDeferredError &&
          error.reason === "provider_capacity" &&
          error.until.getTime() >= Math.floor(deadline),
      );
      expect(transmitted).toBe(1);
    } finally {
      respond.resolve();
      const { holder, release } = await gate.promise;
      try {
        await vi.waitUntil(
          async () => (await readDeadline(input.generation)) > deadline,
          {
            timeout: 5_000,
            interval: 20,
          },
        );
      } finally {
        release();
        await holder;
      }
    }
    expect((await first).status).toBe(200);
    const replay = await runAgentTurn(ctx.db, input, send, fence);
    expect(await replay.json()).toEqual({ output: "synthetic" });
    expect(transmitted).toBe(1);
    expect(await turnState(input.generation)).toEqual([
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
    let gate: Awaited<ReturnType<typeof holdGate>> | undefined;
    const turn = runAgentTurn(
      ctx.db,
      { runId, generation: "synthetic-moved", request: { turn: 1 } },
      async () => {
        transmitted += 1;
        gate = await holdGate();
        // The claim passes to another caller while this response is in hand;
        // the gate admits a retry, so only the failed renewal stops one.
        await repositoryQueries(ctx.db).execute(sql`
          UPDATE "Ask" SET "claimToken" = ${other}::uuid
          WHERE input->${"input"}->>${"generation"} = ${"synthetic-moved"}`);
        return receivedGatewayResponse(Response.json({ output: "synthetic" }));
      },
      async () => {},
    );
    try {
      await expect(turn).rejects.toBeInstanceOf(HouseholdWriteBusyError);
    } finally {
      gate?.release();
      await gate?.holder;
    }
    expect(transmitted).toBe(1);
    expect(await turnState("synthetic-moved")).toEqual([
      { state: "sent", attempts: 0, token: other, answers: 0 },
    ]);
  });
});

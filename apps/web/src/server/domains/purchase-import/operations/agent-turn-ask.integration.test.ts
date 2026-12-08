import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { receivedGatewayResponse } from "~/server/ai/gateway-egress-client";
import { askResponseClaims } from "~/server/ai/response-cache";
import { setCfEnv } from "~/server/cf-env";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { expireAsks } from "~/server/kernel/ask";
import { ClaimLapsedError } from "~/server/kernel/claim";
import { productionKernel } from "~/server/kernel/kernel";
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
    }
    expect((await first).status).toBe(200);
    const replay = await runAgentTurn(ctx.db, input, send, fence);
    expect(await replay.json()).toEqual({ output: "synthetic" });
    expect(transmitted).toBe(1);
    expect(await turnState(input.generation)).toEqual([
      { state: "answered", attempts: 0, token: null, answers: 1 },
    ]);
  });

  it("refuses settlement once its claim moved even when the Run generation still matches, or once cancelled", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
    });
    const generation = crypto.randomUUID();
    await repositoryQueries(ctx.db).execute(sql`
      UPDATE "Run" SET "dispatchEventId" = ${generation}::uuid WHERE id = ${runId}::uuid`);
    const other = crypto.randomUUID();
    let transmitted = 0;
    const moved = runAgentTurn(
      ctx.db,
      { runId, generation, request: { turn: 1 } },
      async () => {
        transmitted += 1;
        await repositoryQueries(ctx.db).execute(sql`
          UPDATE "Ask" SET "claimToken" = ${other}::uuid
          WHERE input->${"input"}->>${"generation"} = ${generation}`);
        return receivedGatewayResponse(Response.json({ output: "synthetic" }));
      },
      async () => {},
    );
    await expect(moved).rejects.toBeInstanceOf(ClaimLapsedError);
    expect(transmitted).toBe(1);
    expect(await turnState(generation)).toEqual([
      { state: "sent", attempts: 0, token: other, answers: 0 },
    ]);

    const cancelledGeneration = crypto.randomUUID();
    await repositoryQueries(ctx.db).execute(sql`
      UPDATE "Run" SET "dispatchEventId" = ${cancelledGeneration}::uuid WHERE id = ${runId}::uuid`);
    const cancelled = runAgentTurn(
      ctx.db,
      { runId, generation: cancelledGeneration, request: { turn: 2 } },
      async () => {
        await repositoryQueries(ctx.db).execute(sql`
          UPDATE "Ask" SET "cancelledAt" = now()
          WHERE input->${"input"}->>${"generation"} = ${cancelledGeneration}`);
        return receivedGatewayResponse(Response.json({ output: "synthetic" }));
      },
      async () => {},
    );
    await expect(cancelled).rejects.toBeInstanceOf(ClaimLapsedError);
    expect(await turnState(cancelledGeneration)).toEqual([
      { state: "sent", attempts: 0, token: expect.any(String), answers: 0 },
    ]);
  });

  it("allows hosted retry inside an undeclared pacing wait without overriding declared waits", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
    });
    const generation = crypto.randomUUID();
    await repositoryQueries(ctx.db).execute(sql`
      UPDATE "Run" SET "dispatchEventId" = ${generation}::uuid WHERE id = ${runId}::uuid`);
    const input = { runId, generation, request: { turn: 1 } };

    // First attempt rejects with 400 -> queued with finite backoff and waitCause = NULL.
    const rejected = await runAgentTurn(
      ctx.db,
      input,
      () =>
        receivedGatewayResponse(
          Response.json(
            { error: { type: "invalid_request_error", message: "Synthetic" } },
            { status: 400 },
          ),
        ),
      async () => {},
    );
    expect(rejected.status).toBe(400);
    await repositoryQueries(ctx.db).execute(sql`
      UPDATE "Ask" SET "availableAt" = now() + interval '5 minutes', "waitCause" = NULL
      WHERE input->${"input"}->>${"generation"} = ${generation}`);

    // Identical coordinator retry claims inside the undeclared pacing wait.
    let calls = 0;
    const retried = await runAgentTurn(
      ctx.db,
      input,
      async () => {
        calls += 1;
        return receivedGatewayResponse(Response.json({ output: "retried" }));
      },
      async () => {},
    );
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ output: "retried" });
    expect(calls).toBe(1);

    // Declared waits (funding / provider_capacity) must NOT be overridden.
    const declaredGen = crypto.randomUUID();
    await repositoryQueries(ctx.db).execute(sql`
      UPDATE "Run" SET "dispatchEventId" = ${declaredGen}::uuid WHERE id = ${runId}::uuid`);
    const declaredInput = {
      runId,
      generation: declaredGen,
      request: { turn: 2 },
    };
    // Declared funding wait must NOT be overridden (runAgentTurn converts funding wait to 403 without calling send).
    const fundingRefusal = await runAgentTurn(
      ctx.db,
      declaredInput,
      async () =>
        Response.json(
          {
            error: {
              type: "cubby_credit_refused",
              message: "Synthetic credit exhausted",
            },
          },
          { status: 403 },
        ),
      async () => {},
    );
    expect(fundingRefusal.status).toBe(403);
    const declaredUntil = new Date(Date.now() + 10 * 60_000);
    await repositoryQueries(ctx.db).execute(sql`
      UPDATE "Ask" SET "availableAt" = ${declaredUntil.toISOString()}::timestamp, "waitCause" = ${kernelWaitCause.enum.funding}
      WHERE input->${"input"}->>${"generation"} = ${declaredGen}`);
    let declaredCalls = 0;
    const fundingBlocked = await runAgentTurn(
      ctx.db,
      declaredInput,
      async () => {
        declaredCalls += 1;
        return receivedGatewayResponse(Response.json({ output: "never" }));
      },
      async () => {},
    );
    expect(fundingBlocked.status).toBe(403);
    expect(declaredCalls).toBe(0);

    // Declared capacity wait must NOT be overridden and preserves the declared availableAt in WorkDeferredError.
    await repositoryQueries(ctx.db).execute(sql`
      UPDATE "Ask" SET "availableAt" = ${declaredUntil.toISOString()}::timestamp, "waitCause" = ${kernelWaitCause.enum.provider_capacity}
      WHERE input->${"input"}->>${"generation"} = ${declaredGen}`);
    await expect(
      runAgentTurn(
        ctx.db,
        declaredInput,
        async () => {
          declaredCalls += 1;
          return receivedGatewayResponse(Response.json({ output: "never" }));
        },
        async () => {},
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WorkDeferredError &&
        error.until.getTime() >= declaredUntil.getTime() - 2_000,
    );
    expect(declaredCalls).toBe(0);
  });

  it("records pre-send funding refusals as funding waits and preserves declared transport capacity waits", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
    });

    // Item 5: pre-send funding refusal records waitCause = 'funding' with 0 attempts spent.
    const fundingGen = crypto.randomUUID();
    const fundingRes = await runAgentTurn(
      ctx.db,
      { runId, generation: fundingGen, request: { turn: 1 } },
      async () =>
        Response.json(
          {
            error: {
              type: "cubby_plan_budget_reached",
              message: "Synthetic plan budget reached",
            },
          },
          { status: 403 },
        ),
      async () => {},
    );
    expect(fundingRes.status).toBe(403);
    const fundingRows = (
      await repositoryQueries(ctx.db).execute<{
        state: string;
        attempts: number;
        waitCause: string | null;
      }>(sql`
        SELECT state, attempts, "waitCause"
        FROM "Ask" WHERE input->${"input"}->>${"generation"} = ${fundingGen}`)
    ).rows;
    expect(fundingRows).toEqual([
      { state: "queued", attempts: 0, waitCause: "funding" },
    ]);

    // Item 6: transport's declared capacity wait preserves waitCause and availableAt and throws WorkDeferredError.
    const capacityGen = crypto.randomUUID();
    const capacityUntil = new Date(Date.now() + 3 * 60_000);
    await expect(
      runAgentTurn(
        ctx.db,
        { runId, generation: capacityGen, request: { turn: 2 } },
        async () => {
          refusedBeforeSending(
            new WorkDeferredError(
              "Synthetic gateway capacity wait",
              capacityUntil,
              "provider_capacity",
            ),
          );
          return Response.json(
            {
              error: {
                type: "cubby_transport_failed",
                message: "Synthetic gateway capacity wait",
              },
            },
            { status: 502 },
          );
        },
        async () => {},
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WorkDeferredError &&
        error.reason === "provider_capacity" &&
        Math.abs(error.until.getTime() - capacityUntil.getTime()) < 2_000,
    );
    const capacityRows = (
      await repositoryQueries(ctx.db).execute<{
        state: string;
        attempts: number;
        waitCause: string | null;
        availableMs: number;
      }>(sql`
        SELECT state, attempts, "waitCause",
          extract(epoch FROM "availableAt" AT TIME ZONE 'UTC')::float8 * 1000 AS "availableMs"
        FROM "Ask" WHERE input->${"input"}->>${"generation"} = ${capacityGen}`)
    ).rows;
    expect(capacityRows).toHaveLength(1);
    expect(capacityRows[0]).toMatchObject({
      state: "queued",
      attempts: 0,
      waitCause: "provider_capacity",
    });
    expect(
      Math.abs(capacityRows[0]!.availableMs - capacityUntil.getTime()),
    ).toBeLessThan(2_000);
  });

  it("publishes a cached paid response from expireAsks when a sent Ask's claim lapses", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
    });
    const generation = crypto.randomUUID();
    await repositoryQueries(ctx.db).execute(sql`
      UPDATE "Run" SET "dispatchEventId" = ${generation}::uuid WHERE id = ${runId}::uuid`);

    // Move Ask into `sent` state by letting the in-line producer fail after claim moved.
    const other = crypto.randomUUID();
    await expect(
      runAgentTurn(
        ctx.db,
        { runId, generation, request: { turn: 1 } },
        async () => {
          await repositoryQueries(ctx.db).execute(sql`
            UPDATE "Ask" SET "claimToken" = ${other}::uuid
            WHERE input->${"input"}->>${"generation"} = ${generation}`);
          return receivedGatewayResponse(Response.json({ output: "late" }));
        },
        async () => {},
      ),
    ).rejects.toBeInstanceOf(ClaimLapsedError);

    const [row] = (
      await repositoryQueries(ctx.db).execute<{
        id: string;
        inputHash: string;
      }>(sql`
        SELECT id, "inputHash"
        FROM "Ask" WHERE input->${"input"}->>${"generation"} = ${generation}`)
    ).rows;
    expect(row).toBeDefined();
    // The paid response was already written to askResponseClaims before commitAnswer refused the moved claim.
    const cacheClaim = await askResponseClaims.claim(row!.inputHash);
    expect(cacheClaim.kind).toBe("hit");
    await repositoryQueries(ctx.db).execute(sql`
      UPDATE "Ask" SET "claimDeadline" = now() - interval '1 second'
      WHERE id = ${row!.id}::uuid`);

    const { registry } = await productionKernel();
    expect(await expireAsks(ctx.db, registry)).toBe(true);
    expect(await turnState(generation)).toEqual([
      { state: "answered", attempts: 0, token: null, answers: 1 },
    ]);
  });
});

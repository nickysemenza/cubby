import type { RunId } from "@cubby/schemas/identifiers";
import type { GatewayFetchRequest } from "@cubby/shared/ai/gateway-request";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it } from "vitest";

import { AiBudgetExhaustedError, readAiBudget } from "~/server/ai/budget";
import { aiBudgetWindow } from "~/server/ai/budget-window";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { resumeFundingPausedRuns } from "~/server/ai/funding-wait";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { kernelPass } from "~/server/db/kernel-schema";
import { aiUsage, run } from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { pauseForFunding } from "~/server/domains/run/repo/execution-context";
import { readRunPass } from "~/server/domains/run/repo/run-execution";
import { startPass } from "~/server/kernel/api";
import { runExecutePass } from "~/server/workflows/runs/run-pass";

import { paidRunPreflight } from "./execution-transport";

const chatRequest = (model = "gpt-6.1-sol"): GatewayFetchRequest => ({
  endpoint: model.startsWith("claude") ? "v1/messages?beta=true" : "responses",
  headers: new Headers(),
  input: "https://gateway.invalid/openai/responses",
  init: undefined,
  signal: undefined,
  query: async () => ({ model }),
});
const previousWindow = () => new Date(aiBudgetWindow().start.getTime() - 1);

// Failure modes: Claude credit spend counted as paid (or not at all); a
// funding-paused Run never resuming, or resuming twice; paid work sent for a
// Run that stopped.
describe("household AI funding at the paid transport boundary", () => {
  const ctx = withTestDb();
  afterEach(() => setCfEnv(undefined));

  async function setup(purpose: "mail_import" | "mail_discovery") {
    if (!(await getDb(ctx.db).query.ledgerParty.findFirst()))
      await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic budget member",
        kind: "member",
        userId: ctx.actor.userId,
      });
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose,
      trigger: "scheduled",
      status: "running",
      input:
        purpose === "mail_discovery"
          ? {
              emailAuditVersion: 1,
              mailboxId: `synthetic-budget-mailbox-${crypto.randomUUID()}`,
              scopedQueries: [],
              executionPolicy: "import",
            }
          : {
              kind: "mail_research",
              sources: [
                {
                  orderMailId: crypto.randomUUID(),
                  checksum: "a".repeat(64),
                },
              ],
            },
      ...(purpose === "mail_discovery" && {
        progress: {
          attempt: 0,
          phase: "listing",
          pagesDone: 0,
          saved: 0,
          deleted: 0,
          excluded: 0,
          unrelated: 0,
          events: 0,
          droppedEvents: 0,
        },
      }),
    });
    if (purpose === "mail_import")
      await startPass(ctx.db, runExecutePass, {
        key: id,
        runId: id,
        cursor: { coordinator: true, runId: id, events: [] },
      });
    return id;
  }

  async function spend(
    runId: RunId | null,
    usd: number,
    options: {
      feature?: string;
      model?: string;
      createdAt?: Date;
      credit?: boolean;
      /** A ChatGPT plan call: charged $0, counted at standard cost. */
      plan?: boolean;
      transport?: "gateway" | "chatgpt";
      standardCost?: number | null;
      chargedCost?: number | null;
      failure?: string;
    } = {},
  ) {
    await getDb(ctx.db)
      .insert(aiUsage)
      .values({
        runId,
        feature: options.feature ?? "purchase_import_agent",
        provider: options.credit ? "anthropic" : "openai",
        model:
          options.model ??
          (options.credit ? "claude-sonnet-5-5" : "gpt-6.1-sol"),
        operation: "agent.generation",
        durationMs: 1,
        transport: options.transport ?? (options.plan ? "chatgpt" : "gateway"),
        chargedCost:
          options.chargedCost !== undefined
            ? options.chargedCost
            : options.credit || options.plan
              ? 0
              : usd,
        standardCost:
          options.standardCost !== undefined ? options.standardCost : usd,
        failure: options.failure ?? null,
        ...((options.credit || options.plan) && {
          costEvidence: {
            standard: null,
            charged: null,
            billingReason: options.credit ? "subscriber_credit" : "plan",
          },
        }),
        createdAt: options.createdAt ?? new Date(),
      });
  }

  const status = async (runId: RunId) =>
    (
      await getDb(ctx.db)
        .select({
          status: run.status,
          failureCode: run.failureCode,
          dispatchError: run.dispatchError,
        })
        .from(run)
        .where(eq(run.id, runId))
    )[0];
  const pausedBefore = (runId: RunId) =>
    getDb(ctx.db)
      .update(run)
      .set({ updatedAt: previousWindow() })
      .where(eq(run.id, runId));

  it("counts Claude credit at standard cost and never as paid", async () => {
    const runId = await setup("mail_import");
    await spend(runId, 5, { createdAt: previousWindow() });
    await spend(runId, 0.25);
    // Mailbox relevance is frontier chat spend like any other feature.
    await spend(runId, 0.5, { feature: "mailbox-relevance" });
    await spend(runId, 2, { credit: true });
    // An unknown charged cost on a credit row must not fall back into paid.
    await spend(runId, 1, { credit: true, chargedCost: null });
    await spend(runId, 3, { plan: true });
    await spend(runId, 5, {
      feature: "field-suggestion",
      model: "typesafe/jev",
    });
    await spend(runId, 5, {
      feature: "entity-embedding",
      model: "text-embedding-3-small",
    });
    const budget = await readAiBudget(ctx.db);
    expect(budget.paid).toEqual({ spentUsd: expect.closeTo(0.75) });
    expect(budget.credit).toEqual({ spentUsd: expect.closeTo(3) });
    expect(budget.plan).toEqual({ spentUsd: expect.closeTo(3) });
  });

  it("resumes expired imports and releases discovery's retained funding Pass on an explicit reset", async () => {
    const runId = await setup("mail_import");
    const legacyJobs = [{ kind: "purchase.dispatch", input: { runId } }];
    await getDb(ctx.db)
      .update(kernelPass)
      .set({ cursor: { coordinator: true, runId, events: [], legacyJobs } })
      .where(eq(kernelPass.key, runId));
    const refused = new AiBudgetExhaustedError(await readAiBudget(ctx.db));
    await pauseForFunding(ctx.db, runId, refused);
    const discovery = await setup("mail_discovery");
    await pauseForFunding(ctx.db, discovery, refused);
    expect(await readRunPass(ctx.db, discovery)).toMatchObject({
      state: "waiting",
      waitCause: "funding",
      attempts: 0,
    });
    expect(await resumeFundingPausedRuns(ctx.db)).toBe(0);
    await pausedBefore(runId);
    expect(await resumeFundingPausedRuns(ctx.db)).toBe(1);
    expect(await status(runId)).toMatchObject({ status: "running" });
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(kernelPass)
          .where(eq(kernelPass.key, runId))
      )[0]?.cursor,
    ).toMatchObject({ legacyJobs });
    expect(await status(discovery)).toMatchObject({
      status: "paused_auth",
      failureCode: "execution_limit",
    });
    await resumeFundingPausedRuns(ctx.db, {
      anyWindow: true,
      now: new Date(Date.now() + 1),
    });
    await expect
      .poll(() => readRunPass(ctx.db, discovery))
      .toMatchObject({
        state: "due",
        waitCause: null,
        attempts: 0,
      });
  });

  it("lets only one of two concurrent recoveries send a resumed import", async () => {
    const runId = await setup("mail_import");
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "paused_auth",
        failureCode: "execution_limit",
        updatedAt: previousWindow(),
      })
      .where(eq(run.id, runId));
    const counts = await Promise.all([
      resumeFundingPausedRuns(ctx.db),
      resumeFundingPausedRuns(ctx.db),
    ]);
    expect([...counts].sort()).toEqual([0, 1]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(kernelPass)
        .where(eq(kernelPass.name, "run.execute")),
    ).toHaveLength(1);
  });

  it("refuses paid work for a Run that is no longer executable", async () => {
    const runId = await setup("mail_import");
    await getDb(ctx.db)
      .update(run)
      .set({ status: "failed", failureCode: "user_cancelled" })
      .where(eq(run.id, runId));
    await expect(
      paidRunPreflight(ctx.db, runId)(chatRequest()),
    ).rejects.toThrow(/no longer executable/u);
  });
});

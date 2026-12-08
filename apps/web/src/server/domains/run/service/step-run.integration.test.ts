import type { RunId } from "@cubby/schemas/identifiers";
import { mailboxDiscoveryProgress } from "@cubby/schemas/mailbox-research";
import type { RunStepDeclaration } from "@cubby/schemas/run-fields";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import {
  financialTransaction,
  run,
  runOperation,
  runStep,
} from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { withTestRunExecution } from "~/server/testing/background-queue";
import { launchWorkflowRun } from "~/server/workflows/runs/lifecycle";

import { writeRunningAttemptProgress as writeRunningAttemptProgressImplementation } from "../repo/ai-work-state";
import {
  getRunLiveProgress,
  recordRunProgress as recordRunEventImplementation,
} from "../repo/run-progress";
import {
  readRunSteps,
  scheduledSweepAhead,
  wakeNextScheduledSweep,
} from "../repo/run-step";
import {
  advanceStepRun as advanceStepRunImplementation,
  retryRunStep,
  type StepDriver,
  type StepPage,
  type StepPlan,
} from "./step-run";
import { startSweep } from "./sweep";

/**
 * A driver that serves scripted pages and records what it was asked. A
 * `total` makes it a `count` step whose COUNT the engine calls.
 */
function scripted(key: string, pages: StepPage[], total?: number) {
  const seen: { cursor: unknown; retried: unknown; retrying: boolean }[] = [];
  let counts = 0;
  const declaration: RunStepDeclaration = {
    key,
    label: `Synthetic ${key}`,
    purpose: "A synthetic step.",
    action: `Running ${key}`,
    unit: "items",
    input:
      total === undefined
        ? { mode: "tally", reason: "once" }
        : { mode: "count" },
  };
  const driver: StepDriver = {
    ...(total !== undefined && {
      count: async () => {
        counts++;
        return { total, boundary: null };
      },
    }),
    page: async ({ step, retrying }) => {
      seen.push({
        cursor: step.cursor,
        retried: step.meta?.retryRefs,
        retrying,
      });
      const next = pages.shift();
      if (!next) throw new Error(`${key} has no scripted page left`);
      return next;
    },
  };
  return { entry: { declaration, driver }, seen, pages, counts: () => counts };
}

const advanceStepRun = (
  ...args: Parameters<typeof advanceStepRunImplementation>
) =>
  withTestRunExecution(
    args[0],
    args[1].runId,
    () => advanceStepRunImplementation(...args),
    { generation: args[1].attempt },
  );

const recordRunEvent = (
  ...args: Parameters<typeof recordRunEventImplementation>
) =>
  withTestRunExecution(args[0], args[1].runId, () =>
    recordRunEventImplementation(...args),
  );
const writeRunningAttemptProgress = (
  ...args: Parameters<typeof writeRunningAttemptProgressImplementation>
) =>
  withTestRunExecution(
    args[0],
    args[1],
    () => writeRunningAttemptProgressImplementation(...args),
    { generation: args[2] },
  );

describe("step-ledger Runs", () => {
  const ctx = withTestDb();
  afterEach(() => setCfEnv(undefined));

  async function startRun(trigger: "manual" | "scheduled" = "manual") {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger,
      status: "running",
    });
    const launched = await launchWorkflowRun(ctx.db, {
      runId: id,
      purpose: "maintenance",
    });
    return { id, params: { runId: id, attempt: launched.attempt } };
  }

  async function drive(
    params: { runId: RunId; attempt: number },
    drivers: StepPlan,
    limit = 20,
  ) {
    const kinds: string[] = [];
    for (let page = 0; page < limit; page++) {
      const advance = await advanceStepRun(ctx.db, params, drivers);
      kinds.push(advance.kind);
      if (advance.kind !== "continue") break;
    }
    return kinds;
  }

  const attemptOf = (row: { progress: unknown } | undefined) =>
    z.object({ attempt: z.number() }).parse(row?.progress).attempt;

  const readRun = async (id: RunId) =>
    (await getDb(ctx.db).select().from(run).where(eq(run.id, id)))[0];

  it("checkpoints several scopes from a member Reconciliation Sweep in one page", async () => {
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic Sweep account",
      identity: { kind: "bank_account", accountType: "checking" },
    });
    for (const amount of [5, 10, 15])
      await createRepoIdentity(ctx, "financialTransaction", {
        accountId: account.output.id,
        amount,
        kind: "adjustment",
        status: "posted",
        postedDate: "2026-05-04",
      });
    const transactions = await getDb(ctx.db)
      .select({ id: financialTransaction.shortcode })
      .from(financialTransaction);
    const kernel = await import("~/server/kernel/api");
    const record = await kernel.resolveForRead(ctx.db, transactions[0]!.id);
    if (!record) throw new Error("Missing synthetic Sweep target");
    const { scopes } = await kernel.machinery(ctx.db, ctx.actor, record);
    const scope = scopes.find((item) => item.canSweep);
    if (!scope) throw new Error("Missing synthetic Sweep scope");
    await getDb(ctx.db).execute(sql`
      INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, attempts, "availableAt")
      VALUES (${scope.kind}, ${scope.key}, ${"money"}, 'synthetic exhaustion', 5, now() + interval '1 hour')
      ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET attempts = 5, "availableAt" = excluded."availableAt"
    `);
    const id = await startSweep(ctx.db, ctx.actor, {
      trigger: "manual",
      families: [
        {
          family: "reconciliation",
          scope: {
            records: transactions.map(({ id }) => ({
              entity: "financialTransaction",
              id,
            })),
          },
        },
      ],
    });
    await advanceStepRun(ctx.db, {
      runId: id,
      attempt: attemptOf(await readRun(id)),
    });
    expect(await readRunSteps(ctx.db, id)).toContainEqual(
      expect.objectContaining({ key: "reconcile_records", pages: 1, done: 3 }),
    );
  });

  it("lets a later scheduled Sweep pass a funding wait and wakes it when the older finishes", async () => {
    const wakes: { runId: string; reason: string }[] = [];
    const runStubFor = (name: string) =>
      fromPartial({
        wake: vi.fn(async (reason: string) => {
          wakes.push({ runId: name, reason });
          return { status: "running" };
        }),
      });
    setCfEnv(
      fromPartial<Env>({
        RUN: {
          idFromName: (name: string) =>
            name as unknown as ReturnType<Env["RUN"]["idFromName"]>,
          get: (id: ReturnType<Env["RUN"]["idFromName"]>) =>
            runStubFor(String(id)),
          getByName: (name: string) => runStubFor(name),
        },
      }),
    );
    const older = await ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "scheduled",
      execution: false,
    });
    const newer = await ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "scheduled",
      execution: false,
    });
    const db = getDb(ctx.db);
    await db.execute(
      sql`UPDATE "Run" SET "commitSeq" = 0, "createdAt"=now()-interval '1 hour' WHERE id=${older}::uuid`,
    );
    await db.execute(
      sql`UPDATE "Run" SET "commitSeq" = 0 WHERE id=${newer}::uuid`,
    );
    expect(await scheduledSweepAhead(ctx.db, newer)).toBe(true);
    const futureFunding = new Date(Date.now() + 3_600_000).toISOString();
    await db.execute(
      sql`UPDATE "Run" SET progress = coalesce(progress, '{}'::jsonb) || jsonb_build_object('fundingWaitUntil', ${futureFunding}::text) WHERE id=${older}::uuid`,
    );
    expect(await scheduledSweepAhead(ctx.db, newer)).toBe(false);
    await db
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, older));
    await wakeNextScheduledSweep(ctx.db, older);
    expect(wakes).toEqual([{ runId: newer, reason: "sweep_turn" }]);
  });

  it("retains a capacity deadline across a successor instead of re-admitting early", async () => {
    const { id, params } = await startRun();
    const batch = scripted("capacity", [
      {
        kind: "progress",
        waitSeconds: 60,
        cursor: { after: 1 },
        delta: { done: 1 },
        done: false,
      },
      { kind: "progress", delta: { done: 1 }, done: true },
    ]);
    const drivers = [batch.entry];
    expect(await advanceStepRun(ctx.db, params, drivers)).toMatchObject({
      kind: "continue",
      waitSeconds: 60,
    });
    const successor = { runId: id, attempt: attemptOf(await readRun(id)) };
    expect(await advanceStepRun(ctx.db, successor, drivers)).toMatchObject({
      kind: "continue",
      waitSeconds: 60,
    });
    expect(batch.seen).toHaveLength(1);
    await getDb(ctx.db).execute(sql`UPDATE "RunStep" SET meta = jsonb_set(meta,
      '{capacityUntil}', to_jsonb('2000-01-01T00:00:00.000Z'::text)) WHERE "runId" = ${id}`);
    await advanceStepRun(ctx.db, successor, drivers);
    expect((await readRunSteps(ctx.db, id))[0]).toMatchObject({
      done: 2,
      state: "done",
    });
  });

  it("counts a target once after its outcome changes", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic progress member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "product_enrichment",
      trigger: "manual",
      status: "running",
    });
    for (const [index, state] of ["completed", "skipped"].entries())
      await getDb(ctx.db)
        .insert(runOperation)
        .values({
          runId: id,
          operationId: `synthetic-outcome-${index}`,
          kind: "target_outcome",
          state: "completed",
          inputFingerprint: `synthetic-outcome-${index}`,
          result: {
            target: {
              entityKind: "run",
              entityId: id,
              workKey: "synthetic-target",
              state,
              outcome: null,
              warning: null,
              diff: null,
              completedAt: new Date(Date.now() + index * 1_000).toISOString(),
              targetFingerprint: "synthetic-evidence",
            },
          },
        });
    const owner = (await readRun(id))!;
    expect(await getRunLiveProgress(ctx.db, owner.shortcode)).toMatchObject({
      workProgress: { current: { processed: 1 } },
    });
  });

  // Phase history and sampling must survive checkpoint reads; heartbeats are not completed work.
  it("persists non-step phase samples without refreshing an unchanged rate", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic phase member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_discovery",
      trigger: "manual",
      status: "running",
      input: {
        mailboxId: "synthetic-phase-mailbox",
        scopedQueries: [],
        executionPolicy: "classification_only",
      },
      progress: mailboxDiscoveryProgress.parse({
        attempt: 1,
        phase: "listing",
        pagesDone: 1,
        saved: 7,
      }),
    });
    const owner = (await readRun(id))!;
    const at = Date.now() + 1_000;
    const event = (sequence: number) =>
      recordRunEvent(
        ctx.db,
        {
          runId: id,
          eventId: `synthetic:${sequence}`,
          generation: "job:1",
          sequence,
          phase: "synthetic-progress",
        },
        new Date(at + sequence * 1_000),
      );
    await event(0);
    await getDb(ctx.db)
      .update(run)
      .set({
        progress: mailboxDiscoveryProgress.parse({
          attempt: 1,
          phase: "fetching",
          pagesDone: 1,
          saved: 7,
        }),
      })
      .where(eq(run.id, id));
    await event(1);
    const before = (await getRunLiveProgress(ctx.db, owner.shortcode))!
      .workProgress!;
    expect(before.completed).toContainEqual(
      expect.objectContaining({ phase: "listing" }),
    );
    await event(2);
    expect(
      (await getRunLiveProgress(ctx.db, owner.shortcode))!.workProgress!.current
        .sampledAt,
    ).toBe(before.current.sampledAt);
    await getDb(ctx.db)
      .update(run)
      .set({
        progress: mailboxDiscoveryProgress.parse({
          attempt: 1,
          phase: "fetching",
          pagesDone: 1,
          saved: 10,
        }),
      })
      .where(eq(run.id, id));
    await event(3);
    const moving = (await getRunLiveProgress(ctx.db, owner.shortcode))!
      .workProgress!.current;
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "paused_auth",
        progress: mailboxDiscoveryProgress.parse({
          attempt: 1,
          phase: "paused",
          pagesDone: 1,
          saved: 10,
        }),
      })
      .where(eq(run.id, id));
    expect(
      (await getRunLiveProgress(ctx.db, owner.shortcode))!.workProgress!
        .current,
    ).toMatchObject({
      phase: "fetching",
      state: "paused",
      ratePerSecond: moving.ratePerSecond,
      sampledAt: moving.sampledAt,
    });
  });

  // A checkpoint advances completed work even when its heartbeat has not moved.
  it("samples checkpoint progress at its commit time", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic sampling member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const earlier = new Date(Date.now() - 60_000);
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_discovery",
      trigger: "manual",
      status: "running",
      input: {
        mailboxId: "synthetic-sampling-mailbox",
        scopedQueries: [],
        executionPolicy: "classification_only",
      },
      progress: mailboxDiscoveryProgress.parse({
        attempt: 1,
        phase: "listing",
        pagesDone: 1,
      }),
    });
    await getDb(ctx.db)
      .update(run)
      .set({ heartbeatAt: earlier })
      .where(eq(run.id, id));
    const owner = (await readRun(id))!;
    await recordRunEvent(
      ctx.db,
      {
        runId: id,
        eventId: "synthetic:sample",
        generation: "job:1",
        sequence: 0,
        phase: "listing",
      },
      earlier,
    );
    await writeRunningAttemptProgress(ctx.db, id, 1, {
      progress: mailboxDiscoveryProgress.parse({
        attempt: 1,
        phase: "listing",
        pagesDone: 2,
      }),
    });
    const current = (await getRunLiveProgress(ctx.db, owner.shortcode))!
      .workProgress!.current;
    expect(Date.parse(current.sampledAt)).toBeGreaterThan(earlier.getTime());
    expect(current.ratePerSecond).toBeGreaterThan(0);
  });

  // A long step reports no event between its start and finish; each page is its heartbeat.
  it("advances the Run heartbeat on every recorded step page", async () => {
    const { id, params } = await startRun();
    const pages = scripted("exif", [
      { kind: "progress", delta: { done: 1 }, cursor: { n: 1 }, done: false },
      { kind: "progress", delta: { done: 1 }, cursor: { n: 2 }, done: false },
      { kind: "progress", done: true },
    ]);
    await advanceStepRun(ctx.db, params, [pages.entry]);
    const earlier = new Date(Date.now() - 60 * 60_000);
    await getDb(ctx.db)
      .update(run)
      .set({ heartbeatAt: earlier })
      .where(eq(run.id, id));
    await advanceStepRun(ctx.db, params, [pages.entry]);
    const [row] = await getDb(ctx.db)
      .select({ heartbeatAt: run.heartbeatAt })
      .from(run)
      .where(eq(run.id, id));
    expect(row!.heartbeatAt!.getTime()).toBeGreaterThan(
      earlier.getTime() + 30 * 60_000,
    );
  });

  // Reopening a failed pass must stop presenting its terminal sample before its next page.
  it("resets the active progress sample immediately on a step retry", async () => {
    const { id, params } = await startRun();
    const pages = scripted(
      "exif",
      [{ kind: "progress", delta: { done: 1, failed: 1 }, done: true }],
      2,
    );
    await drive(params, [pages.entry]);
    await retryRunStep(ctx.db, id, "exif");
    const owner = (await readRun(id))!;
    expect(
      (await getRunLiveProgress(ctx.db, owner.shortcode))!.workProgress!
        .current,
    ).toMatchObject({
      state: "running",
      finished: false,
      processed: 1,
      failures: 0,
    });
  });

  // Step-ledger work has no RunTargets; the shared progress read must still expose real counts.
  it("reports processed items and failures for a Run without targets", async () => {
    const { id, params } = await startRun();
    const pages = scripted(
      "synthetic-items",
      [
        {
          kind: "progress",
          delta: { done: 3, skipped: 1, failed: 1 },
          cursor: "synthetic-next",
          done: false,
        },
      ],
      10,
    );
    await advanceStepRun(ctx.db, params, [pages.entry]);
    // Runs already in flight may have phase samples only for work since a deploy.
    // Read the pre-existing ledger counts; never rewrite the active checkpoint.
    await getDb(ctx.db)
      .update(runStep)
      .set({
        meta: {
          work: {
            current: {
              phase: "synthetic-items",
              label: "Synthetic synthetic-items",
              unit: "items",
              processed: 2,
              total: null,
              failures: 1,
              sampledAt: new Date().toISOString(),
              ratePerSecond: 1,
              finished: false,
            },
            completed: [],
          },
        },
      })
      .where(eq(runStep.runId, id));
    expect(
      (await getRunLiveProgress(ctx.db, (await readRun(id))!.shortcode))
        ?.workProgress?.current,
    ).toMatchObject({ processed: 5, total: 10 });
    const owner = (await readRun(id))!;
    expect(await getRunLiveProgress(ctx.db, owner.shortcode)).toMatchObject({
      workProgress: {
        current: {
          phase: "synthetic-items",
          label: "Synthetic synthetic-items",
          unit: "items",
          processed: 5,
          total: 10,
          failures: 1,
        },
      },
    });
  });

  // Exploratory work must show counts without inventing a zero-sized completed population.
  it("reports an authoritative failed step after an earlier successful sample", async () => {
    const { id, params } = await startRun();
    const pages = scripted(
      "synthetic-failure",
      [
        { kind: "progress", delta: { done: 1 }, done: false },
        {
          kind: "progress",
          delta: { failed: 1 },
          errors: [
            { at: new Date().toISOString(), message: "Synthetic item failed" },
          ],
          done: true,
        },
      ],
      10,
    );
    const drivers: StepPlan = [pages.entry];
    await drive(params, drivers);
    const owner = (await readRun(id))!;
    expect(await getRunLiveProgress(ctx.db, owner.shortcode)).toMatchObject({
      workProgress: { current: { state: "failed", finished: true } },
    });
  });

  it("reports an unknown total for exploratory work with no targets", async () => {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "background",
      trigger: "manual",
      status: "running",
    });
    const owner = (await readRun(id))!;
    expect(await getRunLiveProgress(ctx.db, owner.shortcode)).toMatchObject({
      workProgress: {
        current: { processed: 0, total: null, failures: 0, etaSeconds: null },
      },
    });
  });

  it("pages each step in order, keeps failures with raw errors, and retries only the failed step", async () => {
    const { id, params } = await startRun();
    const exif = scripted(
      "exif",
      [
        {
          kind: "progress",
          delta: { done: 2 },
          cursor: 2,
          done: false,
        },
        {
          kind: "progress",
          delta: { done: 2, failed: 1 },
          errors: [
            {
              at: new Date().toISOString(),
              message: "R2 object not found: synthetic/IMG-0001.heic (404)",
              ref: "image:synthetic-1",
            },
          ],
          cursor: 5,
          done: true,
        },
      ],
      5,
    );
    const embed = scripted("embeddings", [{ kind: "progress", done: true }], 0);
    const drivers: StepPlan = [exif.entry, embed.entry];

    expect(await drive(params, drivers)).toEqual([
      "continue",
      "continue",
      "continue",
      "finished",
    ]);
    expect(exif.seen.map((call) => call.cursor)).toEqual([null, 2]);
    const steps = await readRunSteps(ctx.db, id);
    expect(
      steps.map(({ key, state, found, done, failed, left }) => ({
        key,
        state,
        found,
        done,
        failed,
        left,
      })),
    ).toEqual([
      { key: "exif", state: "failed", found: 5, done: 4, failed: 1, left: 0 },
      {
        key: "embeddings",
        state: "done",
        found: 0,
        done: 0,
        failed: 0,
        left: 0,
      },
    ]);
    expect(steps[0]?.errors[0]).toMatchObject({
      message: "R2 object not found: synthetic/IMG-0001.heic (404)",
      ref: "image:synthetic-1",
    });
    const finished = await readRun(id);
    expect(finished).toMatchObject({
      status: "needs_review",
      failureCode: "step_failures",
      routine: false,
    });
    expect(
      (finished?.progressHistory ?? []).map((event) => event.phase),
    ).toEqual(expect.arrayContaining(["step_failed", "finished"]));

    // Retry re-admits only the failed step's failures, not finished steps.
    exif.pages.push({
      kind: "progress",
      delta: { done: 1 },
      cursor: 5,
      done: true,
    });
    await retryRunStep(ctx.db, id, "exif");
    const relaunched = await readRun(id);
    const attempt = attemptOf(relaunched);
    expect(await drive({ runId: id, attempt }, drivers)).toEqual([
      "continue",
      "finished",
    ]);
    expect(exif.seen.at(-1)?.retried).toEqual(["image:synthetic-1"]);
    expect(embed.seen).toHaveLength(1);
    expect(await readRun(id)).toMatchObject({ status: "completed" });
    // The superseded attempt can no longer write.
    expect(await advanceStepRun(ctx.db, params, drivers)).toEqual({
      kind: "lost",
    });
  });

  // A count step freezes its population once; inputs that left eligibility
  // before the pager reached them end as `removed`, never as 100% done.
  it("freezes a step's count once and ends departed inputs as removed", async () => {
    const { id, params } = await startRun();
    const scan = scripted(
      "scan",
      [
        { kind: "progress", delta: { done: 3 }, cursor: 3, done: false },
        { kind: "progress", delta: { done: 4 }, cursor: 7, done: true },
      ],
      10,
    );
    await advanceStepRun(ctx.db, params, [scan.entry]);
    expect((await readRunSteps(ctx.db, id))[0]).toMatchObject({
      state: "running",
      found: 10,
      done: 3,
      left: 7,
      meta: { input: { mode: "count", total: 10 } },
    });
    await drive(params, [scan.entry]);
    expect(scan.counts()).toBe(1);
    expect((await readRunSteps(ctx.db, id))[0]).toMatchObject({
      state: "done",
      found: 10,
      done: 7,
      left: 0,
      meta: { tallies: { removed: 3 } },
    });
  });

  // A tally step has no denominator: progress never shows a total or ETA.
  it("reports a tally step's work without a total", async () => {
    const { id, params } = await startRun();
    const tally = scripted("tally", [
      { kind: "progress", delta: { done: 4 }, cursor: 4, done: false },
    ]);
    await advanceStepRun(ctx.db, params, [tally.entry]);
    expect((await readRunSteps(ctx.db, id))[0]).toMatchObject({
      found: 0,
      done: 4,
      left: null,
    });
    const owner = (await readRun(id))!;
    expect(await getRunLiveProgress(ctx.db, owner.shortcode)).toMatchObject({
      workProgress: {
        current: { processed: 4, total: null, etaSeconds: null },
      },
    });
  });

  it("marks a scheduled pass that found nothing as routine", async () => {
    const { id, params } = await startRun("scheduled");
    const idle = scripted("idle", [{ kind: "progress", done: true }], 0);
    await drive(params, [idle.entry]);
    expect(await readRun(id)).toMatchObject({
      status: "completed",
      routine: true,
    });
  });

  it("permits the member to retry a failed step on a cancelled Run", async () => {
    const { id, params } = await startRun();
    const broken = scripted(
      "exif",
      [
        {
          kind: "progress",
          delta: { failed: 1 },
          errors: [
            { at: new Date().toISOString(), message: "Synthetic item failed" },
          ],
          done: true,
        },
      ],
      1,
    );
    await drive(params, [broken.entry]);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "failed", failureCode: "user_cancelled" })
      .where(eq(run.id, id));
    await retryRunStep(ctx.db, id, "exif");
    expect(await readRun(id)).toMatchObject({
      status: "running",
      failureCode: null,
    });
    expect((await readRunSteps(ctx.db, id))[0]?.state).toBe("queued");
  });

  // Retrying an old pass while another is active must not hit the unique index.
  it("preserves a retained maintenance failure when its retry cannot execute", async () => {
    const { id, params } = await startRun();
    const broken = scripted(
      "broken",
      [
        {
          kind: "progress",
          delta: { failed: 1 },
          errors: [
            { at: new Date().toISOString(), message: "Synthetic item failed" },
          ],
          done: true,
        },
      ],
      1,
    );
    await drive(params, [broken.entry]);
    const active = await startRun();
    await expect(retryRunStep(ctx.db, id, "broken")).rejects.toThrow(
      /is still running or paused; retry this step once it ends/,
    );
    expect((await readRunSteps(ctx.db, id))[0]?.state).toBe("failed");
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed" })
      .where(eq(run.id, active.id));
    const before = {
      owner: await readRun(id),
      steps: await readRunSteps(ctx.db, id),
    };
    // Historical keys must not reopen work that the current plan cannot execute.
    await expect(retryRunStep(ctx.db, id, "broken")).rejects.toThrow(
      "This retained step has no current executor; its failures remain preserved.",
    );
    expect({
      owner: await readRun(id),
      steps: await readRunSteps(ctx.db, id),
    }).toEqual(before);
  });

  // Failure mode (review): the error sample holds 20, so a retry that read it
  // re-admitted 20 failures and silently dropped the rest.
  it.each([0, 1])(
    "re-admits every failed item on retry after %i committed pages",
    async (pages) => {
      const { id, params } = await startRun();
      const refs = Array.from({ length: 25 }, (_, n) => `image:synthetic-${n}`);
      const exif = scripted(
        "exif",
        [
          {
            kind: "progress",
            delta: { failed: 25 },
            errors: refs.map((ref) => ({
              at: new Date().toISOString(),
              message: "R2 object not found (404)",
              ref,
            })),
            done: true,
          },
        ],
        25,
      );
      await drive(params, [exif.entry]);
      expect((await readRunSteps(ctx.db, id))[0]?.errors).toHaveLength(20);
      // Historical failures can predate the page ledger while retaining their full failure roster.
      await getDb(ctx.db)
        .update(runStep)
        .set({ pages })
        .where(eq(runStep.runId, id));
      exif.pages.push({ kind: "progress", delta: { done: 25 }, done: true });
      await retryRunStep(ctx.db, id, "exif");
      const attempt = attemptOf(await readRun(id));
      await drive({ runId: id, attempt }, [exif.entry]);
      expect(exif.seen.at(-1)?.retried).toEqual(refs);
      expect(exif.seen.at(-1)?.retrying).toBe(true);
    },
  );

  // Failure mode (review): reconcile fails a Run whose first dispatch was lost,
  // and recovery only looked at running attempt-0 Runs, so it never relaunched.
  it("leaves a funding stop inside a step to the step engine", async () => {
    const { id } = await startRun("scheduled");
    const { pauseExecutionRun } =
      await import("~/server/domains/run/repo/execution-context");
    await pauseExecutionRun(ctx.db, id, "Waiting for free AI capacity");
    expect(await readRun(id)).toMatchObject({
      status: "running",
      endedAt: null,
    });
  });

  it("skips ensureRunSteps and redundant Run reads on steady-state step pages while fencing cancellation", async () => {
    const { withDatabaseOperationMetrics } =
      await import("~/server/db/db-observability");
    const { id, params } = await startRun();
    const scan = scripted("scan", [
      { kind: "progress", delta: { done: 1 }, cursor: 1, done: false },
      { kind: "progress", delta: { done: 1 }, cursor: 2, done: false },
      { kind: "progress", delta: { done: 1 }, cursor: 3, done: true },
    ]);
    // Page 1 creates RunStep rows and transitions the step to running.
    await advanceStepRun(ctx.db, params, [scan.entry]);
    const prefetched = await readRun(id);
    expect(prefetched).toBeDefined();

    // Page 2 with prefetchedOwner: listRunSteps + recordRunStepPage (BEGIN, Pass fence, guarded UPDATE, recordChange, COMMIT) — no ensureRunSteps INSERT and no extra Run SELECT.
    const steady = await withTestRunExecution(ctx.db, id, () =>
      withDatabaseOperationMetrics(async (metrics) => {
        const result = await advanceStepRunImplementation(
          ctx.db,
          params,
          [scan.entry],
          prefetched,
        );
        return { result, queries: metrics.queryCount };
      }),
    );
    expect(steady.result).toEqual({ kind: "continue" });
    expect(steady.queries).toBeLessThanOrEqual(6);

    // If a member cancels the Run while page 3 executes, the guarded UPDATE detects it and stops AI work.
    const cancelDuringPage = scripted("scan", [
      { kind: "progress", delta: { done: 1 }, cursor: 4, done: true },
    ]);
    const originalPage = cancelDuringPage.entry.driver.page;
    cancelDuringPage.entry.driver.page = async (stepCtx) => {
      await getDb(ctx.db)
        .update(run)
        .set({ status: "failed", failureCode: "user_cancelled" })
        .where(eq(run.id, id));
      return originalPage(stepCtx);
    };
    const cancelled = await advanceStepRun(
      ctx.db,
      params,
      [cancelDuringPage.entry],
      prefetched,
    );
    expect(cancelled).toEqual({ kind: "lost" });
    const [stepRow] = await readRunSteps(ctx.db, id);
    expect(stepRow?.done).toBe(2);
    expect(stepRow?.state).toBe("running");
  });

  it("keeps intermediate step cursors and pause state in hosted RunDO state and skips zero-delta cursor-only Neon writes", async () => {
    const { withDatabaseOperationMetrics } =
      await import("~/server/db/db-observability");
    const { withHostedStepState } = await import("../repo/hosted-step-state");
    const { id, params } = await startRun();
    const cursors = new Map<
      string,
      { cursor: unknown; pendingPages: number; dirty: boolean }
    >();
    let pauseState: {
      stepKey: string;
      reason: string;
      untilMs: number | null;
      waitReason?:
        | "provider_capacity"
        | "ai_funding_window"
        | "device"
        | "rate_limit";
    } | null = null;
    const port = {
      readStepCursor: (key: string) => cursors.get(key) ?? null,
      writeStepCursor: (
        key: string,
        entry: { cursor: unknown; pendingPages: number; dirty: boolean },
      ) => {
        cursors.set(key, entry);
      },
      clearStepCursor: (key: string) => {
        cursors.delete(key);
      },
      listDirtyCursors: () =>
        [...cursors.entries()]
          .filter(([, entry]) => entry.dirty)
          .map(([stepKey, entry]) => ({ stepKey, entry })),
      readPause: () => pauseState,
      writePause: (next: typeof pauseState) => {
        pauseState = next;
      },
    };

    const resumeAt = new Date(Date.now() + 60_000);
    const seenCursors: unknown[] = [];
    const scan = scripted("scan", [
      { kind: "progress", cursor: "p1", done: false },
      { kind: "progress", cursor: "p2", done: false },
      { kind: "progress", delta: { done: 1 }, cursor: "p3", done: false },
      {
        kind: "paused",
        reason: "Rate limited",
        until: resumeAt,
        waitReason: "rate_limit",
        cursor: "p4",
      },
      { kind: "progress", delta: { done: 1 }, cursor: "p5", done: true },
    ]);
    const origPage = scan.entry.driver.page;
    scan.entry.driver.page = async (stepCtx) => {
      seenCursors.push(stepCtx.step.cursor);
      return origPage(stepCtx);
    };

    // Page 1 starts the step (writes startRunStep) then defers the zero-delta cursor advance into DO state.
    await withHostedStepState(port, () =>
      advanceStepRun(ctx.db, params, [scan.entry]),
    );
    expect(cursors.get("scan")).toEqual({
      cursor: "p1",
      pendingPages: 1,
      dirty: true,
    });
    const prefetched = await readRun(id);

    // Page 2 (zero-delta cursor advance) sees "p1" from DO state and performs ONLY listRunSteps (1 query, zero Neon writes).
    const page2 = await withHostedStepState(port, () =>
      withTestRunExecution(ctx.db, id, () =>
        withDatabaseOperationMetrics(async (metrics) => {
          const result = await advanceStepRunImplementation(
            ctx.db,
            params,
            [scan.entry],
            prefetched,
          );
          return { result, queries: metrics.queryCount };
        }),
      ),
    );
    expect(page2.result).toEqual({ kind: "continue" });
    expect(page2.queries).toBe(1);
    expect(cursors.get("scan")).toEqual({
      cursor: "p2",
      pendingPages: 2,
      dirty: true,
    });

    // Page 3 has a delta: flushes pages (+3 total: 2 buffered + 1 current) while keeping cursor in DO.
    await withHostedStepState(port, () =>
      advanceStepRun(ctx.db, params, [scan.entry], prefetched),
    );
    const [afterPage3] = await readRunSteps(ctx.db, id);
    expect(afterPage3?.pages).toBe(3);
    expect(afterPage3?.done).toBe(1);
    expect(afterPage3?.cursor).toBeNull();
    expect(cursors.get("scan")).toEqual({
      cursor: "p3",
      pendingPages: 0,
      dirty: true,
    });

    // Page 4 pauses: returns pause payload directly, stores DO pause state, and flushes cursor + pause fields to Neon.
    const paused = await withHostedStepState(port, () =>
      advanceStepRun(ctx.db, params, [scan.entry], prefetched),
    );
    expect(paused).toEqual({
      kind: "paused",
      stepKey: "scan",
      reason: "Rate limited",
      until: resumeAt,
      waitReason: "rate_limit",
    });
    expect(pauseState).toEqual({
      stepKey: "scan",
      reason: "Rate limited",
      untilMs: resumeAt.getTime(),
      waitReason: "rate_limit",
    });
    const [afterPause] = await readRunSteps(ctx.db, id);
    expect(afterPause?.state).toBe("paused");
    expect(afterPause?.cursor).toBe("p4");
    expect(afterPause?.pausedReason).toBe("Rate limited");

    // Resume Run in Neon, run page 5: clears DO state and flushes final cursor.
    await getDb(ctx.db)
      .update(run)
      .set({ status: "running", failureCode: null, dispatchError: null })
      .where(eq(run.id, id));
    await withHostedStepState(port, () =>
      advanceStepRun(ctx.db, params, [scan.entry]),
    );
    expect(cursors.size).toBe(0);
    expect(pauseState).toBeNull();
    expect(seenCursors).toEqual([null, "p1", "p2", "p3", "p4"]);
    const [finalRow] = await readRunSteps(ctx.db, id);
    expect(finalRow?.state).toBe("done");
    expect(finalRow?.cursor).toBe("p5");
    expect(finalRow?.pages).toBe(5);
  });

  it("matches runWork ask counts in one statement via runAskSummary", async () => {
    const { withDatabaseOperationMetrics } =
      await import("~/server/db/db-observability");
    const { repositoryQueries } =
      await import("~/server/db/repository-access.boundary");
    const { runAskSummary, runWork } = await import("~/server/kernel/api");
    const { id } = await startRun();
    const q = repositoryQueries(ctx.db);
    const rejectedError = JSON.stringify({
      causes: [{ name: "ProviderRejectedError", status: 400 }],
    });
    const producer = "model";
    const answered = "answered";
    const queued = "queued";
    const unknown = "unknown";
    const unknownError = "synthetic ambiguous outcome";
    const exhaustedError = "synthetic exhausted error";
    // Insert one Ask in each classification: answered, abandoned, stuck (unknown),
    // stuck (exhausted), rejected (ended), and queued (pending).
    await q.execute(sql`
      WITH inserted AS (
        INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input, state, attempts, "maxAttempts", "cancelledAt", "lastError")
        VALUES
          ('syn-summary-answered-' || ${id}, 'fields.extract', ${producer}, '1', '{}'::jsonb, ${answered}, 1, 3, NULL, NULL),
          ('syn-summary-abandoned-' || ${id}, 'fields.extract', ${producer}, '1', '{}'::jsonb, ${queued}, 0, 3, now(), NULL),
          ('syn-summary-unknown-' || ${id}, 'fields.extract', ${producer}, '1', '{}'::jsonb, ${unknown}, 1, 3, NULL, ${unknownError}),
          ('syn-summary-exhausted-' || ${id}, 'fields.extract', ${producer}, '1', '{}'::jsonb, ${queued}, 3, 3, NULL, ${exhaustedError}),
          ('syn-summary-rejected-' || ${id}, 'fields.extract', ${producer}, '1', '{}'::jsonb, ${queued}, 3, 3, NULL, ${rejectedError}),
          ('syn-summary-pending-' || ${id}, 'fields.extract', ${producer}, '1', '{}'::jsonb, ${queued}, 0, 3, NULL, NULL)
        RETURNING id
      )
      INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId")
      SELECT id, 'fields', 'run:' || ${id}, ${id}::uuid FROM inserted`);

    const full = await runWork(ctx.db, id);
    const expected = {
      total: full.asks.length,
      completed: full.asks.filter((ask) => ask.state === "answered").length,
      failed: full.asks.filter(
        (ask) =>
          ask.stage === "stuck" ||
          (ask.stage === "ended" && ask.state !== "abandoned"),
      ).length,
      skipped: full.asks.filter((ask) => ask.state === "abandoned").length,
    };
    const measured = await withDatabaseOperationMetrics(async (metrics) => {
      const summary = await runAskSummary(ctx.db, id);
      return { summary, queries: metrics.queryCount };
    });
    expect(measured.queries).toBe(1);
    expect(measured.summary).toEqual({
      ...expected,
      pending:
        expected.total -
        expected.completed -
        expected.failed -
        expected.skipped,
    });
    expect(measured.summary).toEqual({
      total: 6,
      completed: 1,
      failed: 3,
      skipped: 1,
      pending: 1,
    });
  });

  it("looks up reclassification receipts by exact key without scanning the Run", async () => {
    const { withDatabaseOperationMetrics } =
      await import("~/server/db/db-observability");
    const { mailHandlingReceipt } = await import("~/server/db/retained-tables");
    const {
      readReclassificationReceiptByKey,
      readReclassificationReceiptsByKeys,
      reclassificationReceiptKey,
    } =
      await import("~/server/domains/purchase-import/repo/gmail/reclassification-receipt");
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic receipt member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const { id } = await startRun();
    const mailboxId = crypto.randomUUID();
    const emails = await Promise.all(
      [1, 2, 3].map(async (n) => {
        const checksum = String(n).repeat(64);
        return insertWithShortcode(ctx.db, "email", {
          ledgerPartyId: party.id,
          mailboxId,
          messageId: `synthetic-rcp-msg-${n}`,
          threadId: `synthetic-rcp-thread-${n}`,
          sender: "sender@example.test",
          subject: `Synthetic ${n}`,
          receivedAt: new Date(),
          checksum,
          status: "pending",
          runId: id,
        });
      }),
    );
    await getDb(ctx.db)
      .insert(mailHandlingReceipt)
      .values(
        emails.map((mail) => ({
          runId: id,
          emailId: mail.id,
          key: reclassificationReceiptKey(id, mail.id, mail.checksum),
          receipt: {
            result: {
              id: mail.shortcode,
              outcome: "confirmed",
              classification: "related",
              stage: null,
              conflict: false,
              error: null,
            },
            observationId: null,
            sourceChecksum: mail.checksum,
          },
        })),
      );

    const point = await withDatabaseOperationMetrics(async (metrics) => {
      const receipt = await readReclassificationReceiptByKey(
        ctx.db,
        id,
        emails[1]!.id,
        emails[1]!.checksum,
      );
      return { receipt, queries: metrics.queryCount };
    });
    expect(point.queries).toBe(1);
    expect(point.receipt?.emailId).toBe(emails[1]!.id);
    expect(point.receipt?.result.outcome).toBe("confirmed");

    const missing = await readReclassificationReceiptByKey(
      ctx.db,
      id,
      emails[1]!.id,
      "9".repeat(64),
    );
    expect(missing).toBeNull();

    const batch = await readReclassificationReceiptsByKeys(ctx.db, id, [
      reclassificationReceiptKey(id, emails[0]!.id, emails[0]!.checksum),
      reclassificationReceiptKey(id, emails[2]!.id, emails[2]!.checksum),
    ]);
    expect(batch.size).toBe(2);
    expect(
      batch.get(
        reclassificationReceiptKey(id, emails[0]!.id, emails[0]!.checksum),
      )?.emailId,
    ).toBe(emails[0]!.id);
  });
});

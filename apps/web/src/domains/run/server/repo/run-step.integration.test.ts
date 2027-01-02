import type { ReportBlock } from "@cubby/schemas/entity-report";
import { runShortcode, type RunId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { runStepsBlocks } from "~/domains/run/server/repo/report-run";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { getDb } from "~/server/db/helpers/core";
import { answer, run, runStep } from "~/server/db/schema";

import { ensureRun } from "./ensure-run";
import {
  listRunSteps,
  listRunStepsForRuns,
  otherActiveRun,
  readRunSteps,
  readRunStepsForRuns,
} from "./run-step";
import { getRunWorkProgress } from "./work-progress";

const startedAt = new Date("2026-09-20T16:00:00.000Z");
const endedAt = new Date("2026-09-20T16:00:05.000Z");

const countInput = (total: number) => ({
  mode: "count" as const,
  total,
  boundary: null,
  countedAt: startedAt.toISOString(),
});

const evalStep = (
  runId: RunId,
  position: number,
  snapshot: { done: number; found: number; processed: number; total: number },
): typeof runStep.$inferInsert => ({
  runId,
  key: "field_evaluate",
  label: "Fields: saved answers",
  position,
  state: "done",
  found: snapshot.found,
  done: snapshot.done,
  pages: 1,
  startedAt,
  endedAt,
  meta: {
    input: countInput(snapshot.found),
    tallies: { answers: snapshot.done },
    work: {
      current: {
        phase: "field_evaluate",
        label: "Fields: saved answers",
        unit: "answers",
        processed: snapshot.processed,
        total: snapshot.total,
        failures: 0,
        finished: true,
        ratePerSecond: 5,
        sampledAt: endedAt.toISOString(),
      },
      completed: [],
    },
  },
});

const answerRow = (
  inputHash: string,
  runId: string,
  feature = FIELD_SUGGESTION_FEATURE.feature,
): typeof answer.$inferInsert => ({
  inputHash,
  feature,
  producer: "model",
  promptVersion: "v1",
  output: { ok: true },
  runId,
});

describe("field_evaluate live answer projection", () => {
  const ctx = withTestDb();

  it("projects persisted answers onto terminal field_evaluate across shared reads while keeping listRunSteps raw", async () => {
    const q = getDb(ctx.db);
    const seedSweep = async () => {
      const id = await ensureRun(ctx.db, ctx.actor, {
        purpose: "sweep",
        trigger: "manual",
        input: { kind: "sweep", families: [{ family: "field", scope: {} }] },
      });
      const [row] = await q
        .update(run)
        .set({ status: "completed", startedAt, endedAt })
        .where(eq(run.id, id))
        .returning({ shortcode: run.shortcode });
      return { id, code: runShortcode.parse(row!.shortcode) };
    };

    const zero = await seedSweep();
    const skewed = await seedSweep();

    await q.insert(runStep).values([
      {
        runId: zero.id,
        key: "field_roster",
        label: "Fields: roster",
        position: 0,
        state: "done",
        found: 2,
        done: 2,
        pages: 1,
        startedAt,
        endedAt,
        meta: { input: countInput(2), tallies: { asks: 4 } },
      },
      evalStep(zero.id, 1, { done: 0, found: 0, processed: 0, total: 0 }),
      evalStep(skewed.id, 0, { done: 2, found: 2, processed: 5, total: 2 }),
    ]);

    await q
      .insert(answer)
      .values([
        answerRow("synthetic-late-1", zero.id),
        answerRow("synthetic-late-2", zero.id),
        answerRow("synthetic-other-feature", zero.id, "other_feature"),
        answerRow("synthetic-skewed-1", skewed.id),
        answerRow("synthetic-skewed-2", skewed.id),
      ]);

    // Raw reads stay untouched for drivers and retries.
    expect(
      (await listRunSteps(ctx.db, zero.id)).find(
        (step) => step.key === "field_evaluate",
      ),
    ).toMatchObject({ found: 0, done: 0 });
    expect(
      (await listRunStepsForRuns(ctx.db, [zero.id, skewed.id])).find(
        (step) => step.runId === skewed.id && step.key === "field_evaluate",
      )?.meta?.work?.current,
    ).toMatchObject({ processed: 5, total: 2, ratePerSecond: 5 });

    // Shared projections agree on persisted counts without altering dispatch.
    const projected = await readRunSteps(ctx.db, zero.id);
    expect(projected.find((step) => step.key === "field_roster")).toMatchObject(
      { found: 2, done: 2, meta: { tallies: { asks: 4 } } },
    );
    expect(
      projected.find((step) => step.key === "field_evaluate"),
    ).toMatchObject({
      found: 2,
      done: 2,
      left: 0,
      meta: {
        input: { mode: "count", total: 2 },
        tallies: { answers: 2 },
        work: { current: { processed: 2, total: 2 } },
      },
    });
    expect(
      (await readRunStepsForRuns(ctx.db, [zero.id, skewed.id])).find(
        (step) => step.runId === skewed.id && step.key === "field_evaluate",
      )?.meta?.work?.current,
    ).toMatchObject({ processed: 2, total: 2, ratePerSecond: null });

    expect(await getRunWorkProgress(ctx.db, zero.code)).toMatchObject({
      current: { phase: "field_evaluate", processed: 2, total: 2 },
    });
    expect(await getRunWorkProgress(ctx.db, skewed.code)).toMatchObject({
      current: { phase: "field_evaluate", processed: 2, total: 2 },
    });

    const blocks = runStepsBlocks({
      code: zero.code,
      purpose: "sweep",
      status: "completed",
      canRetry: true,
      input: { families: [{ family: "field", scope: {} }] },
      steps: projected,
    });
    const stepsBlock = blocks.find(
      (block): block is Extract<ReportBlock, { kind: "records" }> =>
        block.kind === "records" && block.title === "Steps",
    );
    expect(
      stepsBlock?.rows.find((entry) => entry.key === "field_roster"),
    ).toMatchObject({
      trailing: "2 of 2 entities",
      lines: expect.arrayContaining([
        expect.objectContaining({ text: "4 asks" }),
      ]),
    });
    expect(
      stepsBlock?.rows.find((entry) => entry.key === "field_evaluate"),
    ).toMatchObject({
      trailing: "2 of 2 answers",
      lines: expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining("2 done") }),
        expect.objectContaining({ text: "2 answers" }),
      ]),
    });
  });

  it("ignores soft-deleted and retired Runs in otherActiveRun", async () => {
    const q = getDb(ctx.db);
    const deleted = await ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "manual",
    });
    await q
      .update(run)
      .set({ status: "running", deletedAt: new Date() })
      .where(eq(run.id, deleted));
    const retired = await ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "manual",
    });
    await q
      .update(run)
      .set({ status: "paused_auth", retiredAt: new Date() })
      .where(eq(run.id, retired));
    const current = await ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "manual",
    });

    expect(await otherActiveRun(ctx.db, "sweep", current)).toBeNull();

    const active = await ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "manual",
    });
    const [activeRow] = await q
      .select({ shortcode: run.shortcode })
      .from(run)
      .where(eq(run.id, active));
    expect(await otherActiveRun(ctx.db, "sweep", current)).toBe(
      activeRow!.shortcode,
    );
  });
});

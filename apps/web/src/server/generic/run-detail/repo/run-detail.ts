import type { ActorContext } from "@cubby/schemas/context";
import { sweepRunInput } from "@cubby/schemas/run-fields";
import type { SuggestionFamily } from "@cubby/schemas/suggestion";
import { eq } from "drizzle-orm";

import {
  type RunDecisionsOut,
  type RunDetailStepsOut,
} from "~/contracts/run-detail.contract";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";
import { loadRunDetailHooks } from "~/server/entity-kernel/plugins";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const iso = (date: Date | null) => date?.toISOString() ?? null;

/** A Run's stored steps in order, with raw meta for the view model to read. */
export async function readRunDetailSteps(
  db: Database,
  code: string,
  viewer: ActorContext,
): Promise<RunDetailStepsOut> {
  const runId = await resolveOrThrow(db, "run", code);
  const { readRunSteps, readRunStepRetryRefusal } = await loadRunDetailHooks();
  const [owner, steps, refusal] = await Promise.all([
    getDb(db)
      .select({ purpose: run.purpose, status: run.status, input: run.input })
      .from(run)
      .where(eq(run.id, runId)),
    readRunSteps(db, runId),
    readRunStepRetryRefusal(db, runId, viewer),
  ]);
  if (!owner[0]) throw new Error(`Run ${code} does not exist`);
  return {
    purpose: owner[0].purpose,
    status: owner[0].status,
    canRetrySteps: refusal === null,
    input:
      owner[0].purpose === "sweep"
        ? (sweepRunInput.safeParse(owner[0].input).data ?? null)
        : null,
    steps: steps.map((step) => ({
      key: step.key,
      label: step.label,
      position: step.position,
      state: step.state,
      found: step.found,
      done: step.done,
      failed: step.failed,
      skipped: step.skipped,
      left: step.left,
      pages: step.pages,
      pausedReason: step.pausedReason,
      pausedUntil: iso(step.pausedUntil),
      startedAt: iso(step.startedAt),
      endedAt: iso(step.endedAt),
      errors: step.errors,
      meta: step.meta ?? null,
    })),
  };
}

/** Legacy Suggestion-table decisions are retired; validate the Run shortcode and return empty. */
export async function readRunDecisions(
  db: Database,
  code: string,
  _family: SuggestionFamily,
): Promise<RunDecisionsOut> {
  await resolveOrThrow(db, "run", code);
  return { rows: [], total: 0 };
}

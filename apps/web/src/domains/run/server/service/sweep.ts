import { buildActorContext } from "@cubby/schemas/context";
import { suggestFieldKeys } from "@cubby/schemas/entity-fields";
import { shortcodeEntities } from "@cubby/schemas/entity-manifest";
import type { RunId } from "@cubby/schemas/identifiers";
import {
  sweepRunInput,
  reconciliationSelection,
  isMemberStartedRun,
  type RunCause,
  type SweepFamily,
  type SweepFamilyScope,
} from "@cubby/schemas/run-fields";
import type { RunStepError } from "@cubby/schemas/run-step";
import { z } from "zod";

import { resolveDeviceIdForInstall } from "~/domains/device/server/repo/device-participation";
import { settleFieldAnswerEffects } from "~/server/ai/fields/repo/answer-effects";
import { fieldsPlanOf } from "~/server/ai/fields/repo/plan";
import type { Database } from "~/server/db";
import {
  resolveEntityIdentity,
  resolveEntityIdentityById,
} from "~/server/entity-kernel/repo/entity-identity";
import { buildCrudServices } from "~/server/http/request-context";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";
import { currentRunExecution } from "~/server/workflows/runs/execution";
import { launchWorkflowRun } from "~/server/workflows/runs/lifecycle";

import { ensureRun } from "../repo/ensure-run";
import { runFieldAnswerCount } from "../repo/run-field-answers";
import type { StepRunOwner } from "../repo/run-step";
import type { StepDriversFor } from "./run-step-registry";
import {
  rosterSuggestionTargetsPage,
  suggestionSweepInput,
} from "./suggestion-sweep";

/**
 * Starts a Sweep: the declared steps of each family in scope, run by the
 * universal task. Scheduled Sweeps run one at a time, oldest first
 * (`scheduledSweepAhead`). A scheduled Sweep that found nothing ends routine.
 */
export async function startSweep(
  db: Database,
  actor: Parameters<typeof ensureRun>[1],
  input: {
    trigger: "manual" | "scheduled";
    families: readonly SweepFamilyScope[];
    /** The Run whose completion started this Sweep, nested under it. */
    parentRunId?: RunId;
    cause?: RunCause;
  },
) {
  if (actor.runId) throw new Error("A delegated Run cannot start a Sweep");
  if (
    input.families.some((entry) => entry.family === "reconciliation") &&
    (input.trigger !== "manual" || !actor.userId)
  )
    throw new Error("Reconciliation requires a member-started Sweep");
  const runId = await ensureRun(db, actor, {
    purpose: "sweep",
    trigger: input.trigger,
    status: "running",
    parentRunId: input.parentRunId,
    cause: input.cause,
    input: sweepRunInput.parse({ kind: "sweep", families: input.families }),
  });
  await launchWorkflowRun(db, { runId, purpose: "sweep" });
  return runId;
}

/**
 * What a Sweep would look at: each family's first counted step, the same
 * COUNT that step freezes when it starts. Nothing runs.
 */
export async function estimateSweep(
  db: Database,
  families: readonly SweepFamilyScope[],
) {
  const boundary = new Date().toISOString();
  return Promise.all(
    families.map(async (entry) => ({
      family: entry.family,
      records: await countFamilyInput(db, entry, boundary),
    })),
  );
}

type FamilyScope<F extends SweepFamily> = Extract<
  SweepFamilyScope,
  { family: F }
>["scope"];

/** The scope a Sweep's input gave one family. */
function scopeOf<F extends SweepFamily>(
  run: StepRunOwner,
  family: F,
): FamilyScope<F> {
  const entry = sweepRunInput
    .parse(run.input)
    .families.find((candidate) => candidate.family === family);
  if (!entry) throw new Error(`This Sweep does not cover ${family}`);
  // SAFETY: the discriminant matched, so the scope is this family's.
  return entry.scope as FamilyScope<F>;
}

/** Each family's first counted step: its frozen COUNT and the Sweep estimate. */
const familyInputCount = {
  // Targets come from the Sweep's own input, a closed population.
  field: async (_db, scope) => fieldTargets(scope.targets).length,
  reconciliation: async (_db, scope) => reconciliationSelection(scope).length,
} satisfies {
  [F in SweepFamily]: (
    db: Database,
    scope: FamilyScope<F>,
    boundary: string,
  ) => Promise<number>;
};

const countFamilyInput = (
  db: Database,
  entry: SweepFamilyScope,
  boundary: string,
) =>
  // SAFETY: the entry's discriminant selects the counter for its own scope.
  (
    familyInputCount[entry.family] as (
      db: Database,
      scope: SweepFamilyScope["scope"],
      boundary: string,
    ) => Promise<number>
  )(db, entry.scope, boundary);

/** The entity × decision-field targets a field Sweep covers. */
function fieldTargets(
  targets?: Extract<SweepFamilyScope, { family: "field" }>["scope"]["targets"],
) {
  if (targets?.length) return targets;
  const byEntity = new Map<string, string[]>();
  for (const key of suggestFieldKeys) {
    const [entity = "", field = ""] = key.split(".");
    byEntity.set(entity, [...(byEntity.get(entity) ?? []), field]);
  }
  return [...byEntity].map(([entity, fields]) => ({
    entity,
    fields,
    filters: {},
  }));
}

const fieldRosterCursorSchema = z.union([
  z
    .number()
    .int()
    .nonnegative()
    .transform((targetIndex) => ({ targetIndex, pageIndex: 0 })),
  z.object({
    targetIndex: z.number().int().nonnegative(),
    pageIndex: z.number().int().nonnegative(),
  }),
]);

const fieldEvaluateCursorSchema = z
  .object({
    field: z.string(),
    recordId: z.string(),
  })
  .nullable();

const fieldRoster: StepDriversFor<"sweep">["field_roster"] = {
  count: async ({ db, run }) => ({
    total: await familyInputCount.field(db, scopeOf(run, "field")),
    boundary: null,
  }),
  page: async ({ db, run, step }) => {
    const targets = fieldTargets(scopeOf(run, "field").targets);
    const { targetIndex, pageIndex } = fieldRosterCursorSchema.parse(
      step.cursor ?? 0,
    );
    const target = targets[targetIndex];
    if (!target) return { kind: "progress", done: true };
    const deviceId = run.deviceId
      ? await resolveDeviceIdForInstall(db, run.deviceId)
      : null;
    const context = {
      ...buildCrudServices(db),
      actorContext: buildActorContext(run.actorUserId, run.channel, {
        oauthClientId: run.oauthClientId,
        deviceId,
        deviceInstallId: run.deviceId,
        runId: run.id,
      }),
    };
    const input = await suggestionSweepInput(db, {
      entity: z.enum(shortcodeEntities).parse(target.entity),
      fields: target.fields,
      filters: z.record(z.string(), z.json()).parse(target.filters),
    });
    const page = await rosterSuggestionTargetsPage(
      db,
      run.id,
      input,
      { context },
      pageIndex,
    );
    const nextCursor = page.hasMore
      ? { targetIndex, pageIndex: pageIndex + 1 }
      : { targetIndex: targetIndex + 1, pageIndex: 0 };
    return {
      kind: "progress",
      delta: { done: page.hasMore ? 0 : 1 },
      tallies: { asks: page.queued },
      cursor: nextCursor,
      done: !page.hasMore && targetIndex + 1 >= targets.length,
    };
  },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fieldEvaluate: StepDriversFor<"sweep">["field_evaluate"] = {
  count: async ({ db, run }) => ({
    total: await runFieldAnswerCount(db, run.id),
    boundary: null,
  }),
  page: async ({ db, run, step }) => {
    // The roster queued each record's `fields` job; their Answers are already stored.
    const completed = await runFieldAnswerCount(db, run.id);
    const failed = 0;
    const skipped = 0;
    const pending = 0;
    let effects:
      | Awaited<
          ReturnType<
            typeof import("~/server/ai/fields/repo/answer-effects").settleFieldAnswerEffects
          >
        >
      | undefined;
    if (pending === 0) {
      const cursor = fieldEvaluateCursorSchema.parse(step.cursor ?? null);
      effects = await settleFieldAnswerEffects(
        db,
        run.id,
        buildActorContext(run.actorUserId, run.channel, { runId: run.id }),
        { cursor },
      );
    }
    const settlingMore = Boolean(effects?.more);
    return {
      kind: "progress",
      absolute: true,
      delta: {
        done: completed - step.done,
        failed: failed - step.failed,
        skipped: skipped - step.skipped,
      },
      tallies: { answers: completed, pending },
      cursor: settlingMore ? effects?.cursor : null,
      ...(settlingMore ? { action: "Applying field answer effects" } : {}),
      done: !settlingMore,
    };
  },
};

const reconcileRecords: StepDriversFor<"sweep">["reconcile_records"] = {
  count: async ({ db, run }) => ({
    total: await familyInputCount.reconciliation(
      db,
      scopeOf(run, "reconciliation"),
    ),
    boundary: null,
  }),
  page: async ({ db, run, step, attempt }) => {
    const execution = currentRunExecution();
    if (
      (!(isMemberStartedRun(run) && run.trigger === "manual") &&
        !(run.parentRunId && run.trigger === "scheduled")) ||
      execution?.runId !== run.id ||
      execution.generation !== attempt ||
      step.key !== "reconcile_records" ||
      step.state !== "running"
    )
      throw new Error("Reconciliation requires a live member Sweep step");
    const items = reconciliationSelection(scopeOf(run, "reconciliation"));
    const checkpoint = z
      .union([
        z
          .number()
          .int()
          .nonnegative()
          .transform((index) => ({ index, seen: Array<string>() })),
        z.object({
          index: z.number().int().nonnegative(),
          seen: z.array(z.string()),
        }),
      ])
      .parse(step.cursor ?? 0);
    const deadline = performance.now() + 10_000;
    const limit = Math.min(checkpoint.index + 8, items.length);
    const seen = new Set(checkpoint.seen);
    const errors: RunStepError[] = [];
    let index = checkpoint.index;
    let skipped = 0;
    // Domain writes reconcile in their own transaction (ADR 0036), so a
    // record's remaining reconciliation is its `fields` job: queue it once
    // per record, checkpointing records already queued.
    page: for (; index < limit; index++) {
      const item = items[index]!;
      try {
        const target = await (async () => {
          if ("kind" in item) {
            const [entity = "", id = ""] = item.key.split(":");
            return { entity, id };
          }
          const record = UUID.test(item.id)
            ? await resolveEntityIdentityById(db, item.id)
            : await resolveEntityIdentity(db, item.id);
          return record.state === "live" && record.kind === item.entity
            ? { entity: record.kind, id: record.id }
            : null;
        })();
        if (!target) {
          errors.push({
            at: new Date().toISOString(),
            ref: "id" in item ? item.id : `${item.kind}:${item.key}`,
            message: `No live record is available for ${"id" in item ? item.id : item.key}`,
          });
          continue;
        }
        if (
          ("kind" in item && item.kind !== "fields") ||
          !fieldsPlanOf(target.entity)
        ) {
          skipped++;
          continue;
        }
        const id = JSON.stringify(["fields", `${target.entity}:${target.id}`]);
        if (seen.has(id)) {
          skipped++;
          continue;
        }
        const applied = seen.size - checkpoint.seen.length;
        if (applied >= 8 || (applied > 0 && performance.now() >= deadline))
          break page;
        await enqueueBackgroundJob({
          version: BACKGROUND_JOB_MESSAGE_VERSION,
          kind: "field_fill",
          entity: target.entity,
          recordId: target.id,
          runId: run.id,
        });
        seen.add(id);
      } catch (error) {
        if (index === checkpoint.index && seen.size === checkpoint.seen.length)
          throw error;
        break;
      }
      if (performance.now() >= deadline) {
        index++;
        break;
      }
    }
    return {
      kind: "progress",
      cursor: { index, seen: [...seen] },
      delta: {
        done: seen.size - checkpoint.seen.length,
        skipped,
        failed: errors.length,
      },
      errors,
      done: index >= items.length,
    };
  },
};

export const sweepStepDrivers = {
  reconcile_records: reconcileRecords,
  field_roster: fieldRoster,
  field_evaluate: fieldEvaluate,
} satisfies StepDriversFor<"sweep">;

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

import type { Database } from "~/server/db";
import { RUN_EXECUTE_PASS } from "~/server/domains/run/repo/run-execution";
import { buildCrudServices } from "~/server/http/request-context";
import { PASS_ANSWER_WAKE_FLOOR_MS } from "~/server/kernel/pass-timing";
import {
  currentRunExecution,
  assertWorkflowEffect,
} from "~/server/workflows/runs/execution";
import { launchWorkflowRun } from "~/server/workflows/runs/lifecycle";

import { ensureRun } from "../repo/ensure-run";
import { assertPiRecordLeases } from "../repo/member-session";
import type { StepRunOwner } from "../repo/run-step";
import type { StepDriversFor } from "./run-step-registry";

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
  if (actor.runId) {
    const [family] = input.families;
    if (
      !actor.agentId?.startsWith("pi:") ||
      input.parentRunId !== actor.runId ||
      input.trigger !== "scheduled" ||
      input.families.length !== 1 ||
      family?.family !== "reconciliation" ||
      !("records" in family.scope)
    )
      throw new Error(
        "Delegated Sweeps require a leased reconciliation cohort",
      );
    await assertPiRecordLeases(
      db,
      actor.runId,
      actor.userId,
      family.scope.records,
    );
  } else if (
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

const fieldRoster: StepDriversFor<"sweep">["field_roster"] = {
  count: async ({ db, run }) => ({
    total: await familyInputCount.field(db, scopeOf(run, "field")),
    boundary: null,
  }),
  page: async ({ db, run, step }) => {
    const targets = fieldTargets(scopeOf(run, "field").targets);
    const index = z
      .number()
      .int()
      .nonnegative()
      .parse(step.cursor ?? 0);
    const target = targets[index];
    if (!target) return { kind: "progress", done: true };
    const { rosterSuggestionTargets, suggestionSweepInput } =
      await import("./suggestion-sweep");
    const context = {
      ...buildCrudServices(db),
      actorContext: buildActorContext(run.actorUserId, run.channel, {
        oauthClientId: run.oauthClientId,
        deviceId: run.deviceId,
        runId: run.id,
      }),
    };
    const input = await suggestionSweepInput(db, {
      entity: z.enum(shortcodeEntities).parse(target.entity),
      fields: target.fields,
      filters: z.record(z.string(), z.json()).parse(target.filters),
    });
    const queued = await rosterSuggestionTargets(db, run.id, input, {
      context,
    });
    return {
      kind: "progress",
      delta: { done: 1 },
      tallies: { asks: queued },
      cursor: index + 1,
      done: index + 1 >= targets.length,
    };
  },
};

const fieldEvaluate: StepDriversFor<"sweep">["field_evaluate"] = {
  awaitsAnswers: true,
  count: async ({ db, run }) => ({
    total: (await (await import("~/server/kernel/api")).runWork(db, run.id))
      .asks.length,
    boundary: null,
  }),
  page: async ({ db, run, step }) => {
    const kernel = await import("~/server/kernel/api");
    // Linked before the read: an Ask that settles after it wakes this Pass.
    await kernel.awaitRunAsks(db, run.id, {
      name: RUN_EXECUTE_PASS,
      key: run.id,
    });
    const { asks } = await kernel.runWork(db, run.id);
    const completed = asks.filter((ask) => ask.state === "answered").length;
    // An ended Ask that was not given up was rejected for its content.
    const failed = asks.filter(
      (ask) =>
        ask.stage === "stuck" ||
        (ask.stage === "ended" && ask.state !== "abandoned"),
    ).length;
    const skipped = asks.filter((ask) => ask.state === "abandoned").length;
    const pending = asks.length - completed - failed - skipped;
    if (pending === 0)
      await (
        await import("~/server/ai/fields/repo/answer-effects")
      ).settleFieldAnswerEffects(
        db,
        run.id,
        buildActorContext(run.actorUserId, run.channel, { runId: run.id }),
      );
    return {
      kind: "progress",
      absolute: true,
      delta: {
        done: completed - step.done,
        failed: failed - step.failed,
        skipped: skipped - step.skipped,
      },
      tallies: { answers: completed, pending },
      ...(pending
        ? {
            action: `Waiting for ${pending} answers`,
            waitSeconds: PASS_ANSWER_WAKE_FLOOR_MS / 1000,
          }
        : {}),
      done: pending === 0,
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
    const kernel = await import("~/server/kernel/api");
    const viewer = buildActorContext(run.actorUserId, run.channel);
    const memberSweep = isMemberStartedRun(run) && run.trigger === "manual";
    const busy = new Error("The selected scope is already claimed");
    const deadline = performance.now() + 10_000;
    const limit = Math.min(checkpoint.index + 8, items.length);
    const seen = new Set(checkpoint.seen);
    const errors: RunStepError[] = [];
    let index = checkpoint.index;
    let waitSeconds: number | undefined;
    // Resolve and apply inside the step, with a separate gate for each scope.
    // Checkpoint partial records and shared scopes without applying a scope twice.
    page: for (; index < limit; index++) {
      const item = items[index]!;
      try {
        const scopes = await (async () => {
          if ("kind" in item) return [item];
          const record = await kernel.resolveForRead(db, item.id);
          if (record?.entity !== item.entity) return [];
          const read = await kernel.machinery(db, viewer, {
            entity: item.entity,
            id: record.id,
          });
          return read.scopes.filter((scope) => scope.canSweep);
        })();
        if (!scopes.length && "id" in item)
          errors.push({
            at: new Date().toISOString(),
            ref: item.id,
            message: `No reconciliation scope is available for ${item.id}`,
          });
        for (const { kind, key } of scopes) {
          const id = JSON.stringify([kind, key]);
          if (seen.has(id)) continue;
          const applied = seen.size - checkpoint.seen.length;
          if (applied >= 8 || (applied > 0 && performance.now() >= deadline))
            break page;
          await kernel.householdWrite(db, async (tx) => {
            if (run.trigger === "scheduled" && run.parentRunId) {
              if (!("id" in item))
                throw new Error("A delegated Sweep requires a selected record");
              await assertPiRecordLeases(tx, run.parentRunId, run.actorUserId, [
                item,
              ]);
            }
            const [result] = await kernel.reconcileNow(tx, [{ kind, key }], {
              sweep: memberSweep,
              revive: memberSweep ? viewer : undefined,
              runId: run.id,
            });
            if (
              !result ||
              result.status === "conflict" ||
              (result.status === "waiting" && !result.gaps.length)
            ) {
              if (await kernel.scopeCoolingDown(tx, { kind, key })) return;
              throw busy;
            }
            if (result.status === "failed") throw result.cause;
            await assertWorkflowEffect(tx);
          });
          seen.add(id);
        }
      } catch (error) {
        if (error === busy) waitSeconds = 2;
        else if (
          index === checkpoint.index &&
          seen.size === checkpoint.seen.length
        )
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
        done: index - checkpoint.index - errors.length,
        failed: errors.length,
      },
      errors,
      done: index >= items.length,
      ...(waitSeconds && { waitSeconds }),
    };
  },
};

export const sweepStepDrivers = {
  reconcile_records: reconcileRecords,
  field_roster: fieldRoster,
  field_evaluate: fieldEvaluate,
} satisfies StepDriversFor<"sweep">;

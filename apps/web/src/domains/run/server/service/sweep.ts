import { buildActorContext } from "@cubby/schemas/context";
import { suggestFieldKeys } from "@cubby/schemas/entity-fields";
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
import { predictionCatalog } from "~/server/ai/fields/repo/field-answer";
import {
  fieldPlan,
  canFillInBackground,
  fieldsPlanOf,
} from "~/server/ai/fields/repo/plan";
import { previousCategoryAnswers } from "~/server/ai/fields/repo/prediction-refresh";
import type { Database } from "~/server/db";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import {
  resolveEntityIdentity,
  resolveEntityIdentityById,
} from "~/server/entity-kernel/repo/entity-identity";
import { buildCrudServices } from "~/server/http/request-context";
import type { BackgroundJobMessage } from "~/server/worker/background-jobs";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";
import { currentRunExecution } from "~/server/workflows/runs/execution";

import { ensureRun } from "../repo/ensure-run";
import { runFieldAnswerCount } from "../repo/run-field-answers";
import {
  type StepRunOwner,
  widenQueuedScheduledSweep,
  withRefreshTurn,
} from "../repo/run-step";
import type { StepDriversFor } from "./run-step-registry";
import {
  estimateFieldRecords,
  rosterSuggestionTargetsPage,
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
  // ensureRun schedules the first page after commit.
  return ensureRun(db, actor, {
    purpose: "sweep",
    trigger: input.trigger,
    status: "running",
    parentRunId: input.parentRunId,
    cause: input.cause,
    input: sweepRunInput.parse({ kind: "sweep", families: input.families }),
  });
}

/** Count matching records before answer reuse, without starting a run. */
export async function estimateSweep(
  context: EntityKernelContext,
  families: readonly SweepFamilyScope[],
) {
  return Promise.all(
    families.map(async (entry) => ({
      family: entry.family,
      records:
        entry.family === "field"
          ? await estimateFieldRecords(
              context,
              fieldTargets(entry.scope.targets),
            )
          : reconciliationSelection(entry.scope).length,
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

type FieldTarget = NonNullable<FamilyScope<"field">["targets"]>[number];

/** One form per scope, so the same request is recognised in any order. */
export const normalizeFieldTargets = (
  targets: readonly FieldTarget[],
): FieldTarget[] =>
  targets
    .map((target) => {
      const ids = z.array(z.string()).safeParse(target.filters.ids).data;
      return {
        ...target,
        fields: [...new Set(target.fields)].sort(),
        filters: ids
          ? { ...target.filters, ids: [...new Set(ids)].sort() }
          : target.filters,
      };
    })
    .toSorted((a, b) => {
      const [left, right] = [JSON.stringify(a), JSON.stringify(b)];
      return left < right ? -1 : left > right ? 1 : 0;
    });

/** The entity × decision-field targets a field Sweep covers. */
function fieldTargets(
  targets?: Extract<SweepFamilyScope, { family: "field" }>["scope"]["targets"],
) {
  if (targets?.length) return targets;
  const byEntity = new Map<string, string[]>();
  for (const key of suggestFieldKeys) {
    const [entity = "", field = ""] = key.split(".");
    // A broad sweep must not opt in fields that require an explicit target.
    if (fieldPlan(entity, field)?.field.scoped) continue;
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

const fieldRoster: StepDriversFor<"sweep">["field_roster"] = {
  count: async ({ run }) => ({
    total: fieldTargets(scopeOf(run, "field").targets).length,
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
    const page = await rosterSuggestionTargetsPage(
      db,
      run.id,
      target,
      context,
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
    // Queue delivery is asynchronous. Cached answers and funding delays
    // make the difference between dispatches and inserts an invalid backlog.
    const completed = await runFieldAnswerCount(db, run.id);
    return {
      kind: "progress",
      absolute: true,
      delta: { done: completed - step.done },
      tallies: { answers: completed },
      done: true,
    };
  },
};

const reconcileRecords: StepDriversFor<"sweep">["reconcile_records"] = {
  count: async ({ run }) => ({
    total: reconciliationSelection(scopeOf(run, "reconciliation")).length,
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
          !fieldsPlanOf(target.entity)?.fields.some(canFillInBackground)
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
        const queued = await enqueueBackgroundJob({
          version: BACKGROUND_JOB_MESSAGE_VERSION,
          kind: "field_fill",
          entity: target.entity,
          recordId: target.id,
          runId: run.id,
        });
        if (!queued) throw new Error("The field sweep queue is unavailable");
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

/** The list filter accepts 500 IDs and a Sweep accepts 50 targets. */
const REFRESH_TARGET_IDS = 500;
const REFRESH_SWEEP_TARGETS = 50;

type RefreshSlot = { entity: string; field: string; ids: readonly string[] };

const refreshTargets = (slots: readonly RefreshSlot[]): FieldTarget[] =>
  slots.flatMap(({ entity, field, ids }) =>
    Array.from(
      { length: Math.ceil(ids.length / REFRESH_TARGET_IDS) },
      (_, page) => ({
        entity,
        fields: [field],
        filters: {
          ids: ids.slice(
            page * REFRESH_TARGET_IDS,
            (page + 1) * REFRESH_TARGET_IDS,
          ),
        },
      }),
    ),
  );

/** A waiting refresh's input with these records added, or null when it is
 * another Sweep or full. */
function withRefreshSlots(
  input: z.infer<typeof sweepRunInput>,
  added: readonly RefreshSlot[],
) {
  const [entry] = input.families;
  if (input.families.length !== 1 || entry?.family !== "field") return null;
  const bySlot = new Map<
    string,
    { entity: string; field: string; ids: Set<string> }
  >();
  const add = ({ entity, field, ids }: RefreshSlot) => {
    const key = `${entity}.${field}`;
    const slot = bySlot.get(key) ?? { entity, field, ids: new Set<string>() };
    for (const id of ids) slot.ids.add(id);
    bySlot.set(key, slot);
  };
  for (const { entity, fields, filters } of entry.scope.targets ?? []) {
    const ids = z.strictObject({ ids: z.array(z.string()) }).safeParse(filters)
      .data?.ids;
    const [field] = fields;
    if (!ids || !field || fields.length !== 1) return null;
    add({ entity, field, ids });
  }
  if (!bySlot.size) return null;
  for (const slot of added) add(slot);
  const targets = refreshTargets(
    [...bySlot.values()].map((slot) => ({
      ...slot,
      ids: [...slot.ids].sort(),
    })),
  );
  return targets.length > REFRESH_SWEEP_TARGETS
    ? null
    : {
        ...input,
        families: [{ family: "field" as const, scope: { targets } }],
      };
}

/** Revisit only previously predicted fields. The ordinary worker checks the
 * current fingerprint, preserves direct assignments and enforces funding.
 * Every edit in a burst asks for nearly the same records, so they join the
 * refresh still waiting its turn. One that has started may be past a record
 * this edit changed, so it is never joined. */
export async function refreshTaxonomyPredictions(
  db: Database,
  job: Extract<BackgroundJobMessage, { kind: "taxonomy_refresh" }>,
) {
  const linkedProducts = job.catalogs.includes("linkedSpending");
  const vendorIds = job.vendorIds ?? [];
  const slots = fieldTargets().flatMap(({ entity, fields }) =>
    fields.flatMap((field) => {
      const catalog = predictionCatalog(entity, field);
      if (!catalog || fieldPlan(entity, field)?.field.apply !== "review")
        return [];
      if (job.catalogs.includes(catalog))
        return [{ entity, field, linkedOnly: false }];
      // Product mappings and vendor defaults change evidence without changing the choices.
      return catalog === "spendingCategory" &&
        (linkedProducts || vendorIds.length > 0)
        ? [{ entity, field, linkedOnly: true }]
        : [];
    }),
  );
  const rows = await previousCategoryAnswers(
    db,
    slots,
    linkedProducts,
    vendorIds,
  );
  const targets = refreshTargets(rows);
  if (!targets.length) return;
  const cause = "evidence_changed";
  const parentRunId = job.parentRunId ?? null;
  await withRefreshTurn(db, job.userId, parentRunId, async (tx) => {
    if (
      await widenQueuedScheduledSweep(
        tx,
        parentRunId,
        (input) => withRefreshSlots(input, rows),
        { actorUserId: job.userId, channel: job.channel, cause },
      )
    )
      return;
    for (let i = 0; i < targets.length; i += REFRESH_SWEEP_TARGETS)
      await startSweep(tx, buildActorContext(job.userId, job.channel), {
        trigger: "scheduled",
        cause,
        parentRunId: parentRunId ?? undefined,
        families: [
          {
            family: "field",
            scope: { targets: targets.slice(i, i + REFRESH_SWEEP_TARGETS) },
          },
        ],
      });
  });
}

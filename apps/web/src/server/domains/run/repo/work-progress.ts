import { aiUsageStatus } from "@cubby/schemas/ai";
import { mailReclassificationCheckpoint } from "@cubby/schemas/email-actions";
import { runShortcode } from "@cubby/schemas/identifiers";
import { runTargetDeviceWorkState } from "@cubby/schemas/photo-import-run";
import {
  runTargetState,
  RUN_TARGET_BUCKET,
  importOperationStatusOut,
} from "@cubby/schemas/purchase-import";
import {
  runPurpose,
  RUN_KINDS,
  RUN_PURPOSE_LABEL,
  type RunPurpose,
} from "@cubby/schemas/run-fields";
import {
  mailDiscoveryRunProgress,
  runStatus,
  mailReclassifyRunInput,
} from "@cubby/schemas/run-fields";
import {
  runWorkSamples,
  readRunWorkPhase,
  runStatusEnded,
  type RunWorkItems,
  type RunWorkSample,
  type RunWorkSamples,
  type RunWorkProgress,
} from "@cubby/schemas/run-work-progress";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { run } from "~/server/db/schema";
import { mailTargetFacts } from "~/server/domains/purchase-import/repo/mail-run-membership";

import { listProgressSteps, isTerminalStep } from "./run-step";

/** First-phase samples can start after a deployment; the older ledger remains authoritative. */
export function stepWorkSamples(
  step: Awaited<ReturnType<typeof listProgressSteps>>[number],
) {
  const work = step.meta?.work;
  // A declared step's samples already carry its frozen count, or none.
  if (step.meta?.input) return work;
  if (
    !work ||
    work.completed.length ||
    work.current.total !== null ||
    step.found <= 0
  )
    return work;
  // A later phase may legitimately have no total; never borrow the mixed
  // generation-plus-label ledger denominator for an in-flight label phase.
  if (
    work.current.phase !== step.key &&
    !(
      step.key === "statement_transaction" &&
      work.current.phase === "statement_generate"
    )
  )
    return work;
  return {
    ...work,
    current: {
      ...work.current,
      processed: Math.max(
        work.current.processed,
        step.done + step.skipped + step.failed,
      ),
      total: step.found,
    },
  };
}

/** Samples are absolute, so child re-reads and Workflow handoffs never add counts twice. */
export function sampleRunWork(
  previous: RunWorkSamples | undefined,
  items: RunWorkItems,
  input: {
    startedAt: Date;
    sampledAt: Date;
    finished: boolean;
    reset?: boolean;
    baselineProcessed?: number;
  },
): RunWorkSamples {
  const compatible = (sample: RunWorkSample) =>
    sample.phase === items.phase && sample.unit === items.unit;
  const same = previous && compatible(previous.current);
  const baseline =
    same && !input.reset && items.processed >= previous.current.processed
      ? previous.current
      : null;
  const elapsed =
    input.sampledAt.getTime() -
    (baseline ? Date.parse(baseline.sampledAt) : input.startedAt.getTime());
  const processed =
    items.processed - (baseline?.processed ?? input.baselineProcessed ?? 0);
  const intervals = [
    ...(!input.reset && baseline ? (baseline.intervals ?? []) : []),
    ...(processed > 0 && elapsed > 0
      ? [{ processed, elapsedMs: elapsed }]
      : []),
  ].slice(-12);
  // Throughput is an observation, not an ETA. The estimate separately requires
  // three intervals before extrapolating remaining work.
  const ratePerSecond =
    intervals.length > 0
      ? (intervals.reduce((sum, interval) => sum + interval.processed, 0) *
          1000) /
        intervals.reduce((sum, interval) => sum + interval.elapsedMs, 0)
      : null;
  const sampledAt =
    same && processed === 0 && !input.reset
      ? previous.current.sampledAt
      : (items.processed === 0
          ? input.startedAt
          : input.sampledAt
        ).toISOString();
  return {
    current: {
      ...items,
      ratePerSecond,
      sampledAt,
      finished: input.finished,
      intervals,
    },
    completed: previous
      ? same
        ? previous.completed
        : [
            ...previous.completed.filter(
              (sample) =>
                sample.phase !== previous.current.phase ||
                sample.unit !== previous.current.unit,
            ),
            { ...previous.current, finished: true },
          ]
      : [],
  };
}

const outcomeCounts = z.object({
  total: z.number().int(),
  processed: z.number().int(),
  failures: z.number().int(),
  at: z.string().nullable(),
});
const photoCounts = outcomeCounts.extend({
  preparing: z.boolean(),
  settled: z.number().int(),
});
const photoCountKey = photoCounts.keyof().enum;
const deviceState = runTargetDeviceWorkState.enum;
const runOwnerId = sql`${sql.identifier("Run")}.${sql.identifier("id")}`;
const operationState = importOperationStatusOut.shape.state.enum;
const processedTargetStates = Object.entries(RUN_TARGET_BUCKET).flatMap(
  ([state, bucket]) =>
    bucket === "completed" || bucket === "skipped"
      ? [runTargetState.parse(state)]
      : [],
);

/** Every purpose declares a useful fallback count source (`RUN_KINDS[*].progress`); unknown populations stay unknown. */
const countSourceOf = (purpose: RunPurpose) => RUN_KINDS[purpose].progress;

/** Counts use the same frozen Mail roster or latest target receipt as the detail section. */
function targetOutcomeCountsSql(id: SQL, purpose: SQL) {
  const counts = (
    relation: SQL,
  ) => sql`(SELECT jsonb_build_object('total',count(*),
    'processed',count(*) FILTER (WHERE "completedAt" IS NOT NULL OR state=ANY(${textArrayParam(processedTargetStates)})),
    'settled',count(*) FILTER (WHERE state IN (${runTargetState.enum.completed}::text,${runTargetState.enum.skipped}::text)), 'failures',0,'at',max("completedAt")) FROM (${relation}) t)`;
  return sql<unknown>`CASE WHEN ${purpose}='mail_import' THEN ${counts(mailTargetFacts(id))}
    ELSE ${counts(sql`SELECT DISTINCT ON (target->>'entityKind',target->>'entityId',target->>'workKey')
      target->>'state' AS state, target->>'completedAt' AS "completedAt" FROM "RunOperation"
      CROSS JOIN LATERAL (SELECT result->'target' AS target) detail WHERE "runId"=${id} AND kind='target_outcome' AND state=${runTargetState.enum.completed}::text
      ORDER BY target->>'entityKind',target->>'entityId',target->>'workKey',target->>'completedAt' DESC NULLS LAST,id DESC`)} END`;
}

function checkpointWorkItems(
  owner: Pick<
    NonNullable<Awaited<ReturnType<typeof readProgressOwner>>>,
    "progress" | "reclassification"
  >,
  purpose: RunPurpose,
  items: RunWorkItems,
  previous: RunWorkSamples | undefined,
): RunWorkItems {
  const mail =
    purpose === "mail_discovery"
      ? mailDiscoveryRunProgress.safeParse(owner.progress).data
      : undefined;
  const { reclassification } = owner;
  if (mail) {
    const phase =
      mail.phase === "listing" || mail.phase === "fetching"
        ? mail.phase
        : (previous?.current.phase ?? "listing");
    items = {
      ...items,
      phase,
      label: phase === "listing" ? "Discovering mail" : "Reading mail",
      unit: phase === "listing" ? "pages" : "emails",
      processed:
        phase === "listing"
          ? mail.pagesDone
          : mail.saved + mail.deleted + mail.excluded + mail.unrelated,
      total: null,
      failures: items.failures,
    };
  }
  if (reclassification)
    items = {
      ...items,
      phase: "reclassify",
      label: "Reclassifying",
      unit: "emails",
      processed: reclassification.processed,
      total: reclassification.total,
      failures: reclassification.failures,
    };
  return items;
}

/** Step receipts use one calculation in detail snapshots and batched list reads. */
export function readRunStepWorkProgress(
  steps: Awaited<ReturnType<typeof listProgressSteps>>,
  status: string,
  startedAt: Date,
  now = new Date(),
): RunWorkProgress | null {
  const currentStep =
    steps.find((step) => !isTerminalStep(step.state)) ?? steps.at(-1);
  if (currentStep) {
    const samples =
      stepWorkSamples(currentStep) ??
      sampleRunWork(
        undefined,
        {
          phase: currentStep.key,
          label: currentStep.label,
          unit: "items",
          processed:
            currentStep.done + currentStep.skipped + currentStep.failed,
          // Only a frozen count is a denominator; a tally or estimate has no %/ETA.
          total: currentStep.meta?.input
            ? currentStep.meta.input.mode === "count"
              ? currentStep.found
              : null
            : currentStep.found > 0 || isTerminalStep(currentStep.state)
              ? currentStep.found
              : null,
          failures: currentStep.failed,
        },
        {
          startedAt: currentStep.startedAt ?? startedAt,
          sampledAt: currentStep.updatedAt,
          finished: isTerminalStep(currentStep.state),
        },
      );
    const completed = steps
      .filter((step) => step.position < currentStep.position)
      .flatMap((step) =>
        step.meta?.work
          ? [...step.meta.work.completed, step.meta.work.current]
          : [],
      );
    return {
      current: readRunWorkPhase(
        {
          ...samples.current,
          finished:
            samples.current.finished || isTerminalStep(currentStep.state),
        },
        currentStep.state === "failed" ? "failed" : status,
        now,
        currentStep.state === "waiting",
      ),
      completed: [...completed, ...samples.completed].map((sample) =>
        readRunWorkPhase({ ...sample, finished: true }, "completed", now),
      ),
    };
  }
  return null;
}

export const usesStepWorkProgress = (purpose: RunPurpose) =>
  countSourceOf(purpose) === "steps";

export function workProgressColumns() {
  return {
    id: run.id,
    purpose: run.purpose,
    status: run.status,
    reclassification: sql<{
      total: number | null;
      processed: number;
      failures: number;
    } | null>`CASE WHEN ${run.purpose}=${runPurpose.enum.mail_reclassify}
      AND ${run.progress}->>'kind'=${mailReclassificationCheckpoint.shape.kind.value} AND ${run.progress}->>'version'='1'
      AND jsonb_typeof(${run.progress}->'results')='array' THEN jsonb_build_object(
        'total', CASE WHEN ${run.input}->>'kind'=${mailReclassifyRunInput.shape.kind.value} AND jsonb_typeof(${run.input}->'emails')='array' THEN jsonb_array_length(${run.input}->'emails') END,
        'processed', jsonb_array_length(${run.progress}->'results'),
        'failures', (SELECT count(*) FROM jsonb_array_elements(${run.progress}->'results') result WHERE result->>'error' IS NOT NULL)) END`,
    hasInput: sql<boolean>`${run.input} IS NOT NULL`,
    frozenTotal: sql<
      number | null
    >`CASE ${run.purpose} WHEN 'product_enrichment' THEN jsonb_array_length(${run.input}->'products')
        WHEN 'purchase_validation' THEN jsonb_array_length(${run.input}->'purchases') END`,
    targets: targetOutcomeCountsSql(runOwnerId, sql`${run.purpose}`),
    progress: sql<
      typeof run.$inferSelect.progress
    >`CASE WHEN ${run.purpose} = ${runPurpose.enum.mail_discovery} THEN ${run.progress} - ${mailDiscoveryRunProgress.keyof().enum.page}::text END`,
    work: sql<unknown>`${run.liveProgress}->'work'`,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    updatedAt: run.updatedAt,
    heartbeatAt: run.heartbeatAt,
    ordersSeen: run.ordersSeen,
    imported: run.imported,
    updated: run.updated,
    skipped: run.skipped,
    phase: sql<string | null>`${run.liveProgress}->>'phase'`,
    photos: sql<unknown>`(SELECT jsonb_build_object('total', count(*), 'processed', count(*) FILTER (WHERE p.state = ANY(${textArrayParam(processedTargetStates)}) OR p."deviceWorkState" IN (${deviceState.completed}, ${deviceState.failed})), ${photoCountKey.settled}::text, count(*) FILTER (WHERE p.state = ANY(${textArrayParam(processedTargetStates)})), ${photoCountKey.preparing}::text, count(*) FILTER (WHERE p."deviceWorkState" IN (${deviceState.queued}, ${deviceState.running}, ${deviceState.paused}, ${deviceState.failed})) > 0, 'failures', count(*) FILTER (WHERE p."deviceWorkState" = ${deviceState.failed}), 'at', greatest(max(p."completedAt"), max(p."deviceWorkUpdatedAt"))) FROM "PhotoRunImage" p WHERE p."runId" = ${runOwnerId})`,
    operations: sql<unknown>`(SELECT jsonb_build_object('total', count(*), 'processed', count(*) FILTER (WHERE o.state IN (${operationState.completed}, ${operationState.failed})), 'failures', count(*) FILTER (WHERE o.state = ${operationState.failed}), 'at', max(o."completedAt")) FROM "RunOperation" o WHERE o."runId" = ${runOwnerId})`,
    calls: sql<unknown>`(SELECT jsonb_build_object('total', count(*), 'processed', count(*), 'failures', count(*) FILTER (WHERE u.status = ${aiUsageStatus.enum.failed}), 'at', max(u."createdAt")) FROM "AiUsage" u WHERE u."runId" = ${runOwnerId})`,
  };
}

async function readProgressOwner(db: Database, shortcode: string) {
  const [owner] = await getDb(db)
    .select(workProgressColumns())
    .from(run)
    .where(
      and(eq(run.shortcode, runShortcode.parse(shortcode)), notDeleted(run)),
    )
    .limit(1);
  return owner;
}

/** The same storage-only projection feeds reports and MCP work snapshots. */
export async function getRunWorkProgress(
  db: Database,
  shortcode: string,
  now = new Date(),
): Promise<RunWorkProgress | null> {
  const owner = await readProgressOwner(db, shortcode);
  return owner ? progressFromOwner(db, owner, now) : null;
}

export async function progressFromOwner(
  db: Database,
  owner: NonNullable<Awaited<ReturnType<typeof readProgressOwner>>>,
  now = new Date(),
): Promise<RunWorkProgress> {
  const status = runStatus.parse(owner.status);
  const purpose = runPurpose.parse(owner.purpose);
  const previous = runWorkSamples.safeParse(owner.work).data;
  const steps =
    countSourceOf(purpose) === "steps"
      ? await listProgressSteps(db, [owner.id])
      : [];
  const stepProgress = readRunStepWorkProgress(
    steps,
    status,
    owner.startedAt,
    now,
  );
  if (stepProgress) return stepProgress;
  const photos = photoCounts.parse(owner.photos);
  const source = countSourceOf(purpose);
  const missingMailRoster = purpose === "mail_import" && !owner.hasInput;
  const targets =
    purpose === "photo_inventory" ? photos : outcomeCounts.parse(owner.targets);
  const operations = outcomeCounts.parse(owner.operations);
  const calls = outcomeCounts.parse(owner.calls);
  const useCalls =
    source === "calls" || (purpose === "background" && !operations.total);
  const counts = source === "targets" ? targets : useCalls ? calls : operations;
  const targetTotal =
    purpose === "mail_import" ? targets.total : owner.frozenTotal;
  let items: RunWorkItems = {
    phase: owner.phase ?? purpose,
    label: RUN_PURPOSE_LABEL[purpose],
    unit:
      purpose === "photo_inventory"
        ? "images"
        : source === "targets"
          ? "targets"
          : useCalls
            ? "model calls"
            : "operations",
    processed: counts.processed,
    failures: counts.failures,
    total: missingMailRoster
      ? null
      : (targetTotal ?? (runStatusEnded(status) ? counts.total : null)),
  };
  if (purpose === "photo_inventory")
    items = {
      ...items,
      phase: photos.preparing ? "prepare_images" : "review_images",
      label: photos.preparing ? "Preparing images" : "Reviewing images",
      total: photos.total,
      processed: photos.preparing ? photos.processed : photos.settled,
    };
  if (source === "records")
    items = {
      ...items,
      phase: "import",
      label: "Importing",
      unit: "records",
      processed: owner.imported + owner.updated + owner.skipped,
      total:
        owner.ordersSeen > 0
          ? owner.ordersSeen
          : runStatusEnded(status)
            ? owner.imported + owner.updated + owner.skipped
            : null,
    };
  items = checkpointWorkItems(owner, purpose, items, previous);
  const sampledAt =
    source !== "checkpoint" && source !== "records" && counts.at
      ? new Date(
          `${counts.at.endsWith("Z") || /[+-]\d\d:\d\d$/u.test(counts.at) ? counts.at : `${counts.at}Z`}`,
        )
      : (owner.endedAt ?? owner.updatedAt);
  const samples = sampleRunWork(previous, items, {
    startedAt:
      (previous &&
        (previous.current.phase !== items.phase ||
          previous.current.unit !== items.unit)) ||
      (!previous && source === "checkpoint")
        ? sampledAt
        : owner.startedAt,
    sampledAt,
    finished: runStatusEnded(status),
  });
  return {
    current: readRunWorkPhase(samples.current, status, now),
    completed: samples.completed.map((sample) =>
      readRunWorkPhase(sample, "completed", now),
    ),
  };
}

/** Call beside a checkpoint write; read-only status calls never mutate samples. */
export async function checkpointRunWorkProgress(
  db: Database,
  shortcode: string,
  now = new Date(),
) {
  const progress = await getRunWorkProgress(db, shortcode, now);
  if (!progress) return;
  await getDb(db)
    .update(run)
    .set({
      liveProgress: sql`jsonb_set(${run.liveProgress}, '{work}', ${JSON.stringify(runWorkSamples.parse(progress))}::jsonb)`,
    })
    .where(
      and(
        eq(run.shortcode, runShortcode.parse(shortcode)),
        sql`${run.liveProgress} IS NOT NULL`,
        notDeleted(run),
      ),
    );
}

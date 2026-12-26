import { aiUsageStatus } from "@cubby/schemas/ai";
import { mailReclassificationCheckpoint } from "@cubby/schemas/email-actions";
import { runShortcode, type RunId } from "@cubby/schemas/identifiers";
import {
  imageProcessingJobKind,
  imageProcessingJobState,
} from "@cubby/schemas/image-processing";
import {
  runTargetDeviceWorkState,
  storedPhotoRunInput,
} from "@cubby/schemas/photo-import-run";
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
  productResearchRunInput,
  purchaseValidationResearchRunInput,
  mailReclassifyRunInput,
} from "@cubby/schemas/run-fields";
import type { RunWaitingOn } from "@cubby/schemas/run-health";
import {
  runWorkSamples,
  activeWorkIntervals,
  readRunWorkPhase,
  runStatusEnded,
  type RunWorkItems,
  type RunWorkSample,
  type RunWorkSamples,
  type RunWorkProgress,
} from "@cubby/schemas/run-work-progress";
import { and, eq, inArray, isNull, max, sql } from "drizzle-orm";
import { z } from "zod";

import { readPhotoRunProgress } from "~/domains/photo-import/server/repo/run/photo-run-progress";
import { runPauseHold, runWaitSql } from "~/domains/run/server/repo/run-health";
import { runPageStartedAt } from "~/domains/run/server/repo/run-page";
import { readRunProgressTargets } from "~/domains/run/server/repo/run-targets";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import {
  image,
  imageProcessingJob,
  photoRunImage,
  run,
} from "~/server/db/schema";

import { readRunSteps, isTerminalStep, type RunStepRow } from "./run-step";

/** First-phase samples can start after a deployment; the older ledger remains authoritative. */
export function stepWorkSamples(step: RunStepRow) {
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
    activeMs?: number;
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
      ? [
          {
            processed,
            elapsedMs: elapsed,
            ...(input.activeMs !== undefined
              ? { holdMs: Math.max(0, elapsed - input.activeMs) }
              : {}),
          },
        ]
      : []),
  ].slice(-12);
  // Throughput is an observation, not an ETA. The estimate separately requires
  // three intervals before extrapolating remaining work.
  const active = activeWorkIntervals({ intervals });
  const ratePerSecond =
    active.length > 0
      ? (active.reduce((sum, interval) => sum + interval.processed, 0) * 1000) /
        active.reduce((sum, interval) => sum + interval.elapsedMs, 0)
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

function targetWorkCounts(
  rows: Awaited<ReturnType<typeof readRunProgressTargets>>,
) {
  const latest = [
    ...new Map(
      [...rows]
        .sort(
          (left, right) =>
            (left.completedAt?.getTime() ?? 0) -
            (right.completedAt?.getTime() ?? 0),
        )
        .map((target) => [
          `${target.entityKind}:${target.entityId}:${target.workKey}`,
          target,
        ]),
    ).values(),
  ];
  return {
    total: latest.length,
    processed: latest.filter(
      (target) =>
        target.completedAt !== null ||
        processedTargetStates.includes(runTargetState.parse(target.state)),
    ).length,
    failures: 0,
    at: latest.at(-1)?.completedAt?.toISOString() ?? null,
  };
}

function frozenTargetTotal(
  purpose: RunPurpose,
  input: (typeof run.$inferSelect)["input"],
  observed: number,
) {
  switch (purpose) {
    case "mail_import":
      return observed;
    case "product_enrichment":
      return productResearchRunInput.safeParse(input).data?.products.length;
    case "purchase_validation":
      return purchaseValidationResearchRunInput.safeParse(input).data?.purchases
        .length;
    default:
      return undefined;
  }
}

function checkpointWorkItems(
  owner: Pick<typeof run.$inferSelect, "progress" | "input">,
  purpose: RunPurpose,
  items: RunWorkItems,
  previous: RunWorkSamples | undefined,
): RunWorkItems {
  const mail =
    purpose === "mail_discovery"
      ? mailDiscoveryRunProgress.safeParse(owner.progress).data
      : undefined;
  const reclassification =
    purpose === "mail_reclassify"
      ? mailReclassificationCheckpoint.safeParse(owner.progress).data
      : undefined;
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
      processed: reclassification.results.length,
      total:
        mailReclassifyRunInput.safeParse(owner.input).data?.emails.length ??
        null,
      failures: reclassification.results.filter(
        (result) => result.error !== null,
      ).length,
    };
  return items;
}

/**
 * Where a chosen-processor photo Run stands, in lifecycle order: upload,
 * descriptions, grouping coverage, then the member's review. Counts are of
 * roster photos, so a photo named by several proposals counts once.
 */
function photoStageItems({
  lifecycle,
  images,
  proposals,
}: Awaited<ReturnType<typeof readPhotoRunProgress>>) {
  const total = images.length;
  const pending = images.filter((entry) => entry.state === "pending").length;
  const failures = lifecycle.failedImageIds.length;
  if (lifecycle.openBatchCount > 0)
    return {
      phase: "upload_images",
      label: "Uploading photos",
      processed: total,
      total: Math.max(total, lifecycle.plannedImageCount ?? 0),
      failures: 0,
    };
  // A description that is ready, from this Run or an earlier one, or failed.
  if (
    lifecycle.phase === "describing" ||
    (lifecycle.phase === "needs_attention" && failures > 0)
  )
    return {
      phase: "describe_images",
      label:
        lifecycle.phase === "describing"
          ? "Describing photos"
          : "Photo descriptions need attention",
      processed: total - (pending - lifecycle.describedImageCount - failures),
      total,
      failures,
    };
  if (
    lifecycle.phase === "grouping" ||
    lifecycle.phase === "ready_for_handoff" ||
    (lifecycle.phase === "needs_attention" && pending > 0)
  ) {
    const proposed = new Set(
      proposals
        .filter((group) => group.state !== "discarded")
        .flatMap((group) =>
          [...group.images, ...group.skip].map((entry) => entry.imageId),
        ),
    );
    return {
      phase: "group_images",
      label: {
        grouping: "Grouping photos",
        ready_for_handoff: "Ready for handoff",
        needs_attention: "Grouping needs attention",
      }[lifecycle.phase],
      processed: images.filter(
        (entry) => entry.state !== "pending" || proposed.has(entry.imageId),
      ).length,
      total,
      failures: 0,
    };
  }
  return {
    phase: "review_images",
    label: "Reviewing images",
    processed: images.filter((entry) =>
      processedTargetStates.includes(entry.state),
    ).length,
    total,
    failures: 0,
  };
}

/**
 * When the roster's current descriptions last settled, and how many had
 * before the Run started: reused ones are progress but not this Run's pace.
 */
async function readDescriptionTiming(
  db: Database,
  runId: RunId,
  startedAt: Date,
) {
  const [timing] = await getDb(db)
    .select({
      at: max(imageProcessingJob.completedAt),
      reused: sql<number>`(count(DISTINCT ${photoRunImage.imageId}) FILTER (WHERE ${imageProcessingJob.completedAt} < ${startedAt.toISOString()}::timestamp))::int`,
    })
    .from(photoRunImage)
    .innerJoin(image, eq(image.id, photoRunImage.imageId))
    .innerJoin(
      imageProcessingJob,
      and(
        eq(imageProcessingJob.imageId, image.id),
        eq(imageProcessingJob.sourceContentHash, image.sha256),
      ),
    )
    .where(
      and(
        eq(photoRunImage.runId, runId),
        eq(imageProcessingJob.kind, imageProcessingJobKind.enum.describe_image),
        inArray(imageProcessingJob.state, [
          imageProcessingJobState.enum.ready,
          imageProcessingJobState.enum.failed,
          imageProcessingJobState.enum.skipped,
        ]),
        isNull(imageProcessingJob.supersededAt),
        notDeleted(imageProcessingJob),
      ),
    );
  return timing;
}

/**
 * A chosen-processor photo Run's current stage, and for descriptions the
 * sample inputs. Null for legacy Runs and device work, which keep row counts.
 */
async function readPhotoStage(
  db: Database,
  owner: Pick<typeof run.$inferSelect, "id" | "input" | "startedAt"> & {
    purpose: string;
  },
  shortcode: string,
  preparing: boolean,
) {
  if (
    owner.purpose !== runPurpose.enum.photo_inventory ||
    preparing ||
    !storedPhotoRunInput.safeParse(owner.input).data?.processor
  )
    return null;
  const items = photoStageItems(await readPhotoRunProgress(db, shortcode));
  if (items.phase !== "describe_images") return { items };
  const timing = await readDescriptionTiming(db, owner.id, owner.startedAt);
  return {
    items,
    sampledAt: new Date(
      Math.max(timing?.at?.getTime() ?? 0, owner.startedAt.getTime()),
    ),
    baselineProcessed: Math.min(timing?.reused ?? 0, items.processed),
  };
}

/** When the counted rows last changed; checkpoints and records use the Run's. */
function recordedSampleTime(
  source: ReturnType<typeof countSourceOf>,
  at: string | null,
  owner: Pick<typeof run.$inferSelect, "endedAt" | "updatedAt">,
) {
  if (source === "checkpoint" || source === "records" || !at)
    return owner.endedAt ?? owner.updatedAt;
  return new Date(
    at.endsWith("Z") || /[+-]\d\d:\d\d$/u.test(at) ? at : `${at}Z`,
  );
}

/** Step receipts use one calculation in detail snapshots and batched list reads. */
export function readRunStepWorkProgress(
  steps: RunStepRow[],
  status: string,
  startedAt: Date,
  now = new Date(),
  hold: RunWaitingOn | null = null,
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
        hold ??
          (currentStep.meta?.capacityUntil &&
          Date.parse(currentStep.meta.capacityUntil) > now.getTime()
            ? {
                cause: "provider_capacity",
                until: currentStep.meta.capacityUntil,
                detail: currentStep.label,
              }
            : currentStep.state === "waiting"),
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

/** The same storage-only projection feeds reports and MCP work snapshots. */
export async function getRunWorkProgress(
  db: Database,
  shortcode: string,
  now = new Date(),
): Promise<RunWorkProgress | null> {
  const [owner] = await getDb(db)
    .select({
      id: run.id,
      purpose: run.purpose,
      status: run.status,
      input: run.input,
      progress: run.progress,
      work: sql<unknown>`${run.liveProgress}->'work'`,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      updatedAt: run.updatedAt,
      heartbeatAt: run.heartbeatAt,
      failureCode: run.failureCode,
      waitingOn: sql<RunWaitingOn | null>`(SELECT row_to_json(w) FROM (${runWaitSql(runOwnerId)}) w)`,
      ordersSeen: run.ordersSeen,
      imported: run.imported,
      updated: run.updated,
      skipped: run.skipped,
      phase: sql<string | null>`${run.liveProgress}->>'phase'`,
      photos: sql<unknown>`(SELECT jsonb_build_object('total', count(*), 'processed', count(*) FILTER (WHERE p.state = ANY(${textArrayParam(processedTargetStates)}) OR p."deviceWorkState" IN (${deviceState.completed}, ${deviceState.failed})), ${photoCountKey.settled}::text, count(*) FILTER (WHERE p.state = ANY(${textArrayParam(processedTargetStates)})), ${photoCountKey.preparing}::text, count(*) FILTER (WHERE p."deviceWorkState" IN (${deviceState.queued}, ${deviceState.running}, ${deviceState.paused}, ${deviceState.failed})) > 0, 'failures', count(*) FILTER (WHERE p."deviceWorkState" = ${deviceState.failed}), 'at', greatest(max(p."completedAt"), max(p."deviceWorkUpdatedAt"))) FROM "PhotoRunImage" p WHERE p."runId" = ${runOwnerId})`,
      operations: sql<unknown>`(SELECT jsonb_build_object('total', count(*), 'processed', count(*) FILTER (WHERE o.state IN (${operationState.completed}, ${operationState.failed})), 'failures', count(*) FILTER (WHERE o.state = ${operationState.failed}), 'at', max(o."completedAt")) FROM "RunOperation" o WHERE o."runId" = ${runOwnerId})`,
      calls: sql<unknown>`(SELECT jsonb_build_object('total', count(*), 'processed', count(*), 'failures', count(*) FILTER (WHERE u.status = ${aiUsageStatus.enum.failed}), 'at', max(u."createdAt")) FROM "AiUsage" u WHERE u."runId" = ${runOwnerId})`,
    })
    .from(run)
    .where(
      and(eq(run.shortcode, runShortcode.parse(shortcode)), notDeleted(run)),
    )
    .limit(1);
  if (!owner) return null;
  const status = runStatus.parse(owner.status);
  const purpose = runPurpose.parse(owner.purpose);
  const hold = owner.waitingOn ?? runPauseHold(owner);
  const previous = runWorkSamples.safeParse(owner.work).data;
  const steps =
    countSourceOf(purpose) === "steps" ? await readRunSteps(db, owner.id) : [];
  const stepProgress = readRunStepWorkProgress(
    steps,
    status,
    owner.startedAt,
    now,
    hold,
  );
  if (stepProgress) return stepProgress;
  const photos = photoCounts.parse(owner.photos);
  const source = countSourceOf(purpose);
  const missingMailRoster = purpose === "mail_import" && owner.input === null;
  const targetRows =
    source === "targets" && purpose !== "photo_inventory" && !missingMailRoster
      ? await readRunProgressTargets(db, { id: owner.id, purpose })
      : [];
  const targets =
    purpose === "photo_inventory" ? photos : targetWorkCounts(targetRows);
  const operations = outcomeCounts.parse(owner.operations);
  const calls = outcomeCounts.parse(owner.calls);
  const useCalls =
    source === "calls" || (purpose === "background" && !operations.total);
  const counts = source === "targets" ? targets : useCalls ? calls : operations;
  const targetTotal = frozenTargetTotal(purpose, owner.input, targets.total);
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
  const stage = await readPhotoStage(db, owner, shortcode, photos.preparing);
  items = { ...items, ...stage?.items };
  if (
    source === "records" &&
    previous &&
    owner.ordersSeen === 0 &&
    owner.imported + owner.updated + owner.skipped === 0
  ) {
    return {
      current: readRunWorkPhase(previous.current, status, now, hold),
      completed: previous.completed.map((sample) =>
        readRunWorkPhase(sample, "completed", now),
      ),
    };
  }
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
    stage?.sampledAt ?? recordedSampleTime(source, counts.at, owner);
  const pageStart = runPageStartedAt();
  const samples = sampleRunWork(previous, items, {
    activeMs:
      pageStart !== undefined && sampledAt.getTime() >= pageStart
        ? Math.max(1, sampledAt.getTime() - pageStart)
        : undefined,
    startedAt:
      (previous &&
        (previous.current.phase !== items.phase ||
          previous.current.unit !== items.unit)) ||
      (!previous && source === "checkpoint")
        ? sampledAt
        : owner.startedAt,
    sampledAt,
    finished: runStatusEnded(status) && !hold,
    baselineProcessed: stage?.baselineProcessed,
  });
  return {
    current: readRunWorkPhase(samples.current, status, now, hold),
    // Each photo stage counts the same roster; keeping earlier ones would add
    // every photo to the Run's totals again.
    completed: stage
      ? []
      : samples.completed.map((sample) =>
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

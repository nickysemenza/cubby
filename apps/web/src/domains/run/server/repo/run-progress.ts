import { runEntityId, runShortcode } from "@cubby/schemas/identifiers";
import { mailboxDiscoveryProgress } from "@cubby/schemas/mailbox-research";
import type { AgentProgressEvent } from "@cubby/schemas/purchase-agent-services";
import {
  runProgressEvent,
  runStatus,
  type RunProgressEvent,
  isStepRunPurpose,
} from "@cubby/schemas/run-fields";
import { runWorkSamples } from "@cubby/schemas/run-work-progress";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run } from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";
import { hostedRunStepPurposeSchema } from "~/server/worker/background-jobs";
import {
  assertWorkflowEffect,
  currentRunExecution,
} from "~/server/workflows/runs/execution";

import type { RunLiveProgress, RunWorkflowSnapshot } from "./run-report-types";
import { getRunWorkProgress } from "./work-progress";

/** The execution behind a Run's detail, read directly from its Postgres Run row. */
function readRunWorkflow(owner: {
  id: string;
  purpose: string;
  status: string;
  progress: unknown;
  dispatchError: string | null;
}): RunWorkflowSnapshot | null {
  if (!hostedRunStepPurposeSchema.safeParse(owner.purpose).success) return null;

  const attempt =
    z
      .object({ attempt: z.number().int().nonnegative() })
      .safeParse(owner.progress).data?.attempt ?? 1;

  const state =
    owner.status === "completed" || owner.status === "needs_review"
      ? "done"
      : owner.status === "cancelled" ||
          owner.status === "failed" ||
          owner.status === "dispatch_failed"
        ? "cancelled"
        : owner.status === "paused" || owner.status === "paused_auth"
          ? "waiting"
          : "working";
  return {
    purpose: owner.purpose,
    attempt,
    instanceId: `run:${owner.id}`,
    instance: {
      state,
      error:
        owner.status === "failed" || owner.status === "dispatch_failed"
          ? owner.dispatchError
          : null,
    },
  };
}

/** The small, durable progress read shared by every Run detail page. */
export async function getRunLiveProgress(
  db: Database,
  shortcode: string,
): Promise<RunLiveProgress | null> {
  const database = getDb(db);
  const [record] = await database
    .select({
      run: {
        id: run.id,
        status: run.status,
        purpose: run.purpose,
        shortcode: run.shortcode,
        progress: run.progress,
        progressHistory: run.progressHistory,
        dispatchError: run.dispatchError,
        routine: run.routine,
      },
    })
    .from(run)
    .where(
      and(eq(run.shortcode, runShortcode.parse(shortcode)), notDeleted(run)),
    )
    .limit(1);
  if (!record) return null;
  const discovery =
    record.run.purpose === "mail_discovery"
      ? mailboxDiscoveryProgress.safeParse(record.run.progress).data
      : undefined;
  const workflow = readRunWorkflow(record.run);
  const events = record.run.progressHistory ?? [];
  return {
    status: runStatus.parse(record.run.status),
    workProgress: await getRunWorkProgress(db, shortcode),
    progress: events.map((event) => ({
      id: event.eventId,
      phase: event.phase,
      detail: event.detail,
      createdAt: event.createdAt,
      ageSeconds: Math.max(
        0,
        Math.floor((Date.now() - Date.parse(event.createdAt)) / 1000),
      ),
    })),
    discovery: discovery
      ? {
          pagesDone: discovery.pagesDone,
          saved: discovery.saved,
          deleted: discovery.deleted,
          excluded: discovery.excluded,
          unrelated: discovery.unrelated,
          events: discovery.events,
          droppedEvents: discovery.droppedEvents,
          routine: record.run.routine,
        }
      : null,
    workflow,
  };
}

/** Run row locking makes deduplication, delivery fencing and heartbeat one write. */
export async function recordRunProgress(
  db: Database,
  input: AgentProgressEvent,
  now = new Date(),
  options?: { fence?: (tx: Database) => Promise<void> },
): Promise<{ recorded: boolean }> {
  const id = runEntityId.parse(input.runId);
  return withTransactionDatabase(db, async (database) => {
    const owner = currentRunExecution();
    const tx = getDb(database);
    // Lock the Run row for progress serialization and delivery fencing.
    const [current] = await tx
      .select({
        purpose: run.purpose,
        shortcode: run.shortcode,
        user: run.actorUserId,
        dispatchEventId: run.dispatchEventId,
        duplicate: sql<boolean>`coalesce(${run.progressEventIds} ? ${input.eventId}, false)`,
        stale: sql<boolean>`coalesce(
          ${run.liveProgress}->>'generation' = ${input.generation}
          and (${run.liveProgress}->>'sequence')::numeric >= ${input.sequence}, false
        )`,
      })
      .from(run)
      .where(eq(run.id, id))
      .for("no key update");
    await assertWorkflowEffect(database);
    await options?.fence?.(database);
    if (!current) throw new Error("Progress Run does not exist");
    if (current.duplicate) return { recorded: false };
    const generation =
      current.dispatchEventId ??
      (owner?.runId === id ? `job:${owner.generation}` : null);
    if (generation !== input.generation) return { recorded: false };
    if (current.stale) return { recorded: false };
    const event: RunProgressEvent = runProgressEvent.parse({
      ...input,
      currentItem: input.currentItem ?? null,
      awaitingApproval: input.awaitingApproval ?? false,
      detail: input.detail ?? null,
      createdAt: now.toISOString(),
    });
    const work = isStepRunPurpose(current.purpose)
      ? null
      : await getRunWorkProgress(database, current.shortcode, now);
    await tx
      .update(run)
      .set({
        liveProgress: {
          ...event,
          ...(work && { work: runWorkSamples.parse(work) }),
        },
        progressHistory: sql`jsonb_path_query_array(
          coalesce(nullif(${run.progressHistory}, 'null'::jsonb), '[]'::jsonb)
            || ${JSON.stringify([event])}::jsonb,
          '$[last - 99 to last]'
        )`,
        progressEventIds: sql`coalesce(nullif(${run.progressEventIds}, 'null'::jsonb), '[]'::jsonb)
          || ${JSON.stringify([input.eventId])}::jsonb`,
        heartbeatAt: now,
      })
      .where(eq(run.id, id));
    await recordChange(database, { kind: "projection", categories: ["run"] });
    return { recorded: true };
  });
}

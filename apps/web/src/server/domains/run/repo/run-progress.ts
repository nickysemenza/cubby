import { runEntityId, runShortcode } from "@cubby/schemas/identifiers";
import type { AgentProgressEvent } from "@cubby/schemas/purchase-agent-services";
import {
  mailDiscoveryRunProgress,
  runProgressEvent,
  runStatus,
  type RunProgressEvent,
  isStepRunPurpose,
} from "@cubby/schemas/run-fields";
import { runWorkSamples } from "@cubby/schemas/run-work-progress";
import { and, eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run } from "~/server/db/schema";
import {
  isPassRunPurpose,
  readRunPass,
  RUN_EXECUTE_PASS,
} from "~/server/domains/run/repo/run-execution";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  assertWorkflowEffect,
  currentRunExecution,
} from "~/server/workflows/runs/execution";

import { insertOperation } from "./run-operation";

/** The execution behind a Run's detail: its Pass, or the mail discovery Job. */
async function readRunWorkflow(
  db: Database,
  owner: { id: string; purpose: string; status: string },
) {
  if (isPassRunPurpose(owner.purpose)) {
    const pass = await readRunPass(db, owner.id);
    // An unclaimed due or waiting Pass still owns durable work. Only a missing
    // or terminal execution contradicts a running Sweep. Project the reason
    // on read so a relaunch clears it without rewriting steps or claims.
    const stale =
      owner.purpose === "sweep" &&
      owner.status === "running" &&
      (!pass || pass.state === "done" || pass.state === "cancelled");
    if (!pass && !stale) return null;
    return {
      purpose: owner.purpose,
      attempt: pass?.generation ?? 0,
      instanceId: `${RUN_EXECUTE_PASS}:${owner.id}`,
      instance: stale
        ? {
            state: "stale",
            error: `Running Sweep has a ${pass?.state ?? "missing"} execution Pass.`,
          }
        : { state: pass?.state ?? "stale", error: pass?.lastError ?? null },
    };
  }
  return null;
}

/** The small, durable progress read shared by every Run detail page. */
export async function getRunLiveProgress(db: Database, shortcode: string) {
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
      ? mailDiscoveryRunProgress.safeParse(record.run.progress).data
      : undefined;
  const workflow = await readRunWorkflow(db, record.run);
  const events = record.run.progressHistory ?? [];
  return {
    status: runStatus.parse(record.run.status),
    workProgress: await (
      await import("./work-progress")
    ).getRunWorkProgress(db, shortcode),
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
): Promise<{ recorded: boolean }> {
  const id = runEntityId.parse(input.runId);
  return withTransactionDatabase(db, async (database) => {
    const owner = currentRunExecution();
    const tx = getDb(database);
    // The Run row before the Pass row, the order a Run cancel takes them.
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
    if (!current) throw new Error("Progress Run does not exist");
    if (input.phase === "record_wait") {
      const { parseShortcode } = await import("@cubby/shared");
      const code = input.currentItem ?? "";
      const entity = parseShortcode(code)?.type;
      if (
        !entity ||
        current.purpose !== "agent_work" ||
        input.eventId !== `wait:${code}`
      )
        throw new Error("A record wait requires a current cohort assignment");
      await (
        await import("./member-session")
      ).assertPiRecordLeases(database, id, current.user, [
        { entity, id: code },
      ]);
    }
    if (current.duplicate) return { recorded: false };
    const generation =
      current.dispatchEventId ??
      (owner?.runId === id ? `job:${owner.generation}` : null);
    if (generation !== input.generation) return { recorded: false };
    if (current.purpose === "agent_work" && input.phase === "tool_error") {
      const inserted = await insertOperation(
        tx,
        {
          runId: id,
          operationId: input.eventId,
          kind: `refusal:${input.currentItem ?? "tool"}`,
          state: "failed",
          inputFingerprint: input.eventId,
          error: input.detail ?? "Tool call failed",
        },
        { ifAbsent: true },
      );
      return { recorded: inserted > 0 };
    }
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
      : await (
          await import("./work-progress")
        ).getRunWorkProgress(database, current.shortcode, now);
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

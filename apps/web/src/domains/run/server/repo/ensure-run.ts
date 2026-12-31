import type { ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type RunId,
  type RunShortcode,
  type UserId,
  runEntityId,
} from "@cubby/schemas/identifiers";
import {
  agentImportRunPurpose,
  coordinatorModelFor,
} from "@cubby/schemas/import-run-agent";
import type { RunTrigger } from "@cubby/schemas/purchase-import";
import {
  type RunInput,
  type RunCause,
  isMemberStartedRun,
  type RunLiveProgressEvent,
  type RunProgress,
  runProgressEvent,
  type RunPurpose,
  runStatus,
  isExecutedRunPurpose,
} from "@cubby/schemas/run-fields";
import {
  runWorkSamples,
  type RunWorkItems,
} from "@cubby/schemas/run-work-progress";
import { and, eq, isNull, ne, sql } from "drizzle-orm";

import { PASS_MEMBER_KEY } from "~/domains/run/server/repo/run-timing";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import {
  getDb,
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run as runTable, ledgerParty, user } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  findOrCreateWithShortcode,
  insertWithShortcode,
  type ShortcodeGeneratorPort,
} from "~/server/generic/shortcode/repo/shortcode-utils";
import {
  hostedRunStepPurposeSchema,
  type HostedRunStepPurpose,
} from "~/server/worker/background-jobs";

const isHostedRunStepPurpose = (
  purpose: string,
): purpose is HostedRunStepPurpose =>
  hostedRunStepPurposeSchema.safeParse(purpose).success;
import { startOrResumeRunActor } from "~/server/workflows/runs/lifecycle";

import { sampleRunWork } from "./work-progress";

const completedRun = sqlEnumConstant(runStatus, runStatus.enum.completed);

function asProgressObject(progress: unknown): Record<string, unknown> | null {
  return progress && typeof progress === "object" && !Array.isArray(progress)
    ? (progress as Record<string, unknown>)
    : null;
}

function readProgressAttempt(progress: Record<string, unknown> | null): number {
  if (
    progress &&
    "attempt" in progress &&
    typeof progress.attempt === "number" &&
    Number.isInteger(progress.attempt) &&
    progress.attempt > 0
  ) {
    return progress.attempt;
  }
  return 1;
}

export type EnsureRunInput = {
  purpose: RunPurpose;
  /** A roster builder admits execution only after its final page; evaluation Jobs already own its work. */
  execution?: boolean;
  /** `ephemeral` (the default) creates the run already `completed`. */
  trigger?: RunTrigger;
  /** Groups repeat calls into one run, e.g. one decision pass per page mount. */
  clientKey?: string;
  /**
   * A non-ephemeral run is `running` until its owner completes it. Pass
   * `completed` for one that groups a member's discrete steps with no end
   * signal (EPUB imports).
   */
  status?: "running" | "completed";
  notes?: string;
  /** Saved with the row, so a Run is never visible without its work. */
  input?: RunInput;
  progress?: RunProgress;
  /** Target household member owning this Run when started on their behalf. */
  ledgerPartyId?: LedgerPartyId;
  parentRunId?: RunId;
  cause?: RunCause;
};

/**
 * The run this actor's work belongs to. An inherited run always wins (the agent's
 * token-scoped run, an import's own run), so nothing nests. Otherwise a new
 * feature caller creates its Run before inference and business publication.
 * A caller that opens its Run in the transaction spending AI on it relies on
 * the telemetry consumer holding that usage until the Run commits, and on the
 * usage filing without a Run if it rolls back. A durable scheduler
 * may create the Run and its work in one transaction, then launch/infer only
 * after that transaction commits.
 */
export async function ensureRun(
  db: Database,
  actor: ActorContext,
  input: EnsureRunInput,
  generator?: ShortcodeGeneratorPort,
): Promise<RunId> {
  const delegatedSweep =
    actor.runId &&
    actor.agentId?.startsWith("pi:") &&
    input.purpose === "sweep" &&
    input.parentRunId === actor.runId &&
    input.trigger === "scheduled";
  if (actor.runId && !delegatedSweep) return actor.runId;
  const database = getDb(db);
  const now = new Date();
  // A keyed run usually exists already (every row a page suggests for shares
  // its `decisionPort:` key), so touch-and-return it in one statement. The actor
  // snapshot and insert below cost three more round trips per call, which a
  // table's per-row suggestions multiplied into Hyperdrive pool starvation.
  const clientKey = input.clientKey;
  if (clientKey) {
    // The touch only advances a completed Run's endedAt, which no quality
    // verdict reads, so it enrolls no refresh.
    const [existing] = await database
      .update(runTable)
      .set({
        endedAt: sql`CASE WHEN ${runTable.status} = ${completedRun} THEN ${now}::timestamptz ELSE ${runTable.endedAt} END`,
      })
      .where(eq(runTable.clientKey, clientKey))
      .returning({ id: runTable.id });
    if (existing) return existing.id;
  }
  const trigger = input.trigger ?? "ephemeral";
  const completed = trigger === "ephemeral" || input.status === "completed";
  const hostedActorPurpose =
    !completed &&
    input.execution !== false &&
    isExecutedRunPurpose(input.purpose) &&
    isHostedRunStepPurpose(input.purpose)
      ? input.purpose
      : undefined;
  const cause =
    input.cause ?? (trigger === "scheduled" ? "scheduled" : "member_request");
  const memberRequested =
    cause === "member_request" ||
    trigger === "manual" ||
    trigger === "foreground";
  const snapshot = await actorSnapshot(database, actor.userId);
  const resolvedLedgerPartyId = input.ledgerPartyId ?? snapshot.ledgerPartyId;
  const ownedLedgerPartyId =
    trigger === "ephemeral" ? null : resolvedLedgerPartyId;
  if (input.parentRunId) {
    await assertRunParent(database, input.parentRunId, {
      actorUserId: actor.userId,
      ledgerPartyId: resolvedLedgerPartyId,
    });
  }
  const existingProgress = asProgressObject(input.progress);
  const existingAttempt = readProgressAttempt(existingProgress);
  // Stamp `attempt: 1` for RunDO-hosted runs so fence generation matches from turn 1.
  // `mail_reclassify` keeps its receipts beside this recovery metadata
  // (`mailReclassificationCheckpoint`), but never gets `memberRequestedAt`.
  const stampedProgress: Record<string, unknown> | null = hostedActorPurpose
    ? {
        ...existingProgress,
        attempt: existingAttempt,
        ...(memberRequested && input.purpose !== "mail_reclassify"
          ? { [PASS_MEMBER_KEY]: now.toISOString() }
          : {}),
      }
    : null;
  // SAFETY: `Run.progress` is stored as JSONB; stamping `attempt` (and `memberRequestedAt`
  // except on `mail_reclassify`) onto an existing or fresh progress object preserves typed fields.
  const initialProgress: RunProgress | null = stampedProgress
    ? (stampedProgress as RunProgress)
    : (input.progress ?? null);
  const agentPurpose = agentImportRunPurpose.safeParse(input.purpose);
  const values = {
    id: runEntityId.parse(crypto.randomUUID()),
    // Only import runs carry a member scope. Ephemeral runs have none, so
    // thousands of decision passes never block a member's delete or merge
    // (`LEDGER_PARTY_*_EDGE_POLICY`); the actor snapshot still names who
    // started them.
    ledgerPartyId: ownedLedgerPartyId,
    actorUserId: actor.userId,
    actorName: snapshot.actorName,
    actorEmail: snapshot.actorEmail,
    actorLedgerPartyShortcode: snapshot.ledgerPartyShortcode,
    actorLedgerPartyName: snapshot.ledgerPartyName,
    actorLedgerPartyKind: snapshot.ledgerPartyKind,
    purpose: input.purpose,
    coordinatorModel: agentPurpose.success
      ? coordinatorModelFor(agentPurpose.data)
      : null,
    parentRunId: input.parentRunId ?? null,
    cause,
    attempt: 1,
    trigger,
    status: completed ? runStatus.enum.completed : runStatus.enum.running,
    startedAt: now,
    endedAt: completed ? now : null,
    channel: actor.channel,
    oauthClientId: actor.oauthClientId,
    deviceId: actor.deviceInstallId,
    clientKey: input.clientKey ?? null,
    notes: input.notes ?? null,
    input: input.input ?? null,
    progress: initialProgress,
  };
  return withTransactionDatabase(db, async (tx) => {
    const row = !input.clientKey
      ? await insertWithShortcode(tx, "run", values, generator)
      : (
          await findOrCreateWithShortcode(
            tx,
            "run",
            {
              where: eq(runTable.clientKey, input.clientKey),
              values: () => values,
            },
            generator,
          )
        ).row;
    if (hostedActorPurpose && row.status === runStatus.enum.running) {
      await runAfterCommit(tx, async () => {
        await startOrResumeRunActor({
          runId: row.id,
          purpose: hostedActorPurpose,
          reason: "ensure_run",
        });
      });
    }
    // Refresh telemetry must not invalidate the family that is publishing it.
    await recordChange(tx, {
      kind: row.purpose === "derived_refresh" ? "projection" : "source",
      categories: ["run"],
      ringFromBackground: isMemberStartedRun(row),
    });
    if (row.purpose === "mail_import")
      await recordChange(tx, { kind: "source", categories: ["email"] });
    return row.id;
  });
}

/** Causal links preserve the initiating member scope, including telemetry-only parents. */
export async function assertRunParent(
  database: DrizzleClient | DrizzleTransaction,
  parentRunId: RunId,
  owner: Pick<typeof runTable.$inferSelect, "actorUserId" | "ledgerPartyId">,
) {
  const [parent] = await database
    .select({
      ledgerPartyId: runTable.ledgerPartyId,
      actorUserId: runTable.actorUserId,
    })
    .from(runTable)
    .where(and(eq(runTable.id, parentRunId), notDeleted(runTable)))
    .limit(1);
  if (
    !parent ||
    (parent.ledgerPartyId
      ? parent.ledgerPartyId !== owner.ledgerPartyId
      : parent.actorUserId !== owner.actorUserId)
  )
    throw new Error(
      "The parent Run does not belong to this actor's member scope.",
    );
}

/** `actor` with its run set, opening one when nothing encloses the work. */
export async function actorWithRun(
  db: Database,
  actor: ActorContext,
  input: EnsureRunInput,
): Promise<ActorContext & { runId: RunId }> {
  return { ...actor, runId: await ensureRun(db, actor, input) };
}

/**
 * One `file_import` run per cookbook groups its EPUB upsert and recipe
 * imports. Keyed by name because `upsertCookbook` identifies books by name.
 */
export const cookbookRunInput = (cookbookName: string): EnsureRunInput => ({
  purpose: "file_import",
  trigger: "manual",
  status: "completed",
  clientKey: `epub:${cookbookName}`,
});

/**
 * Start a `file_import` Run up front for an in-browser cookbook extraction,
 * without touching any Durable Object. Every subsequent AI decision and
 * structured chunk extraction call attributes its `AiUsage` rows to this Run.
 */
export async function startCookbookExtractionRunRecord(
  db: Database,
  actor: ActorContext,
  input: { sourceLabel: string; title?: string; sha256: string },
): Promise<{ id: RunId; runId: RunShortcode }> {
  const notes = input.title?.trim()
    ? `${input.title.trim()} (${input.sourceLabel})`
    : input.sourceLabel;
  const id = await ensureRun(db, actor, {
    purpose: "file_import",
    trigger: "manual",
    status: "running",
    execution: false,
    clientKey: `cookbook-extract:${input.sha256}:${crypto.randomUUID()}`,
    notes,
  });
  const [created] = await getDb(db)
    .select({ shortcode: runTable.shortcode })
    .from(runTable)
    .where(and(eq(runTable.id, id), notDeleted(runTable)))
    .limit(1);
  if (!created) {
    throw createAppError(
      "RUN_NOT_FOUND",
      "Cookbook extraction Run could not be read back after creation",
    );
  }
  return { id, runId: parseShortcodeFor("run", created.shortcode) };
}

function assertCookbookRunOwner(
  row: { purpose: RunPurpose; actorUserId: UserId },
  actor: ActorContext,
  runCode: RunShortcode,
) {
  if (row.purpose !== "file_import" || row.actorUserId !== actor.userId) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Run ${runCode} is not a cookbook extraction Run owned by this member`,
    );
  }
}

/**
 * Resolve and validate a `file_import` cookbook extraction Run shortcode for
 * attributing in-flight AI decision / extraction calls to that Run.
 */
export async function resolveCookbookExtractionRunId(
  db: Database,
  actor: ActorContext,
  runCode: RunShortcode,
): Promise<RunId> {
  const [row] = await getDb(db)
    .select({
      id: runTable.id,
      purpose: runTable.purpose,
      actorUserId: runTable.actorUserId,
      status: runTable.status,
      retiredAt: runTable.retiredAt,
    })
    .from(runTable)
    .where(and(eq(runTable.shortcode, runCode), notDeleted(runTable)))
    .limit(1);
  if (!row) {
    throw createAppError("RUN_NOT_FOUND", `Run ${runCode} not found`);
  }
  assertCookbookRunOwner(row, actor, runCode);
  if (row.status === "cancelled" || row.retiredAt)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Run ${runCode} is no longer active`,
    );
  return row.id;
}

export type FileImportWorkProgressUpdate = RunWorkItems & {
  detail?: string;
  finished?: boolean;
};

/**
 * Record generic phase progress and rolling work samples on a `file_import` Run
 * (such as cookbook extraction or import) so `/runs/RUN-…` shows live phase
 * waterfalls, progress bars, and ETAs without creating a Durable Object.
 */
export async function updateFileImportRunWorkProgress(
  db: Database,
  runId: RunId,
  input: FileImportWorkProgressUpdate,
  now = new Date(),
): Promise<void> {
  await withTransactionDatabase(db, async (tx) => {
    const database = getDb(tx);
    const active = and(
      eq(runTable.id, runId),
      ne(runTable.status, "cancelled"),
      isNull(runTable.retiredAt),
      notDeleted(runTable),
    );
    const [current] = await database
      .select({
        startedAt: runTable.startedAt,
        liveProgress: runTable.liveProgress,
      })
      .from(runTable)
      .where(active)
      .limit(1)
      .for("update");
    if (!current) return;

    const previousLive = current.liveProgress;
    const previousWork = runWorkSamples.safeParse(previousLive?.work).data;
    const phaseChanged = !previousLive || previousLive.phase !== input.phase;
    const sequence = (previousLive?.sequence ?? 0) + 1;
    const work = sampleRunWork(
      previousWork,
      {
        phase: input.phase,
        label: input.label,
        unit: input.unit,
        processed: input.processed,
        total: input.total,
        failures: input.failures,
        activity: input.activity ?? "computing",
      },
      {
        startedAt:
          phaseChanged && previousWork ? now : (current.startedAt ?? now),
        sampledAt: now,
        finished: input.finished ?? false,
      },
    );
    const event = runProgressEvent.parse({
      generation: previousLive?.generation ?? "file-import",
      sequence,
      eventId: `file-import:${input.phase}:${sequence}`,
      phase: input.phase,
      currentItem: input.label,
      awaitingApproval: false,
      detail: input.detail ?? null,
      createdAt: now.toISOString(),
    });
    const nextLive: RunLiveProgressEvent = {
      ...event,
      work: runWorkSamples.parse(work),
    };

    await database
      .update(runTable)
      .set({
        liveProgress: nextLive,
        heartbeatAt: now,
        ...(phaseChanged
          ? {
              progressHistory: sql`jsonb_path_query_array(
                coalesce(nullif(${runTable.progressHistory}, 'null'::jsonb), '[]'::jsonb)
                  || ${JSON.stringify([event])}::jsonb,
                '$[last - 99 to last]'
              )`,
            }
          : {}),
      })
      .where(active);
  });
}

/**
 * Report browser-driven cookbook extraction or photo progress onto its owned
 * `file_import` Run.
 */
export async function reportCookbookExtractionProgressRecord(
  db: Database,
  actor: ActorContext,
  input: {
    runId: RunShortcode;
    phase: string;
    label: string;
    unit: string;
    processed: number;
    total: number | null;
    failures: number;
    detail?: string;
    finished?: boolean;
  },
): Promise<{ ok: true }> {
  const { runId: shortcode, ...progress } = input;
  const runId = await resolveCookbookExtractionRunId(db, actor, shortcode);
  await updateFileImportRunWorkProgress(db, runId, progress);
  return { ok: true as const };
}

/**
 * Mark a cookbook extraction `file_import` Run completed or failed.
 */
export async function finishCookbookExtractionRunRecord(
  db: Database,
  actor: ActorContext,
  input: {
    runId: RunShortcode;
    status: "completed" | "failed";
    summary?: string;
  },
): Promise<{ ok: true }> {
  return withTransactionDatabase(db, async (tx) => {
    const database = getDb(tx);
    const [row] = await database
      .select({
        id: runTable.id,
        purpose: runTable.purpose,
        actorUserId: runTable.actorUserId,
        liveProgress: runTable.liveProgress,
        status: runTable.status,
        retiredAt: runTable.retiredAt,
      })
      .from(runTable)
      .where(and(eq(runTable.shortcode, input.runId), notDeleted(runTable)))
      .limit(1)
      .for("update");
    if (!row) {
      throw createAppError("RUN_NOT_FOUND", `Run ${input.runId} not found`);
    }
    assertCookbookRunOwner(row, actor, input.runId);
    if (!row.retiredAt && row.status === input.status)
      return { ok: true as const };
    if (row.status !== "running" || row.retiredAt)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Run ${input.runId} is no longer active`,
      );
    const existingWork = runWorkSamples.safeParse(row.liveProgress?.work).data;
    const finalizedLive: RunLiveProgressEvent | undefined =
      row.liveProgress && existingWork
        ? {
            ...row.liveProgress,
            work: {
              ...existingWork,
              current: { ...existingWork.current, finished: true },
            },
          }
        : undefined;
    await database
      .update(runTable)
      .set({
        status: input.status,
        endedAt: new Date(),
        ...(finalizedLive ? { liveProgress: finalizedLive } : {}),
        ...(input.summary !== undefined ? { notes: input.summary } : {}),
      })
      .where(and(eq(runTable.id, row.id), notDeleted(runTable)));
    await recordChange(tx, { kind: "source", categories: ["run"] });
    return { ok: true as const };
  });
}

// The actor's member party; the system user (and a member not yet linked to
// a party) has none.
export async function actorSnapshot(
  database: DrizzleClient | DrizzleTransaction,
  id: UserId,
) {
  const [actor] = await database
    .select({ name: user.name, email: user.email })
    .from(user)
    .where(eq(user.id, id))
    .limit(1);
  if (!actor) throw new Error(`Run actor ${id} does not exist`);
  const [party] = await database
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
      kind: ledgerParty.kind,
    })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.userId, id),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    )
    .limit(1);
  return {
    actorName: actor.name,
    actorEmail: actor.email,
    ledgerPartyId: party?.id ?? null,
    ledgerPartyShortcode: party?.shortcode ?? null,
    ledgerPartyName: party?.name ?? null,
    ledgerPartyKind: party?.kind ?? null,
  };
}

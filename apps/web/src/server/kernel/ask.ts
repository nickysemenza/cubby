import { AsyncLocalStorage } from "node:async_hooks";

import {
  runEntityId,
  type LedgerPartyId,
  type UserId,
} from "@cubby/schemas/identifiers";
import { recordScopeKey } from "@cubby/schemas/kernel/capability";
import type { KernelWaitCause } from "@cubby/schemas/kernel/machinery";
/**
 * Paid producer calls (ADR 0029 section 8). An Ask moves `queued → sent →
 * answered`, or to `unknown`. Funding admission comes first; a refusal, or a
 * failure proven to have sent nothing, leaves the ask `queued` with a wait
 * cause, and a definite provider rejection leaves it `queued` with a spent
 * attempt, or every attempt when it rejects the request's content (a hosted
 * Ask's host keeps its retries). A batch is marked `sent` in one statement before any request
 * leaves, under the response cache's in-flight claim for each `inputHash`.
 * The `Answer` is committed before a result is returned or applied. A `sent`
 * ask whose claim lapses retries only on a pinned included route. Metered
 * attempts with no Answer become `unknown`.
 */
import {
  kernelJson,
  askState,
  kernelWaitCause,
  MACHINERY_RESPONSE_BYTES,
} from "@cubby/schemas/kernel/machinery";
import type { DecisionActorKind } from "@cubby/schemas/kernel/stage";
import { runStatus, type RunInput } from "@cubby/schemas/run-fields";
import { createLogger } from "@cubby/worker-tracing";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  createConcurrencyLimiter,
  mapConcurrently,
} from "~/lib/concurrency-limiter";
import type { UnparsedError } from "~/lib/error-utils";
import { askResponseClaims } from "~/server/ai/response-cache";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { answer } from "~/server/db/kernel-schema";
import {
  repositoryAfterCommit,
  repositoryQueries,
  repositoryTransactionDatabase,
  repositoryWritableDatabase,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import {
  hostedTurnRetired,
  hostedTurnRetiringSql,
  PURCHASE_AGENT_TURN_FEATURE,
} from "~/server/domains/run/repo/run-work-retirement";
import { findPgError, isHouseholdGateRefusal } from "~/server/errors/db-errors";
import {
  askRecoveryPolicies,
  askFeatureIn,
  finalAskRetry,
  askStuckSql,
  askRunCanProduce,
  askRunFinished,
  askRunOwnerMode,
  askRunPaused,
  settledWithoutAnswer,
  settledWithoutAnswerSql,
  storedContentRejection,
  terminalAskError,
  terminalAskRecovery,
  terminalAskRecoveryAt,
} from "~/server/kernel/ask-rejection";
import { classifyWorkFailure } from "~/server/kernel/failure";
import {
  askRoutineSql,
  backoffInterval,
  memberRunIdSql,
  PASS_MEMBER_KEY,
} from "~/server/kernel/pass-timing";
import { quietHoursWaitCause } from "~/server/kernel/quiet-hours";
import { isoText } from "~/server/kernel/sql-time";
import {
  WorkDeferredError,
  WorkEvidenceObsoleteError,
  WorkRetryableError,
} from "~/server/kernel/work-errors";
import { claimWork } from "~/server/kernel/work-state";
import { retryDoCall } from "~/server/lib/do-retry";
import { call, leased, runEffect } from "~/server/lib/effect-runtime";
import {
  getRunStub,
  isRunActorHostedPurpose,
  wakeMachineryPasses,
} from "~/server/machinery/client";
import type {
  HostedRunPurpose,
  RunActorState,
} from "~/server/machinery/run/rpc";

import {
  requestAskRetryPublication,
  publishUnknownAsks,
  unknownAskScope,
  withdrawUnknownAsks,
} from "./ask-retry-publication";
import {
  claimAsks,
  claimAsk,
  claimExternalAskRow,
  ClaimLapsedError,
  rawError,
  runnerAskKinds,
  CLAIM_LEASE_MS,
  RUNNER_ASK_EXECUTOR,
  renewClaim,
  settleFailure,
  type ClaimedAsk,
} from "./claim";
import { kernelSliceExpired, routineGate, touchDrainWork } from "./context";
import type {
  AskKind,
  IncludedAskRoute,
  Json,
  Produced,
  ScopeRef,
  EvidenceRow,
} from "./define";
import { markDirty, scopesReadingSql } from "./dirty";
import {
  answerRequestColumns,
  askEnvelope,
  inputHashOf,
  type AskEnvelope,
} from "./envelope";
import type { FairShareState } from "./fair-share";
import {
  anyGateHeld,
  enterHouseholdGate,
  enterWriteTransaction,
  HouseholdWriteBusyError,
  type GateLane,
  type WriteMode,
} from "./gate";
import { answerKey, ASK_OUTCOME_FIELD, type AskOutcome } from "./keys";
import { rejectsContent, runProduce } from "./produce-ledger";
import { KernelContractError } from "./reads";
import { askGateLane, type KernelRegistry } from "./registry";
import {
  noCostAskRoute,
  ASK,
  PASS_WAITER,
  RECORD_WAITER,
  RUN_WAITER,
} from "./vocab";
import { wakeAfterCommit, wakeAtDeadline, wakeClaimRecovery } from "./wake";

type Q = Pick<RepositoryQueryClient, "execute" | "insert" | "select">;
const log = createLogger("kernel.ask");

/** The Ask's call went out and its outcome is unknown. */
export class AskUnknownError extends Error {
  override name = "AskUnknownError";
  constructor(
    message: string,
    readonly inputHash: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
/** A member gave up on this answer; it is not produced unless they ask again. */
export class AskAbandonedError extends Error {
  override name = "AskAbandonedError";
}
/** The Ask spent its attempts and now needs retry admission. */
export class AskExhaustedError extends Error {
  override name = "AskExhaustedError";
}
/**
 * The provider rejected the request's content, such as an unreadable
 * attachment; the same input meets the same rejection, so it is not sent
 * again. A caller that can finish without this answer settles without it.
 */
export class AskRejectedError extends AskExhaustedError {
  override name = "AskRejectedError";
}

const IN_FLIGHT_WAIT_MS = 15_000;
const RENEW_EVERY_MS = 20_000;

const inFlight = (message: string, after = 0) =>
  new WorkDeferredError(
    message,
    new Date(Math.max(Date.now() + IN_FLIGHT_WAIT_MS, after)),
    "provider_capacity",
  );

const capRaw = (raw: string | null | undefined) => {
  if (!raw) return null;
  const bytes = new TextEncoder().encode(raw);
  return bytes.byteLength <= MACHINERY_RESPONSE_BYTES
    ? raw
    : new TextDecoder().decode(bytes.slice(0, MACHINERY_RESPONSE_BYTES));
};

const storedProduced = z.object({
  output: z.json(),
  model: z.string().nullable().optional(),
  tier: z.string().nullable().optional(),
  costMicros: z.number().nullable().optional(),
});

async function readAnswerOutput(
  q: Q,
  inputHash: string,
): Promise<Json | undefined> {
  const [row] = await q
    .select({ output: answer.output })
    .from(answer)
    .where(sql`${answer.inputHash} = ${inputHash}`);
  return row ? row.output : undefined;
}

/** Read an immutable Answer without claiming work or invoking its producer. */
export async function readAskAnswer<I, O>(
  db: Database,
  kind: AskKind<I, O>,
  input: I,
): Promise<O | undefined> {
  const envelope = askEnvelope(kind, input);
  const output = await readAnswerOutput(
    repositoryQueries(db),
    await inputHashOf(envelope),
  );
  return output === undefined ? undefined : kind.output.parse(output);
}

/** Every requester retains a durable reference to the Answer, including a replay. */
async function recordAnswerReceipts(q: Q, askId: string, inputHash: string) {
  await q.execute(sql`UPDATE "AskScope" s SET receipt=jsonb_build_object(${"answer"}::text, jsonb_build_object(${"inputHash"}::text, a."inputHash"))
    FROM "Answer" a WHERE s."askId"=${askId}::uuid AND a."inputHash"=${inputHash} AND s.receipt IS NULL`);
}

type AskRow = {
  id: string;
  state: string;
  attempts: number;
  maxAttempts: number;
  lapsed: boolean;
  cancelled: boolean;
  availableAt: string;
  claimDeadline: string | null;
  waitCause: string | null;
  lastError: string | null;
};

export type AskWaiters = {
  /** Observe reuse without a second Answer lookup. */
  onStoredAnswer?: () => void;
  /** An inline host may keep its current item until its uncertain send settles. */
  waitForUnknown?: boolean;
  /** A new producer owner may make one attempt after a terminal, unsent Ask. */
  retryUnsent?: true;
  /** A retained host request may have transmitted before kernel ownership existed. */
  initialOutcome?: "unknown";
  scopes?: readonly ScopeRef[];
  runId?: string | null;
  /** A record that shows this ask in its machinery. */
  record?: { entity: string; id: string };
  records?: readonly { entity: string; id: string }[];
  /** A pass that continues once this ask settles. */
  pass?: { name: string; key: string };
};

/**
 * Whether filing this Ask with these waiters can leave a row the background
 * runner claims (`runnerAsk`): its producer runs here and someone waits.
 */
const runnerOwned = (kind: AskKind, waiters: AskWaiters): boolean =>
  !!(kind.produce || kind.queuedExternally) &&
  !kind.hosted &&
  !!(
    waiters.scopes?.length ||
    waiters.runId ||
    waiters.record ||
    waiters.records?.length ||
    waiters.pass
  );

/** Upsert the ask and record its waiters; returns its current state. */
async function ensureAsk(
  q: Q,
  kind: AskKind,
  envelope: AskEnvelope,
  inputHash: string,
  waiters: AskWaiters,
  preferredId?: string,
): Promise<AskRow> {
  // Reuse touches updatedAt, so an Ask whose waiter link (a second statement
  // below) is still to come reads as recently used, never as stranded.
  const result = await q.execute<AskRow>(sql`
    INSERT INTO "Ask" (id,"inputHash", feature, producer, "promptVersion", input, "maxAttempts",executor, hosted, state)
    VALUES (coalesce(${preferredId ?? null}::uuid,gen_random_uuid()),${inputHash}, ${kind.feature}, ${kind.producer}, ${kind.promptVersion},
      ${JSON.stringify(envelope)}::jsonb, ${waiters.retryUnsent ? 1 : kind.maxAttempts},${kind.produce || kind.queuedExternally ? null : "external"}, ${kind.hosted ?? false}, ${waiters.initialOutcome === "unknown" ? ASK.unknown : ASK.queued})
    ON CONFLICT ("inputHash") DO UPDATE SET "updatedAt" = now()
    RETURNING id, state, attempts, "maxAttempts", "waitCause", "lastError", ${isoText(sql`"availableAt"`)} AS "availableAt",
      ${isoText(sql`"claimDeadline"`)} AS "claimDeadline",
      (state = ${ASK.sent} AND "claimDeadline" <= now()) AS lapsed,
      "cancelledAt" IS NOT NULL AS cancelled`);
  let row = result.rows[0]!;
  if (kind.runOwner && waiters.runId && settledWithoutAnswer(row.lastError)) {
    const { rows: reopened } = await q.execute<AskRow>(sql`
      UPDATE "Ask" a SET "lastError" = NULL,
        attempts = ${waiters.retryUnsent ? sql`a."maxAttempts" - 1` : sql`0`},
        "availableAt" = now(), "sentAt" = NULL
      FROM (SELECT ${waiters.runId}::uuid AS "runId") requester
      WHERE a.id = ${row.id}::uuid AND a."cancelledAt" IS NULL AND ${settledWithoutAnswerSql(sql`a`)}
        AND ${waiters.retryUnsent ? sql`a."sentAt" IS NULL` : memberRunIdSql(sql`requester."runId"`)}
        AND EXISTS (SELECT 1 FROM "Run" r WHERE r.id = requester."runId" AND r.status = ${"running"}
          AND r."retiredAt" IS NULL AND ${notDeleted("r")})
        AND NOT EXISTS (SELECT 1 FROM "AskScope" s WHERE s."askId" = a.id AND s."runId" = requester."runId")
      RETURNING a.id, a.state, a.attempts, a."maxAttempts", a."waitCause", a."lastError",
        ${isoText(sql`a."availableAt"`)} AS "availableAt", NULL::text AS "claimDeadline",
        false AS lapsed, false AS cancelled`);
    row = reopened[0] ?? row;
  }
  await recordWaiters(q, kind, row.id, waiters);
  if (
    row.state === askState.enum.queued &&
    !kind.hosted &&
    (!row.waitCause || row.waitCause === "quiet_hours")
  ) {
    const hold = quietHoursWaitCause(
      sql`a."availableAt"`,
      askRoutineSql(sql`a`),
    );
    const updated = await q.execute<{
      waitCause: "quiet_hours" | null;
    }>(sql`UPDATE "Ask" a SET "waitCause" = ${hold}
      WHERE a.id=${row.id}::uuid AND a.state=${askState.enum.queued} AND a."claimToken" IS NULL
      AND (a."waitCause" IS NULL OR a."waitCause"=${kernelWaitCause.enum.quiet_hours}) AND a."waitCause" IS DISTINCT FROM ${hold}
      RETURNING a."waitCause"`);
    if (updated.rows[0]) row = { ...row, waitCause: updated.rows[0].waitCause };
  }
  await recordAnswerReceipts(q, row.id, inputHash);
  return row;
}

function fileAsk(
  db: Database,
  kind: AskKind,
  envelope: AskEnvelope,
  inputHash: string,
  waiters: AskWaiters,
  preferredId?: string,
) {
  const file = (on: Database) =>
    ensureAsk(
      repositoryQueries(on),
      kind,
      envelope,
      inputHash,
      waiters,
      preferredId,
    );
  // Recovery must see the Run link in the same commit as its classification Ask.
  return kind.runOwner ? repositoryTransactionDatabase(db, file) : file(db);
}

/**
 * Link the waiters to the Ask. A hosted request restores the waiters its
 * earlier failed try retired.
 */
async function recordWaiters(
  q: Q,
  kind: AskKind,
  askId: string,
  waiters: AskWaiters,
): Promise<void> {
  const runId = waiters.runId ?? null;
  const scopes = waiters.scopes ?? [];
  const rows = [
    ...scopes.map((scope) => ({ kind: scope.kind, key: scope.key, runId })),
    ...(runId ? [{ kind: RUN_WAITER, key: runId, runId }] : []),
    ...(waiters.record
      ? [
          {
            kind: RECORD_WAITER,
            key: recordScopeKey(waiters.record.entity, waiters.record.id),
            runId,
          },
        ]
      : []),
    ...(waiters.records ?? []).map((record) => ({
      kind: RECORD_WAITER,
      key: recordScopeKey(record.entity, record.id),
      runId: null,
    })),
    ...(waiters.pass
      ? [
          {
            kind: PASS_WAITER,
            key: `${waiters.pass.name}:${waiters.pass.key}`,
            runId,
          },
        ]
      : []),
  ];
  if (rows.length)
    await q.execute(sql`
      INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId")
      SELECT ${askId}::uuid, w.kind, w.key, w."runId"::uuid
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS w(kind text, key text, "runId" text)
      ${
        kind.hosted
          ? sql`ON CONFLICT ("askId", "scopeKind", "scopeKey") DO UPDATE SET "cancelledAt" = NULL
              WHERE "AskScope"."cancelledAt" IS NOT NULL`
          : sql`ON CONFLICT DO NOTHING`
      }`);
}

/**
 * Only its in-line host produces a hosted Ask, and the host owns every retry:
 * an Ask left `queued` after the host's failed try keeps no waiters, so it is
 * not owed work once the host moves on. The same request filed again restores
 * them. A claim another caller now holds is left alone.
 */
async function retireHostedWaiters(
  q: Q,
  asks: readonly { id: string; token: string | null }[],
): Promise<void> {
  if (!asks.length) return;
  // Lock each Ask as claims do, so a retry's claim either precedes this
  // check or its waiter restoration follows it.
  await q.execute(sql`
    WITH idle AS (
      SELECT a.id FROM "Ask" a
      JOIN jsonb_to_recordset(${JSON.stringify(asks)}::jsonb) AS r(id uuid, token uuid) ON a.id = r.id
      WHERE a.state = ${ASK.queued}
        AND (a."claimToken" IS NULL OR a."claimToken" = r.token OR a."claimDeadline" <= now())
      FOR UPDATE OF a)
    UPDATE "AskScope" s SET "cancelledAt" = now()
    FROM idle WHERE s."askId" = idle.id AND s."cancelledAt" IS NULL`);
}

/**
 * Link a Run or Pass and its record to the unknown Ask. Lock the Ask through
 * commit so a settlement either precedes the check or sees the waiters.
 */
export async function registerUnknownAskWait(
  tx: Database,
  inputHash: string,
  {
    runId,
    record,
    pass,
  }: {
    runId?: string;
    record: { entity: string; id: string };
    pass?: { name: string; key: string };
  },
  pause?: () => Promise<boolean>,
): Promise<"settled" | "stopped" | "waiting"> {
  if (!runId && !pass) {
    throw new KernelContractError(
      "registerUnknownAskWait requires either runId or pass",
    );
  }
  const q = repositoryQueries(tx);
  const locked = await q.execute<{ id: string }>(sql`
    SELECT id FROM "Ask" WHERE "inputHash" = ${inputHash}
      AND state = ${ASK.unknown} AND "cancelledAt" IS NULL FOR UPDATE`);
  const ask = locked.rows[0];
  if (!ask) return "settled";
  if (pause && !(await pause())) return "stopped";
  const rows: { kind: string; key: string; runId: string | null }[] = [
    {
      kind: RECORD_WAITER,
      key: recordScopeKey(record.entity, record.id),
      runId: runId ?? null,
    },
  ];
  if (pass) {
    const passKey = `${pass.name}:${pass.key}`;
    // A retained page may meet a second unknown Ask after the first settles.
    // Keep the old record link, but only the current dependency wakes the Pass.
    await q.execute(sql`
      UPDATE "AskScope" SET "cancelledAt" = now()
      WHERE "scopeKind" = ${PASS_WAITER} AND "scopeKey" = ${passKey}
        AND "askId" <> ${ask.id}::uuid AND "cancelledAt" IS NULL`);
    rows.push({ kind: PASS_WAITER, key: passKey, runId: runId ?? null });
  }
  if (runId) {
    // Only the current unknown Ask dependency wakes the Run actor; preserve live non-unknown links.
    await q.execute(sql`
      UPDATE "AskScope" s SET "cancelledAt" = now()
      FROM "Ask" a
      WHERE s."askId" = a.id
        AND s."scopeKind" = ${RUN_WAITER} AND s."scopeKey" = ${runId}
        AND s."askId" <> ${ask.id}::uuid AND s."cancelledAt" IS NULL
        AND a.state = ${ASK.unknown}`);
    rows.push({ kind: RUN_WAITER, key: runId, runId });
  }
  await q.execute(sql`
    INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId")
    SELECT ${ask.id}::uuid, w.kind, w.key, w."runId"::uuid
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS w(kind text, key text, "runId" text)
    ON CONFLICT ("askId", "scopeKind", "scopeKey") DO UPDATE
      SET "cancelledAt" = NULL WHERE "AskScope"."cancelledAt" IS NOT NULL`);
  const { productionKernel } = await import("~/server/kernel/kernel");
  await requestAskRetryPublication(tx, (await productionKernel()).registry);
  return "waiting";
}

/**
 * Wake Run actors and machinery passes waiting on an Ask as soon as it settles.
 * A member's settlement promotes them so routine work replays immediately.
 */
async function wakeWaitingRunActorsAndPasses(
  tx: Database,
  askId: string | readonly string[],
  options: { member?: boolean } = {},
): Promise<number> {
  const askIds = typeof askId === "string" ? [askId] : askId;
  if (!askIds.length) return 0;
  const q = repositoryQueries(tx);
  const { rows } = await q.execute<{
    scopeKind: string;
    scopeKey: string;
    liveRunId: string | null;
    purpose: string | null;
    trigger: string | null;
    cause: string | null;
    attempt: number | null;
    commitSeq: number | null;
    status: string | null;
    failureCode: string | null;
    actorUserId: UserId | null;
    ledgerPartyId: LedgerPartyId | null;
    input: RunInput | null;
    progress: unknown;
    agentSessionId: string | null;
    dispatchEventId: string | null;
  }>(sql`
    WITH links AS (
      SELECT DISTINCT s."scopeKind", s."scopeKey", s."runId"
      FROM "AskScope" s
      WHERE s."askId" = ANY(${uuidArrayParam(askIds)})
        AND s."cancelledAt" IS NULL
        AND s."scopeKind" IN (${RUN_WAITER}, ${PASS_WAITER})
    )
    SELECT l."scopeKind", l."scopeKey", r.id AS "liveRunId", r.purpose, r.trigger,
           r.cause, r.attempt, r."commitSeq", r.status, r."failureCode",
           r."actorUserId", r."ledgerPartyId", r.input, r.progress,
           r."agentSessionId", r."dispatchEventId"
    FROM links l
    LEFT JOIN "Run" r ON l."scopeKind" = ${RUN_WAITER} AND r.id = l."runId"
      AND r."commitSeq" IS NOT NULL AND ${notDeleted("r")} AND r."retiredAt" IS NULL
      AND (r.status IN (${runStatus.enum.running}, ${runStatus.enum.paused})
        OR (r.status = ${runStatus.enum.paused_auth} AND r."failureCode" IS DISTINCT FROM ${"execution_limit"}))`);

  const runs: Array<{
    runId: string;
    purpose: HostedRunPurpose;
    trigger: string;
    cause: string;
    generation: number;
    commitSeq: number;
    actorUserId: UserId;
    ledgerPartyId: LedgerPartyId | null;
    input: RunInput | null;
    progress: unknown;
    agentSessionId: string | null;
    dispatchEventId: string | null;
  }> = [];
  const seenRuns = new Set<string>();
  const passTargets: { name: string; key: string }[] = [];
  const seenPasses = new Set<string>();

  for (const row of rows) {
    if (
      row.scopeKind === RUN_WAITER &&
      row.liveRunId &&
      row.actorUserId &&
      row.purpose &&
      isRunActorHostedPurpose(row.purpose) &&
      !seenRuns.has(row.liveRunId)
    ) {
      seenRuns.add(row.liveRunId);
      const progressAttempt =
        typeof row.progress === "object" &&
        row.progress !== null &&
        "attempt" in row.progress &&
        typeof row.progress.attempt === "number" &&
        Number.isInteger(row.progress.attempt) &&
        row.progress.attempt > 0
          ? row.progress.attempt
          : null;
      const generation =
        progressAttempt ?? (row.attempt && row.attempt > 0 ? row.attempt : 1);
      runs.push({
        runId: row.liveRunId,
        purpose: row.purpose,
        trigger: row.trigger ?? "event",
        cause: row.cause ?? "automatic",
        generation,
        commitSeq: row.commitSeq ?? 0,
        actorUserId: row.actorUserId,
        ledgerPartyId: row.ledgerPartyId,
        input: row.input,
        progress: row.progress,
        agentSessionId: row.agentSessionId,
        dispatchEventId: row.dispatchEventId,
      });
    } else if (row.scopeKind === PASS_WAITER) {
      const colon = row.scopeKey.indexOf(":");
      if (colon > 0 && !seenPasses.has(row.scopeKey)) {
        seenPasses.add(row.scopeKey);
        passTargets.push({
          name: row.scopeKey.slice(0, colon),
          key: row.scopeKey.slice(colon + 1),
        });
      }
    }
  }

  const total = runs.length + passTargets.length;
  if (!total) return 0;

  const member = options.member === true;
  await repositoryAfterCommit(
    tx,
    async () => {
      if (runs.length) {
        const wakeReason = member ? "ask_member_settled" : "ask_settled";
        let lifecyclePromise:
          | Promise<typeof import("~/server/workflows/runs/lifecycle")>
          | undefined;
        await Promise.all(
          runs.map(async (run) => {
            const stub = getRunStub(run.runId);
            if (!stub) return;
            try {
              const state = await retryDoCall(
                async (): Promise<RunActorState> => stub.wake(wakeReason),
                {
                  maxAttempts: 2,
                },
              );
              if (state.status === "empty") {
                lifecyclePromise ??=
                  import("~/server/workflows/runs/lifecycle");
                const {
                  buildRunActorInput,
                  startOrResumeRunActor,
                  toRunActorTrigger,
                } = await lifecyclePromise;
                const memberProgress =
                  typeof run.progress === "object" &&
                  run.progress !== null &&
                  PASS_MEMBER_KEY in run.progress &&
                  run.progress[PASS_MEMBER_KEY] != null;
                const memberRequested =
                  member ||
                  run.cause === "member_request" ||
                  run.trigger === "manual" ||
                  run.trigger === "foreground" ||
                  memberProgress;
                await startOrResumeRunActor({
                  runId: run.runId,
                  purpose: run.purpose,
                  generation: run.generation,
                  trigger: toRunActorTrigger(run.trigger),
                  memberRequested,
                  commitSeqBase: run.commitSeq,
                  actorInput: buildRunActorInput({
                    purpose: run.purpose,
                    actorUserId: run.actorUserId,
                    ledgerPartyId: run.ledgerPartyId,
                    input: run.input,
                    agentSessionId: run.agentSessionId,
                    dispatchEventId: run.dispatchEventId,
                  }),
                  reason: wakeReason,
                });
              } else if (member) {
                await retryDoCall(() => stub.promote(run.generation), {
                  maxAttempts: 2,
                });
              }
            } catch (error) {
              log.warn("Failed to wake Run actor after Ask settlement", {
                runId: run.runId,
                error: rawError(error),
              });
            }
          }),
        );
      }
      if (passTargets.length) {
        await wakeMachineryPasses(passTargets, { member });
      }
    },
    "kernel.ask-wake-waiters",
  );
  return total;
}

/** New source evidence replaces the owed question without another send. */
export async function retireObsoleteAsks(
  tx: Database,
  feature: string,
  input: SQL,
) {
  const q = repositoryQueries(tx);
  const { rows } = await q.execute<{ id: string }>(sql`
    WITH obsolete AS (
      SELECT a.id FROM "Ask" a WHERE a.feature = ${feature} AND a."cancelledAt" IS NULL
        AND a.state IN (${ASK.queued}, ${ASK.sent}, ${ASK.unknown})
        AND NOT ${settledWithoutAnswerSql(sql`a`)} AND (${input})
      ORDER BY a.id FOR UPDATE OF a
    )
    UPDATE "Ask" a SET "cancelledAt" = now(), "claimToken" = NULL, "claimDeadline" = NULL
    FROM obsolete WHERE a.id = obsolete.id RETURNING a.id`);
  const ids = rows.map(({ id }) => id);
  if (!ids.length) return;
  await withdrawUnknownAsks(tx, ids);
  await wakeWaitingRunActorsAndPasses(tx, ids);
}

/**
 * Settle the Ask inside the Decision transaction. A system retry spends one
 * attempt before the Ask becomes an ordinary answer gap, and leaves an Ask
 * whose Run finished alone. Waiting scopes and passes wake after settlement.
 */
export async function settleAskOutcome(
  tx: Database,
  registry: KernelRegistry,
  inputHash: string,
  outcome: AskOutcome,
  actor: DecisionActorKind,
): Promise<void> {
  const inputHashes = [inputHash];
  const recovery = askRecoveryPolicies(registry.asks.values());
  const q = repositoryQueries(tx);
  const updated = await q.execute<{ id: string }>(
    outcome === "retry"
      ? sql`WITH previous AS MATERIALIZED (
          SELECT id, "cancelledAt" FROM "Ask"
          WHERE "inputHash" = ANY(${textArrayParam(inputHashes)})
          FOR UPDATE
        ), retried AS (
          UPDATE "Ask" a SET state = ${ASK.queued}, attempts = ${actor === "system" ? sql`greatest(a."maxAttempts" - 1, 0)` : sql`0`}, "cancelledAt" = NULL, "sentAt" = NULL,
            "lastError" = CASE WHEN NOT ${settledWithoutAnswerSql(sql`a`)} THEN a."lastError" END,
            "claimToken" = NULL, "claimDeadline" = NULL, "waitCause" = NULL, "availableAt" = now(),
            executor = CASE WHEN a.feature <> ALL(${textArrayParam(runnerAskKinds(registry).map((kind) => kind.feature))}) THEN a.executor END
          FROM previous p WHERE a.id = p.id
            AND (a.feature <> ${PURCHASE_AGENT_TURN_FEATURE} OR (p."cancelledAt" IS NULL AND NOT ${hostedTurnRetiringSql(sql`a.id`)}))
            AND (state = ${ASK.unknown} OR (state = ${ASK.queued}
              AND (p."cancelledAt" IS NOT NULL OR attempts >= "maxAttempts" OR ${settledWithoutAnswerSql(sql`a`)})))
            AND ${claimWork.unleased.sql(sql`a`)}
            AND (NOT (${askFeatureIn(sql`a`, recovery.runOwned)}) OR (NOT ${askRunPaused(sql`a`, askRunOwnerMode(sql`a`, recovery))}
              AND (${actor !== "system"} OR NOT ${askRunFinished(sql`a`)})))
          RETURNING a.id, p."cancelledAt"
        ), restored AS (
          UPDATE "AskScope" s SET "cancelledAt" = NULL
          FROM retried a WHERE s."askId" = a.id AND s."cancelledAt" = a."cancelledAt"
        )
        SELECT id FROM retried`
      : sql`UPDATE "Ask" SET "cancelledAt" = coalesce("cancelledAt", now()),
            "claimToken" = NULL, "claimDeadline" = NULL
          WHERE "inputHash" = ANY(${textArrayParam(inputHashes)}) AND state IN (${ASK.queued}, ${ASK.unknown})
          RETURNING id`,
  );
  const askIds = updated.rows.map((row) => row.id);
  if (askIds.length !== inputHashes.length)
    throw new KernelContractError(
      `The selected Ask is not in a state that "${outcome}" applies to.`,
    );
  await withdrawUnknownAsks(tx, askIds);
  await wakeWaitingRunActorsAndPasses(tx, askIds, {
    member: actor === "member",
  });
  const dirtied = await markDirty(q, registry, {
    keys: inputHashes.map(answerKey),
    discovers: await waitingScopes(q, askIds),
    reason: `ask:${outcome}`,
    routine: actor === "system",
  });
  if (outcome === "abandoned") {
    // Copy the Ask's timestamp so an explicit retry restores its waiters.
    await q.execute(sql`
      UPDATE "AskScope" s SET "cancelledAt" = a."cancelledAt"
      FROM "Ask" a WHERE s."askId" = a.id AND s."cancelledAt" IS NULL
        AND a.id = ANY(${uuidArrayParam(askIds)})`);
  }
  if (dirtied.count || outcome === "retry") await wakeAfterCommit(tx);
}

/** Scopes waiting on an ask, so its settlement dirties them. */
async function waitingScopes(
  q: Q,
  askId: string | readonly string[],
): Promise<ScopeRef[]> {
  const result = await q.execute<{ kind: string; key: string }>(sql`
    SELECT "scopeKind" AS kind, "scopeKey" AS key FROM "AskScope"
    WHERE "askId" = ANY(${uuidArrayParam(typeof askId === "string" ? [askId] : askId)}) AND "cancelledAt" IS NULL AND "scopeKind" <> ${RUN_WAITER}`);
  return result.rows;
}

/** Refusals from gate admission, before starting Answer publication. */
const gateRefusals = new WeakSet<object>();
const gateRefused = (error: unknown) =>
  error instanceof Object && gateRefusals.has(error);

async function commitAnswer(
  db: Database,
  registry: KernelRegistry,
  kind: AskKind,
  ask: { id: string; inputHash: string },
  produced: Produced<unknown>,
  runId: string | null,
  mode: WriteMode,
  holder?: string,
  lateHosted = false,
): Promise<{ output: Json } | null> {
  return repositoryTransactionDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    const lane = askGateLane(registry, kind);
    try {
      if (!anyGateHeld(q)) await enterHouseholdGate(tx, mode, undefined, lane);
      if (kind.canPublish && !(await kind.canPublish(tx, ask.id))) return null;
    } catch (error) {
      // Marked, not wrapped: every caller still observes the error it threw.
      if (
        error instanceof HouseholdWriteBusyError ||
        (error instanceof Object && findPgError(error)?.code === "55P03")
      )
        gateRefusals.add(error);
      throw error;
    }
    // Fence cancellation on every publication, and the live claim when supplied.
    const held = await q.execute<{ held: number; input: unknown }>(sql`
      SELECT 1 AS held, input FROM "Ask" WHERE id = ${ask.id}::uuid AND "cancelledAt" IS NULL
      ${
        holder
          ? lateHosted
            ? sql`AND ("claimToken" = ${holder}::uuid OR ("claimToken" IS NULL AND state = ${ASK.unknown}))`
            : sql`AND "claimToken" = ${holder}::uuid AND "claimDeadline" > now()`
          : sql``
      }
      FOR UPDATE`);
    if (!held.rows.length) return null;
    const output = kernelJson.parse(produced.output);
    const request = answerRequestColumns(kind.feature, held.rows[0]?.input);
    const inserted = await q
      .insert(answer)
      .values({
        inputHash: ask.inputHash,
        feature: kind.feature,
        producer: kind.producer,
        promptVersion: kind.promptVersion,
        output,
        model: produced.model ?? null,
        tier: produced.tier ?? null,
        costMicros: produced.costMicros ?? null,
        raw: capRaw(produced.raw),
        askId: ask.id,
        runId,
        ...request,
        recordKey: sql`(SELECT "scopeKey" FROM "AskScope"
          WHERE "askId" = ${ask.id}::uuid AND "scopeKind" = ${RECORD_WAITER}
          ORDER BY "scopeKey" LIMIT 1)`,
      })
      .onConflictDoNothing()
      .returning({ inputHash: answer.inputHash });
    await recordAnswerReceipts(q, ask.id, ask.inputHash);
    // A late receipt may settle the attempt; applies still fence on their inputs.
    await q.execute(sql`
      UPDATE "Ask" SET state = ${ASK.answered}, "answeredAt" = now(), "claimToken" = NULL,
        "claimDeadline" = NULL, "waitCause" = NULL, "lastError" = NULL
      WHERE id = ${ask.id}::uuid`);
    await withdrawUnknownAsks(tx, [ask.id]);
    const dirtied =
      inserted.length &&
      (await markDirty(q, registry, {
        keys: [answerKey(ask.inputHash)],
        discovers: await waitingScopes(q, ask.id),
        reason: `answer:${kind.feature}`,
        routine: false,
      }));
    await wakeWaitingRunActorsAndPasses(tx, ask.id);
    if (dirtied && dirtied.count) await wakeAfterCommit(tx);
    const committed = inserted.length
      ? output
      : await readAnswerOutput(q, ask.inputHash);
    if (committed === undefined)
      throw new KernelContractError("Committed Answer is missing");
    return { output: committed };
  });
}

/**
 * How long a hosted turn may keep starting publication retries, far inside its
 * request's lifetime. It admits retries; a try already started runs to its own
 * transaction limits.
 */
const HOSTED_PUBLISH_BUDGET_MS = 20_000;

/** Retry only gate admission while the host still holds the immutable answer.
 * Late publication remains fenced by the Ask's identity and cancellation. */
async function publishAnswer(
  db: Database,
  registry: KernelRegistry,
  kind: AskKind,
  ask: { id: string; inputHash: string; token: string },
  produced: Produced<unknown>,
  runId: string | null,
  mode: WriteMode,
): Promise<Json> {
  const deadline = Date.now() + HOSTED_PUBLISH_BUDGET_MS;
  let retry = false;
  for (let delay = 250; ; delay = Math.min(delay * 2, 4_000)) {
    try {
      const published = await commitAnswer(
        db,
        registry,
        kind,
        ask,
        produced,
        runId,
        kind.hosted ? "background" : mode,
        retry ? ask.token : undefined,
        retry,
      );
      if (published) return published.output;
      throw new ClaimLapsedError();
    } catch (error) {
      if (
        !kind.hosted ||
        "rollback" in repositoryQueries(db) ||
        !gateRefused(error) ||
        Date.now() + delay >= deadline
      )
        throw error;
      const { rows } = await repositoryQueries(db)
        .execute<{ owned: boolean }>(sql`
        WITH renewed AS (
          UPDATE "Ask" SET "claimDeadline" = now() + make_interval(secs => ${CLAIM_LEASE_MS / 1000})
          WHERE id = ${ask.id}::uuid AND state IN (${ASK.sent}, ${ASK.queued})
            AND "claimToken" = ${ask.token}::uuid AND "cancelledAt" IS NULL
          RETURNING id
        )
        SELECT EXISTS (SELECT FROM renewed) OR EXISTS (
          SELECT FROM "Ask" WHERE id = ${ask.id}::uuid AND state = ${ASK.unknown}
            AND "claimToken" IS NULL AND "cancelledAt" IS NULL
        ) AS owned`)
        .catch(() => ({ rows: [] }));
      if (!rows[0]?.owned) throw error;
      retry = true;
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (Date.now() >= deadline) throw error;
    }
  }
}

/** The host can park without turning publication into a provider retry. */
export class HostedAnswerPublicationWait extends Error {
  constructor(readonly until: Date) {
    super("Waiting to publish the retained model response.");
  }
}

/** Keep a transmitted Ask fenced and schedule the expiry owner's next read. */
async function deferAnswerRecovery(
  db: Database,
  ask: { id: string; token: string | null },
  error: UnparsedError,
  outcome: "cached" | "unknown" | "invalid",
  expiring = false,
): Promise<HostedAnswerPublicationWait | null> {
  const retryAge = sql`floor(extract(epoch FROM now() - coalesce("sentAt", "createdAt")) / 60) + 1`;
  const recorded =
    outcome === "invalid" ? terminalAskError(rawError(error)) : rawError(error);
  const { rows } = await repositoryQueries(db).execute<{ at: string }>(sql`
    UPDATE "Ask" SET state = ${ASK.sent},
      "claimDeadline" = now() + ${backoffInterval(retryAge)},
      "waitCause" = ${outcome === "cached" ? kernelWaitCause.enum.in_flight : null},
      "lastError" = CASE WHEN ${settledWithoutAnswerSql(sql`"Ask"`)}
        THEN "lastError" ELSE ${recorded} END
    WHERE id = ${ask.id}::uuid AND "claimToken" IS NOT DISTINCT FROM ${ask.token}::uuid
      AND "cancelledAt" IS NULL
      AND (state = ${ASK.sent} OR (state = ${ASK.queued} AND "claimToken" IS NOT NULL
        AND NOT ${settledWithoutAnswerSql(sql`"Ask"`)}))
      ${expiring ? sql`AND "claimDeadline" <= now()` : sql``}
    RETURNING ${isoText(sql`"claimDeadline"`)} AS at`);
  if (!rows[0]) return null;
  const at = new Date(rows[0].at);
  await wakeAtDeadline(db, at, "kernel.hosted-answer");
  return new HostedAnswerPublicationWait(at);
}

/** A malformed answer is a terminal publication fault. A database outage
 * leaves the receipt for the ordinary claim-expiry recovery. */
function invalidAnswerPublication(error: UnparsedError): boolean {
  const { kind } = classifyWorkFailure(error, { publication: true });
  return kind === "failed" || kind === "isolated";
}

/** An unsent replacement still owes the pin of its earlier ambiguous send.
 * An explicit retry keeps its Decision receipt. */
const retryRouteAfterRefusal = sql`CASE WHEN "includedRoute" IS NOT NULL AND
  (attempts > 0 OR EXISTS (SELECT 1 FROM "Decision" d WHERE d.subject = 'ask:' || "Ask"."inputHash"
    AND d.slot = ${ASK_OUTCOME_FIELD} AND d.value = '"retry"'::jsonb)) THEN "includedRoute" END`;

/**
 * Settle a call that failed after it was marked `sent`. A failure the produce
 * ledger proves unsent (a declared refusal and no request on the wire) is
 * queued again and settled by the claim classifier with its refusal, so a
 * wait keeps its cause and spends no attempt. An input found stale spends
 * none either: its waiting scopes re-derive and drop it, or ask it again
 * after a backoff when their inputs return to it. A definite provider
 * rejection (a 4xx that proves no billable completion) is queued again as a
 * failed attempt with its error; a rejection of the request's content
 * spends every attempt, since the same input meets it again, and wakes its
 * waiters to report it, except on a hosted Ask, whose host's ladder decides
 * whether another rung retries. Anything else, including a malformed
 * response, a timeout or a provider error that may have been billed, cannot
 * prove that the provider did no paid work. A pinned included send retries
 * within its attempts. An unpinned send becomes `unknown`.
 */
async function settleSent(
  db: Database,
  registry: KernelRegistry,
  ask: ClaimedAsk,
  error: UnparsedError,
  ledger: { unsent: UnparsedError | null; rejected: UnparsedError | null },
  hosted: boolean,
): Promise<void> {
  const { unsent, rejected } = ledger;
  const stale = unsent instanceof WorkEvidenceObsoleteError;
  // A hosted Ask's in-line host owns its refusal ladder.
  const final = !stale && !hosted && rejectsContent(rejected);
  await repositoryTransactionDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    const registered = registry.asks.get(ask.feature);
    const lane: GateLane = registered
      ? askGateLane(registry, registered)
      : "money";
    if ((stale || final || (!unsent && !rejected)) && !anyGateHeld(q))
      await enterHouseholdGate(
        tx,
        hosted ? "background" : "member",
        undefined,
        lane,
      );
    if (unsent || rejected) {
      const requeued = await q.execute<{ id: string }>(sql`
        UPDATE "Ask" SET state = ${ASK.queued}, "sentAt" = NULL, "includedRoute" = ${retryRouteAfterRefusal}
        WHERE id = ${ask.id}::uuid AND state = ${ASK.sent} AND "claimToken" = ${ask.token}::uuid
        RETURNING id`);
      if (!requeued.rows.length) return;
      await settleFailure(
        q,
        { table: "Ask", id: ask.id },
        ask.token,
        ask.attempts,
        stale
          ? new WorkRetryableError(unsent.message, { cause: unsent })
          : (rejected ?? unsent),
        ask.wakeVersion,
      );
      if (final)
        await q.execute(sql`
          UPDATE "Ask" SET attempts = GREATEST(attempts, "maxAttempts")
          WHERE id = ${ask.id}::uuid AND state = ${ASK.queued}`);
      const dirtied =
        (stale || final) &&
        (
          await markDirty(q, registry, {
            keys: [answerKey(ask.inputHash)],
            discovers: await waitingScopes(q, ask.id),
            reason: stale ? "ask-stale-input" : "ask-rejected",
            routine: false,
          })
        ).count;
      await wakeWaitingRunActorsAndPasses(tx, ask.id);
      if (dirtied) await wakeAfterCommit(tx);
      return;
    }
    await settleUncertainSends(
      tx,
      registry,
      sql`a.state = ${ASK.sent} AND a.id = ${ask.id}::uuid AND a."claimToken" = ${ask.token}::uuid`,
      rawError(error),
    );
  }).catch(async (failure: UnparsedError) => {
    if (!hosted || unsent || rejected || !isHouseholdGateRefusal(failure))
      throw failure;
    // The returned response remains observable even if settlement has to wait.
    await deferAnswerRecovery(db, ask, error, "unknown");
  });
}

type AskResult<O> =
  | { status: "answered"; output: O }
  | { status: "failed"; error: UnparsedError; uncertain?: boolean };

type ClaimedEntry = {
  kind: AskKind;
  input: unknown;
  ask: ClaimedAsk & { maxAttempts: number };
};

function includedRouteOf({ kind, input }: ClaimedEntry) {
  if (!kind.includedRoute) return null;
  const parsed = kind.input.safeParse(input);
  return parsed.success
    ? noCostAskRoute(kind.includedRoute(parsed.data))
    : null;
}

/** A Run that lost authority before the handoff never consumes an attempt. */
async function releaseRunOwnedClaim(db: Database, ask: ClaimedAsk) {
  const { rows } = await repositoryQueries(db).execute<{
    finished: boolean;
  }>(sql`
    UPDATE "Ask" a SET "claimToken" = NULL, "claimDeadline" = NULL
    WHERE a.id = ${ask.id}::uuid AND a."claimToken" = ${ask.token}::uuid AND a.state = ${ASK.queued}
    RETURNING ${askRunFinished(sql`a`)} AS finished`);
  if (rows[0]?.finished) await wakeAfterCommit(db);
  return inFlight("The answer waits for its requesting Run.");
}

/** Serializes gate-taking settlements within one concurrent Ask batch so siblings never self-contend. */
const batchGateLimiter = new AsyncLocalStorage<{
  limiter: ReturnType<typeof createConcurrencyLimiter>;
  signal: AbortSignal;
}>();

const runInBatchGate = <T>(fn: () => Promise<T>): Promise<T> => {
  const scope = batchGateLimiter.getStore();
  return scope ? scope.limiter.run(fn, scope.signal) : fn();
};

const withBatchGateLimiter = <T>(fn: () => Promise<T>): Promise<T> =>
  batchGateLimiter.getStore()
    ? fn()
    : batchGateLimiter.run(
        {
          limiter: createConcurrencyLimiter(1),
          signal: new AbortController().signal,
        },
        fn,
      );

/**
 * Caps pre-send Ask DB work (`fileAsk`, cache lookup, claim, `sent` update) to
 * the Worker's two-connection pool when a caller launches many concurrent asks
 * (e.g. `settleDecisionChoices`), releasing before `kind.produce` so batched
 * waves still gather all cache misses without deadlocking.
 */
const askDbLimiter = new AsyncLocalStorage<{
  limiter: ReturnType<typeof createConcurrencyLimiter>;
  signal: AbortSignal;
  held: boolean;
}>();

const runInAskDbGate = <T>(fn: () => Promise<T>): Promise<T> => {
  const scope = askDbLimiter.getStore();
  // Re-entrant inside an already-held permit so nested hooks (e.g. admit /
  // admitRoute invoking another Ask) cannot deadlock on the same limiter.
  if (!scope || scope.held) return fn();
  return scope.limiter.run(
    () => askDbLimiter.run({ ...scope, held: true }, fn),
    scope.signal,
  );
};

export const withAskDbLimiter = <T>(fn: () => Promise<T>): Promise<T> =>
  askDbLimiter.getStore()
    ? fn()
    : askDbLimiter.run(
        {
          limiter: createConcurrencyLimiter(2),
          signal: new AbortController().signal,
          held: false,
        },
        fn,
      );

/**
 * Run claimed asks: admission, the response cache's in-flight claims, one
 * `sent` statement for the batch, the calls, then each Answer committed. A
 * hosted Ask whose try failed and left it queued retires its waiters.
 */
async function executeClaimed(
  db: Database,
  registry: KernelRegistry,
  entries: readonly ClaimedEntry[],
  runId: string | null,
  background = false,
): Promise<AskResult<unknown>[]> {
  const results = await executeClaimedCalls(
    db,
    registry,
    entries,
    runId,
    background,
  );
  await retireHostedWaiters(
    repositoryQueries(db),
    entries
      .filter(
        (entry, index) =>
          entry.kind.hosted && results[index]!.status === "failed",
      )
      .map((entry) => ({ id: entry.ask.id, token: entry.ask.token })),
  );
  return results;
}

async function executeClaimedCalls(
  db: Database,
  registry: KernelRegistry,
  entries: readonly ClaimedEntry[],
  runId: string | null,
  background: boolean,
): Promise<AskResult<unknown>[]> {
  const q = repositoryQueries(db);
  const results: AskResult<unknown>[] = entries.map(() => ({
    status: "failed",
    error: new Error("Ask not run"),
  }));
  const ready: {
    index: number;
    cacheToken: string;
    route: IncludedAskRoute | null;
  }[] = [];
  const requesters = new Map<string, string | null>();
  const fundingRuns = new Map<string, string | null>();
  const sent = await runInAskDbGate(async () => {
    for (const [index, entry] of entries.entries()) {
      const target = { table: "Ask" as const, id: entry.ask.id };
      try {
        if (!entry.kind.produce)
          throw new Error(`Ask ${entry.kind.feature} declares no producer`);
        const {
          rows: [owner],
        } = await q.execute<{ runId: string | null }>(sql`
          SELECT coalesce(${runId}::uuid, (
            SELECT s."runId" FROM "AskScope" s JOIN "Run" r ON r.id=s."runId"
            WHERE s."askId"=${entry.ask.id}::uuid AND s."cancelledAt" IS NULL
              AND ${askRunCanProduce("r", sql`${entry.kind.runOwner ?? "running"}`)}
            ORDER BY (r.status=${"running"}) DESC, s."createdAt", s."runId" LIMIT 1
          )) AS "runId"`);
        const requester = owner?.runId ?? null;
        requesters.set(entry.ask.id, requester);
        const fundingRun =
          !entry.kind.runOwner &&
          (entry.kind.admit || entry.kind.admitRoute) &&
          requester
            ? await (
                await import("~/server/domains/run/repo/execution-context")
              ).askFundingRun(db, runEntityId.parse(requester))
            : requester;
        fundingRuns.set(entry.ask.id, fundingRun);
        if (entry.kind.runOwner && !fundingRun) {
          results[index] = {
            status: "failed",
            error: await releaseRunOwnedClaim(db, entry.ask),
          };
          continue;
        }
        await entry.kind.admit?.(db, {
          runId: fundingRun,
          askId: entry.ask.id,
        });
        const route = entry.kind.admitRoute
          ? await entry.kind.admitRoute(db, entry.input, {
              runId: fundingRun,
              inputHash: entry.ask.inputHash,
            })
          : includedRouteOf(entry);
        const claim = await askResponseClaims.claim(entry.ask.inputHash);
        if (claim.kind === "hit") {
          const output = await (async () => {
            const replay = storedProduced.parse(JSON.parse(claim.value));
            return publishAnswer(
              db,
              registry,
              entry.kind,
              entry.ask,
              replay,
              requesters.get(entry.ask.id) ?? null,
              background || routineGate() ? "background" : "member",
            );
          })().catch(async (error: UnparsedError) => {
            if (!entry.kind.hosted) throw error;
            const contention = gateRefused(error);
            const deferred = await deferAnswerRecovery(
              db,
              entry.ask,
              error,
              !contention && invalidAnswerPublication(error)
                ? "invalid"
                : "cached",
            );
            results[index] = {
              status: "failed",
              error: contention ? (deferred ?? error) : error,
            };
          });
          if (output === undefined) continue;
          results[index] = {
            status: "answered",
            output: entry.kind.output.parse(output),
          };
          continue;
        }
        if (claim.kind === "busy")
          throw inFlight(
            "Another request holds this answer's call; no duplicate call was placed.",
            entry.kind.hosted ? Date.now() + CLAIM_LEASE_MS : 0,
          );
        ready.push({ index, cacheToken: claim.token, route });
      } catch (error) {
        if (entry.kind.runOwner) {
          const { rows } = await q.execute<{ waiting: boolean }>(sql`
            SELECT (${askRunPaused(sql`a`, sql`${entry.kind.runOwner}`)} OR ${askRunFinished(sql`a`)}) AS waiting
            FROM "Ask" a WHERE a.id = ${entry.ask.id}::uuid`);
          if (rows[0]?.waiting) {
            results[index] = {
              status: "failed",
              error: await releaseRunOwnedClaim(db, entry.ask),
            };
            continue;
          }
        }
        await settleFailure(
          q,
          target,
          entry.ask.token,
          entry.ask.attempts,
          error,
          entry.ask.wakeVersion,
        );
        results[index] = { status: "failed", error };
      }
    }
    if (!ready.length) return null;
    // One statement marks the batch sent before any request leaves.
    const marked = await q.execute<{ id: string }>(sql`
      UPDATE "Ask" a SET state = ${ASK.sent}, "sentAt" = now(), "includedRoute" = r.route, "waitCause" = NULL, executor = NULL
      FROM jsonb_to_recordset(${JSON.stringify(
        ready.map(({ index, route }) => ({
          id: entries[index]!.ask.id,
          token: entries[index]!.ask.token,
          route: noCostAskRoute(route),
          owner: fundingRuns.get(entries[index]!.ask.id) ?? null,
          run_mode: entries[index]!.kind.runOwner ?? null,
        })),
      )}::jsonb) AS r(id uuid, token uuid, route text, owner uuid, run_mode text)
      WHERE a.id = r.id AND a."claimToken" = r.token AND a.state = ${ASK.queued}
        AND a."claimDeadline" > now() AND a."cancelledAt" IS NULL
        AND (a."includedRoute" IS NULL OR a."includedRoute" = r.route)
        AND (r.run_mode IS NULL OR EXISTS (
          SELECT 1 FROM "Run" owner JOIN "AskScope" s ON s."runId"=owner.id
          WHERE owner.id = r.owner AND s."askId"=a.id AND s."cancelledAt" IS NULL
            AND ${notDeleted("owner")}
            AND ${askRunCanProduce("owner", sql`r.run_mode`)}
        ))
      RETURNING a.id`);
    return new Set(marked.rows.map((row) => row.id));
  });
  if (!sent) return results;
  // Producers can run concurrently. Their completed answers share the same
  // write gate, so start only one publication transaction from this batch at a time.
  await withBatchGateLimiter(() =>
    Promise.all(
      ready.map(async (sending) => {
        const { index, cacheToken, route } = sending;
        const entry = entries[index]!;
        const { ask, kind } = entry;
        if (!sent.has(ask.id)) {
          await askResponseClaims.release(ask.inputHash, cacheToken);
          if (kind.runOwner) {
            results[index] = {
              status: "failed",
              error: await releaseRunOwnedClaim(db, ask),
            };
            return;
          }
          // A declaration can change while an included replay is in backoff.
          // Its original uncertain send becomes unknown before any transport.
          const unavailable = await settleUnavailableRoute(
            db,
            ask,
            noCostAskRoute(route),
            registry,
          );
          if (unavailable) {
            results[index] = { status: "failed", error: unavailable };
            return;
          }
          results[index] = {
            status: "failed",
            error: inFlight("The ask's claim lapsed before it was sent."),
          };
          return;
        }
        const lapsed = new AbortController();
        /** Send the request and publish its answer; returns a failed request. */
        const send = async () => {
          const outcome = await runProduce(() =>
            kind.produce!(entry.input, {
              db,
              signal: lapsed.signal,
              ask: {
                id: ask.id,
                inputHash: ask.inputHash,
                promptVersion: kind.promptVersion,
              },
              runId: fundingRuns.get(ask.id) ?? null,
              attributedRunId: requesters.get(ask.id) ?? null,
              includedRoute: route,
            }),
          );
          let produced: Produced<unknown>;
          try {
            if (outcome.status === "failed") throw outcome.error;
            produced = {
              ...outcome.value,
              output: kind.output.parse(outcome.value.output),
              costMicros:
                outcome.value.costMicros === undefined
                  ? outcome.costMicros
                  : outcome.value.costMicros,
            };
          } catch (error) {
            return { error, outcome };
          }
          // Store the completed response before attempting database publication. A
          // database failure must never cause another paid request for this hash.
          const receipt = JSON.stringify(produced);
          const cacheAnswer = (token: string) =>
            askResponseClaims
              .publish(ask.inputHash, token, receipt)
              .catch(() => false);
          let cached = await cacheAnswer(cacheToken);
          try {
            const output = await runInBatchGate(() =>
              publishAnswer(
                db,
                registry,
                kind,
                ask,
                produced,
                requesters.get(ask.id) ?? null,
                background || routineGate() ? "background" : "member",
              ),
            );
            results[index] = { status: "answered", output };
          } catch (error) {
            if (kind.hosted) {
              const contention = gateRefused(error);
              const invalid = !contention && invalidAnswerPublication(error);
              if (contention && !cached) {
                // The original cache write may have timed out after committing or
                // lost its lease. Try to retain these same bytes before yielding.
                const receiptClaim = await askResponseClaims
                  .claim(ask.inputHash)
                  .catch(() => null);
                cached =
                  receiptClaim?.kind === "hit" ||
                  (await cacheAnswer(
                    receiptClaim?.kind === "claimed"
                      ? receiptClaim.token
                      : cacheToken,
                  ));
              }
              const deferred = await deferAnswerRecovery(
                db,
                ask,
                error,
                invalid ? "invalid" : cached ? "cached" : "unknown",
              );
              results[index] = {
                status: "failed",
                error: contention && cached ? (deferred ?? error) : error,
                uncertain: !cached && !invalid,
              };
              return null;
            }
            if (!cached) {
              await settleSent(
                db,
                registry,
                ask,
                error,
                { unsent: null, rejected: null },
                kind.hosted ?? false,
              );
            } else {
              await q.execute(sql`
          UPDATE "Ask" SET state = ${ASK.queued},
            "sentAt" = NULL,
            "claimToken" = NULL, "claimDeadline" = NULL,
            "availableAt" = now() + interval '1 second', "lastError" = ${rawError(error)}
          WHERE id = ${ask.id}::uuid AND "claimToken" = ${ask.token}::uuid`);
              await wakeAtDeadline(
                db,
                new Date(Date.now() + 1_000),
                "kernel.ask-requeue",
              );
            }
            results[index] = {
              status: "failed",
              error,
              uncertain: !cached,
            };
          }
          return null;
        };
        // Both leases are held while the request is sent and its answer is
        // published. A failed request leaves them before it is settled. Once
        // both renewals have settled, one that returned false aborts the signal
        // with ClaimLapsedError, as a Pass claim's does; a rejected one does not.
        // Nothing aborts the request, which is still billed.
        const renew = call(async () => {
          const leases = await Promise.allSettled([
            renewClaim(q, { table: "Ask", id: ask.id }, ask.token),
            askResponseClaims.renew(ask.inputHash, cacheToken),
          ]);
          if (
            leases.some((lease) => lease.status === "fulfilled" && !lease.value)
          )
            lapsed.abort(new ClaimLapsedError());
        });
        const failed = await runEffect(
          leased(RENEW_EVERY_MS, renew, call(send)),
        );
        if (!failed) return;
        const { error, outcome } = failed;
        await askResponseClaims
          .release(ask.inputHash, cacheToken)
          // SILENT: an unreleased cache claim lapses on its own lease.
          .catch(() => undefined);
        await runInBatchGate(() =>
          settleSent(
            db,
            registry,
            ask,
            error,
            outcome.status === "failed"
              ? outcome
              : { unsent: null, rejected: null },
            kind.hosted ?? false,
          ),
        );
        const rejected =
          outcome.status === "failed" &&
          !kind.hosted &&
          rejectsContent(outcome.rejected)
            ? outcome.rejected
            : null;
        results[index] = {
          status: "failed",
          error:
            rejected instanceof Error
              ? new AskRejectedError(
                  `The ${kind.feature} request is not sent again: ${rejected.message}`,
                  { cause: error },
                )
              : error,
          uncertain: !(
            outcome.status === "failed" &&
            (outcome.unsent || outcome.rejected)
          ),
        };
      }),
    ),
  );
  return results;
}

/**
 * The execution wrapper for a producer call made in line: returns the
 * committed Answer's output, or places the call once under the kernel's
 * claims. Throws a wait (`WorkDeferredError`) while another worker holds the
 * call or funding refuses it, and {@link AskUnknownError} for an ask whose
 * outcome is unknown.
 */
export async function withAsk<I, O>(
  db: Database,
  registry: KernelRegistry,
  kind: AskKind<I, O>,
  input: I,
  options: AskWaiters = {},
): Promise<O> {
  if (kind.hosted && !options.pass && !options.runId)
    throw new KernelContractError(
      "A hosted Ask must name its waiting Pass or Run",
    );
  const writableDb = await repositoryWritableDatabase(db);
  const untyped: AskKind = kind;
  const q = repositoryQueries(writableDb);
  const envelope = askEnvelope(untyped, input);
  const inputHash = await inputHashOf(envelope);
  const prepared = await runInAskDbGate(async () => {
    let row: AskRow | undefined;
    try {
      row = await fileAsk(writableDb, untyped, envelope, inputHash, options);
      const known = await readAnswerOutput(q, inputHash);
      if (known !== undefined)
        return { kind: "answered" as const, value: kind.output.parse(known) };
      if (row.cancelled)
        throw new AskAbandonedError(
          kind.hosted && hostedTurnRetired(row.lastError)
            ? "The Run's model turn was retired before its answer could publish."
            : `A member gave up on the ${kind.feature} answer for ${inputHash}.`,
        );
      if (settledWithoutAnswer(row.lastError))
        throw new AskExhaustedError(
          `The ${kind.feature} answer could not be obtained.`,
        );
      if (row.state === "answered") {
        const settled = await readAnswerOutput(q, inputHash);
        if (settled !== undefined)
          return {
            kind: "answered" as const,
            value: kind.output.parse(settled),
          };
      }
      if (row.state === "sent" && row.lapsed) {
        await expireAsks(writableDb, registry);
        row = await fileAsk(writableDb, untyped, envelope, inputHash, options);
        const settled = await readAnswerOutput(q, inputHash);
        if (settled !== undefined)
          return {
            kind: "answered" as const,
            value: kind.output.parse(settled),
          };
      }
      if (row.state === "unknown" || (row.state === "sent" && row.lapsed))
        throw new AskUnknownError(
          `The ${kind.feature} call for ${inputHash} went out and its outcome is unknown.`,
          inputHash,
        );
      if (
        kind.hosted &&
        row.state === "sent" &&
        row.waitCause === kernelWaitCause.enum.in_flight &&
        row.claimDeadline
      )
        throw new HostedAnswerPublicationWait(new Date(row.claimDeadline));
      if (row.state === "sent")
        throw inFlight(
          "Another worker is placing this call; no duplicate call was placed.",
          kind.hosted && row.claimDeadline ? Date.parse(row.claimDeadline) : 0,
        );
      const rejection =
        row.attempts >= row.maxAttempts && !kind.hosted
          ? storedContentRejection(row.lastError)
          : null;
      if (rejection)
        throw new AskRejectedError(
          `The ${kind.feature} request is not sent again: ${rejection}`,
        );
      if (row.attempts >= row.maxAttempts)
        throw new AskExhaustedError(
          `The ${kind.feature} call for ${inputHash} spent its ${row.maxAttempts} attempts.${row.lastError ? ` Last error: ${row.lastError}` : ""}`,
        );
      if (row.waitCause === "funding" && new Date(row.availableAt) > new Date())
        throw new WorkDeferredError(
          "The model Ask waits for funding",
          new Date(row.availableAt),
          "ai_funding_window",
        );
      const held = await claimAsk(
        writableDb,
        row.id,
        kind.claimLimit,
        kind.runOwner,
      );
      if (!held)
        throw inFlight(
          new Date(row.availableAt) > new Date()
            ? `The ${kind.feature} call waits until ${row.availableAt}${row.waitCause ? ` for ${row.waitCause}` : " before its next try"}; no call was placed.`
            : `Another request holds this ask${kind.claimLimit ? " or its claim partition is full" : ""}; no duplicate call was placed.`,
          kind.hosted
            ? Math.max(
                row.claimDeadline
                  ? Date.parse(row.claimDeadline)
                  : Date.now() + CLAIM_LEASE_MS,
                Date.parse(row.availableAt) || 0,
              )
            : 0,
        );
      // Another caller's failed try may have retired the waiters this call
      // restored before its claim; holding the claim now, restore them again so
      // an outcome of this send reaches its Run and Pass.
      if (kind.hosted) await recordWaiters(q, untyped, row.id, options);
      return { kind: "claimed" as const, row, claimed: held };
    } catch (error) {
      // On a pool handle `ensureAsk` may already have committed a queued Ask
      // and its waiter, which the runner claims; a failure before this call's
      // own claim leaves it to the runner.
      if (runnerOwned(untyped, options)) await wakeAfterCommit(writableDb);
      if (kind.hosted && row && !(error instanceof WorkDeferredError))
        await retireHostedWaiters(q, [{ id: row.id, token: null }])
          // SILENT: a Run that finishes retires its hosted Asks; the caller's error wins.
          .catch(() => undefined);
      throw error;
    }
  });
  if (prepared.kind === "answered") {
    options.onStoredAnswer?.();
    return prepared.value;
  }
  const { row, claimed } = prepared;
  const [result] = await executeClaimed(
    writableDb,
    registry,
    [
      {
        kind: untyped,
        input: envelope.input,
        ask: {
          id: row.id,
          inputHash,
          feature: kind.feature,
          input: envelope,
          attempts: claimed.attempts,
          wakeVersion: claimed.wakeVersion,
          deadline: claimed.deadline,
          token: claimed.token,
          maxAttempts: row.maxAttempts,
        },
      },
    ],
    options.runId ?? null,
  );
  if (result!.status === "answered") return kind.output.parse(result!.output);
  if (options.waitForUnknown && result!.uncertain)
    throw new AskUnknownError(
      `The ${kind.feature} call for ${inputHash} went out and its outcome is unknown.`,
      inputHash,
      { cause: result!.error },
    );
  throw result!.error;
}

/** Queued asks with a waiting scope, run by the background runner. */
export async function runQueuedAsks(
  db: Database,
  registry: KernelRegistry,
  limit: number,
  fairState?: FairShareState,
): Promise<number> {
  const claimed = await claimAsks(db, runnerAskKinds(registry), limit, {
    fairState,
  });
  if (!claimed.length) return 0;
  const entries: ClaimedEntry[] = [];
  const claimedProducers: (() => Promise<void>)[] = [];
  for (const ask of claimed) {
    const kind = registry.asks.get(ask.feature)!;
    const envelope = z
      .object({ input: z.unknown(), promptVersion: z.string() })
      .parse(ask.input);
    if (kind.executeClaim) {
      claimedProducers.push(async () => {
        try {
          await kind.executeClaim!(db, kind.input.parse(envelope.input), ask);
        } catch (error) {
          const q = repositoryQueries(db);
          // Sent attempts keep their transport fence for the expiry owner.
          const sent = await q.execute<{ id: string }>(sql`
            UPDATE "Ask" SET "claimDeadline" = now()
            WHERE id = ${ask.id}::uuid AND "claimToken" = ${ask.token}::uuid
              AND state = ${ASK.sent} AND "cancelledAt" IS NULL RETURNING id`);
          if (sent.rows.length) {
            await wakeAfterCommit(db);
            return;
          }
          await repositoryTransactionDatabase(db, async (tx) => {
            const query = repositoryQueries(tx);
            const failure = await settleFailure(
              query,
              { table: "Ask", id: ask.id },
              ask.token,
              ask.attempts,
              error,
              ask.wakeVersion,
            );
            if (
              kind.exhausted &&
              ask.attempts + 1 >= kind.maxAttempts &&
              (failure.kind === "isolated" || failure.kind === "failed")
            ) {
              const { rows } = await query.execute<{ id: string }>(sql`
                SELECT id FROM "Ask" WHERE id = ${ask.id}::uuid
                  AND "cancelledAt" IS NULL AND attempts >= "maxAttempts"`);
              if (rows.length) await kind.exhausted(tx, ask.id);
            }
          });
        }
      });
      continue;
    }
    if (envelope.promptVersion !== kind.promptVersion) {
      const originalKind = { ...kind, promptVersion: envelope.promptVersion };
      const q = repositoryQueries(db);
      const [retained] = await q
        .select({ output: answer.output })
        .from(answer)
        .where(sql`${answer.inputHash} = ${ask.inputHash}`);
      if (retained) {
        await commitAnswer(
          db,
          registry,
          originalKind,
          ask,
          retained,
          null,
          "background",
          ask.token,
        );
        continue;
      }
      const cached = await askResponseClaims.claim(ask.inputHash);
      if (cached.kind === "hit") {
        await commitAnswer(
          db,
          registry,
          originalKind,
          ask,
          storedProduced.parse(JSON.parse(cached.value)),
          null,
          "background",
          ask.token,
        );
        continue;
      }
      if (cached.kind === "busy") {
        await settleFailure(
          q,
          { table: "Ask", id: ask.id },
          ask.token,
          ask.attempts,
          inFlight("Another request holds this answer's call."),
          ask.wakeVersion,
        );
        continue;
      }
      await askResponseClaims.release(ask.inputHash, cached.token);
      const moved = await repositoryTransactionDatabase(db, async (tx) => {
        const lane = askGateLane(registry, kind);
        await enterHouseholdGate(tx, "member", undefined, lane);
        const q = repositoryQueries(tx);
        const retired = await q.execute<{ id: string }>(sql`
          UPDATE "Ask" SET "cancelledAt" = now(), "claimToken" = NULL, "claimDeadline" = NULL,
            "lastError" = ${`Prompt version changed from ${envelope.promptVersion} to ${kind.promptVersion}; request re-keyed`}
          WHERE id = ${ask.id}::uuid AND "claimToken" = ${ask.token}::uuid
            AND "claimDeadline" > now() AND "cancelledAt" IS NULL
            AND state = ${ASK.queued} AND attempts = 0 AND "sentAt" IS NULL
          RETURNING id`);
        if (!retired.rows.length) return false;
        const nextEnvelope = askEnvelope(kind, envelope.input);
        const nextHash = await inputHashOf(nextEnvelope);
        const next = await ensureAsk(q, kind, nextEnvelope, nextHash, {});
        await q.execute(sql`INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId", receipt, sequence, "cancelledAt")
          SELECT ${next.id}::uuid, "scopeKind", "scopeKey", "runId", receipt, sequence, "cancelledAt" FROM "AskScope" WHERE "askId" = ${ask.id}::uuid
          ON CONFLICT ("askId", "scopeKind", "scopeKey") DO UPDATE
          SET "runId" = excluded."runId", receipt = excluded.receipt,
            sequence = excluded.sequence, "cancelledAt" = excluded."cancelledAt"
          WHERE coalesce(excluded.sequence, 0) > coalesce("AskScope".sequence, 0)`);
        await recordAnswerReceipts(q, next.id, nextHash);
        // Fence a scope that loaded the old obligation while its waiters move.
        const dirtied = await markDirty(q, registry, {
          keys: [answerKey(ask.inputHash)],
          discovers: await waitingScopes(q, next.id),
          reason: "ask-rekeyed",
        });
        if (dirtied.count) await wakeAfterCommit(tx, dirtied);
        return true;
      });
      if (!moved)
        entries.push({
          kind: originalKind,
          input: envelope.input,
          ask: { ...ask, maxAttempts: kind.maxAttempts },
        });
      continue;
    }
    entries.push({
      kind,
      input: envelope.input,
      ask: { ...ask, maxAttempts: kind.maxAttempts },
    });
  }
  await withBatchGateLimiter(() =>
    Promise.all([
      executeClaimed(db, registry, entries, null, true),
      ...claimedProducers.map((execute) => execute()),
    ]),
  );
  return claimed.length;
}

/**
 * A lapsed send's own cause. It replaces an earlier attempt's error (a
 * pre-send refusal that requeued the Ask), which did not make it unknown.
 */
const LAPSED_SEND_ERROR = rawError(
  new Error(
    "The worker's claim lapsed while the call was sent; whether its request left is unknown",
  ),
);

type TerminalAsk = {
  id: string;
  inputHash: string;
  feature: string;
  state: string;
  promptVersion: string;
  lastError: string | null;
  token: string | null;
};

/**
 * Recover the retained answer before ending an owed call. The response cache
 * lease fences the recovery read, then the household gate and Ask row fence
 * each settlement against newer sends. This path never places a provider call.
 */
async function recoverTerminalAsks(
  db: Database,
  registry: KernelRegistry,
  rows: readonly TerminalAsk[],
) {
  if (!rows.length) return false;
  const recovery = askRecoveryPolicies(registry.asks.values());

  let settled = false;
  let cacheWake = Infinity;
  let checked = 0;
  const limit = Math.min(rows.length, 64);
  while (checked < limit && !kernelSliceExpired()) {
    // Finish publishing each bounded group of cache reads before taking more.
    const batch = (
      await mapConcurrently(
        rows.slice(checked, Math.min(checked + 8, limit)),
        4,
        async (row) => {
          if (kernelSliceExpired()) return null;
          try {
            return { row, claim: await askResponseClaims.claim(row.inputHash) };
          } catch {
            // Preserve the question if cache recovery was unavailable.
            return { row, claim: { kind: "busy" as const } };
          }
        },
      )
    ).filter((entry) => entry !== null);
    if (!batch.length) break;
    checked += batch.length;
    try {
      const published = await repositoryTransactionDatabase(db, async (tx) => {
        const out = repositoryQueries(tx);
        await enterWriteTransaction(out, {
          lane: "money",
          mode: "background",
          nonblockingGate: true,
        });
        const ready = batch.filter(({ claim }) => claim.kind !== "busy");
        const waiting = batch.filter(({ claim }) => claim.kind === "busy");
        const { rows: locked } = await out.execute<{
          id: string;
          answered: boolean;
          providerOutcome: boolean;
        }>(sql`
        SELECT a.id, (a.state = ${ASK.unknown} OR ${finalAskRetry(sql`a`, recovery)}) AS "providerOutcome", EXISTS (SELECT FROM "Answer" ans WHERE ans."inputHash" = a."inputHash") AS answered
        FROM "Ask" a
        JOIN jsonb_to_recordset(${JSON.stringify(batch.map(({ row }) => ({ id: row.id, token: row.token })))}::jsonb)
          AS chosen(id uuid, token uuid) ON a.id = chosen.id
        WHERE ${terminalAskRecovery(sql`a`, recovery)} AND ${terminalAskRecoveryAt(sql`a`)} <= now() AND a."claimToken" IS NOT DISTINCT FROM chosen.token
        ORDER BY a.id FOR UPDATE OF a`);
        const eligible = new Set(locked.map(({ id }) => id));
        const unknownOutcomes = new Set(
          locked.filter((row) => row.providerOutcome).map((row) => row.id),
        );
        const retained = locked
          .filter(({ answered }) => answered)
          .map(({ id }) => id);
        if (retained.length) {
          await out.execute(sql`
          UPDATE "Ask" SET state = ${ASK.answered}, "answeredAt" = now(),
            "claimToken" = NULL, "claimDeadline" = NULL, "waitCause" = NULL, "lastError" = NULL
          WHERE id = ANY(${uuidArrayParam(retained)})
        `);
          await withdrawUnknownAsks(tx, retained);
          await wakeWaitingRunActorsAndPasses(tx, retained);
          for (const id of retained) eligible.delete(id);
        }
        if (waiting.length) {
          const { rows } = await out.execute<{ wakeMs: string }>(sql`
          UPDATE "Ask" SET "waitCause" = ${"in_flight"},
            "updatedAt" = now(), "availableAt" = now() + make_interval(secs => CASE
              WHEN "waitCause" = ${"in_flight"} AND isfinite("availableAt")
                THEN least(1800, greatest(15, 2 * extract(epoch FROM "availableAt" - "updatedAt")))
              ELSE 15 END)
          WHERE id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(waiting.filter(({ row }) => eligible.has(row.id)).map(({ row }) => row.id))}::jsonb))
          RETURNING extract(epoch FROM "availableAt" AT TIME ZONE 'UTC') * 1000 AS "wakeMs"`);
          cacheWake = Math.min(
            cacheWake,
            ...rows.map(({ wakeMs }) => Number(wakeMs)),
          );
        }
        const failures: {
          id: string;
          error: string;
          providerOutcome: boolean;
        }[] = [];
        for (const { row, claim } of ready) {
          if (!eligible.has(row.id)) continue;
          const kind = registry.asks.get(row.feature);
          let cached: z.infer<typeof storedProduced> | undefined;
          if (kind && claim.kind === "hit") {
            try {
              const value = storedProduced.parse(JSON.parse(claim.value));
              if (kind.output.safeParse(value.output).success) cached = value;
            } catch {
              // SILENT: A corrupt cache entry falls through to terminal settlement with the Ask's recorded error.
            }
          }
          if (kind && cached) {
            const token = crypto.randomUUID();
            await out.execute(sql`
            UPDATE "Ask" SET "claimToken" = ${token}::uuid,
              "claimDeadline" = now() + make_interval(secs => ${CLAIM_LEASE_MS / 1000})
            WHERE id = ${row.id}::uuid`);
            await commitAnswer(
              tx,
              registry,
              { ...kind, promptVersion: row.promptVersion },
              row,
              cached,
              null,
              "background",
              token,
            );
            continue;
          }
          failures.push({
            id: row.id,
            providerOutcome: unknownOutcomes.has(row.id),
            error: terminalAskError(
              row.state === askState.enum.sent
                ? LAPSED_SEND_ERROR
                : (row.lastError ??
                    rawError(
                      new Error(
                        "The Ask ended before its answer could be obtained.",
                      ),
                    )),
            ),
          });
        }
        if (failures.length) {
          const { rows: ended } = await out.execute<{
            id: string;
            inputHash: string;
            feature: string;
            providerOutcome: boolean;
          }>(sql`
          UPDATE "Ask" a SET state = ${ASK.queued}, "lastError" = failed.error,
            "claimToken" = NULL, "claimDeadline" = NULL, "waitCause" = NULL,
            "availableAt" = 'infinity', "includedRoute" = NULL, executor = NULL
          FROM jsonb_to_recordset(${JSON.stringify(failures)}::jsonb) AS failed(id uuid, error text, "providerOutcome" boolean)
          WHERE a.id = failed.id RETURNING a.id, a."inputHash", a.feature, failed."providerOutcome"`);
          const ids = ended.map(({ id }) => id);
          for (const row of ended)
            await registry.asks
              .get(row.feature)
              ?.exhausted?.(
                tx,
                row.id,
                row.providerOutcome ? "provider_outcome_unknown" : undefined,
              );
          await withdrawUnknownAsks(tx, ids);
          const keys = ended.map(({ inputHash }) => answerKey(inputHash));
          const { rows: settledScopes } = !ended.length
            ? { rows: [] }
            : await out.execute<ScopeRef>(sql`
          SELECT DISTINCT s."scopeKind" AS kind, s."scopeKey" AS key
          FROM (${sql.join(
            ended.map(
              ({ inputHash }) => sql`
            SELECT reader.kind, reader.key, ${inputHash}::text AS hash
            FROM (${scopesReadingSql(registry, [answerKey(inputHash)])}) reader`,
            ),
            sql` UNION ALL `,
          )}) reader
          JOIN "ScopeState" s ON (s."scopeKind", s."scopeKey") = (reader.kind, reader.key)
          WHERE s."mergedIntoKey" IS NOT NULL OR NOT s.gaps @> jsonb_build_array(
            jsonb_build_object('inputHash', reader.hash))
        `);
          // Dirty the readers to fence in-flight loads. Wake only scopes whose
          // published question still depends on the terminal outcome.
          const dirtied = await markDirty(out, registry, {
            keys,
            excludes: settledScopes,
            reason: "ask-producer-settled",
            routine: true,
          });
          if (dirtied.count) await wakeAfterCommit(tx, dirtied);
          await wakeWaitingRunActorsAndPasses(tx, ids);
        }
        return locked.length > 0;
      });
      settled ||= published;
    } finally {
      await mapConcurrently(batch, 4, async ({ row, claim }) => {
        if (claim.kind === "claimed")
          await askResponseClaims
            .release(row.inputHash, claim.token)
            .catch((error: unknown) =>
              log.error("Ask recovery cache release deferred to lease expiry", {
                error: rawError(error),
              }),
            );
      });
    }
  }
  const remaining = rows[checked];
  if (remaining && (settled || kernelSliceExpired()))
    touchDrainWork("ask", "", remaining.id);
  if (Number.isFinite(cacheWake))
    await wakeAtDeadline(
      db,
      new Date(cacheWake),
      "kernel.ask-terminal-recovery",
    );
  return settled;
}

/** A returned ambiguous result and an expired transport claim spend the same
 * attempt. Its recorded route pins the next send to that route. The winning
 * transition records each admitted retry. */
async function settleUncertainSends(
  tx: Database,
  registry: KernelRegistry,
  eligible: SQL,
  error: string,
): Promise<boolean> {
  const q = repositoryQueries(tx);
  const candidates = await q.execute<{
    id: string;
    includedRoute: string | null;
  }>(sql`
    SELECT a.id, CASE WHEN NOT ${settledWithoutAnswerSql(sql`a`)} THEN a."includedRoute" END AS "includedRoute"
    FROM "Ask" a WHERE a."cancelledAt" IS NULL AND ${eligible}
    ORDER BY a.id FOR UPDATE`);
  if (!candidates.rows.length) return false;
  const ids = candidates.rows.map((row) => row.id);
  const includedIds = candidates.rows
    .filter((row) => noCostAskRoute(row.includedRoute) !== null)
    .map((row) => row.id);
  const result = await q.execute<{
    id: string;
    inputHash: string;
    feature: string;
    exhausted: boolean;
    unknown: boolean;
  }>(sql`
    WITH candidates AS (
      SELECT a.id, a.id = ANY(${uuidArrayParam(includedIds)}) AS included,
        EXISTS (SELECT FROM "Answer" ans WHERE ans."inputHash" = a."inputHash") AS answered
      FROM "Ask" a WHERE a.id = ANY(${uuidArrayParam(ids)})
    ), settled AS (
      UPDATE "Ask" a SET
        state = CASE WHEN c.answered THEN ${ASK.answered}
          WHEN c.included OR ${settledWithoutAnswerSql(sql`a`)} THEN ${ASK.queued}
          ELSE ${ASK.unknown} END,
        "includedRoute" = CASE WHEN c.included THEN a."includedRoute" END,
        "sentAt" = CASE WHEN NOT c.included OR c.answered THEN a."sentAt" END,
        "lastError" = CASE WHEN NOT c.answered THEN coalesce(CASE WHEN a.state = ${ASK.unknown} OR a.hosted OR ${settledWithoutAnswerSql(sql`a`)}
          THEN a."lastError" END, ${error}) END,
        attempts = a.attempts + (c.included AND NOT c.answered)::int,
        "availableAt" = CASE WHEN ${settledWithoutAnswerSql(sql`a`)} THEN 'infinity'
          WHEN c.included AND NOT c.answered THEN now() + ${backoffInterval(sql`a.attempts + 1`)} ELSE a."availableAt" END,
        "waitCause" = CASE WHEN a.hosted OR ${settledWithoutAnswerSql(sql`a`)}
          THEN NULL ELSE a."waitCause" END,
        "claimToken" = CASE WHEN NOT c.answered AND a.executor <> ${RUNNER_ASK_EXECUTOR} THEN a."claimToken" END,
        executor = nullif(a.executor, ${RUNNER_ASK_EXECUTOR}), "claimDeadline" = NULL
      FROM candidates c WHERE a.id = c.id
      RETURNING a.id, a."inputHash", a.feature, a.state, a.attempts, a."maxAttempts", a."includedRoute"
    ), receipts AS (
      INSERT INTO "Decision" (channel, subject, slot, kind, value, "actorKind")
      SELECT ${"assignment"}::text, 'ask:' || "inputHash", 'includedRetry', ${"set"}::text,
        jsonb_build_object('route', "includedRoute", 'attempt', attempts), ${"system"}::text
      FROM settled WHERE state = ${ASK.queued} AND attempts < "maxAttempts"
    )
    SELECT id, "inputHash", feature, state = ${ASK.queued} AND attempts >= "maxAttempts" AS exhausted,
      state = ${ASK.unknown} AS unknown
    FROM settled`);
  const unknown = result.rows.filter((row) => row.unknown).map((row) => row.id);
  if (unknown.length)
    await publishUnknownAsks(tx, sql`a.id = ANY(${uuidArrayParam(unknown)})`);
  const settled = result.rows
    .filter((row) => !row.unknown)
    .map((row) => row.id);
  if (settled.length) await withdrawUnknownAsks(tx, settled);
  for (const row of result.rows)
    if (row.exhausted)
      await registry.asks.get(row.feature)?.exhausted?.(tx, row.id);
  await wakeWaitingRunActorsAndPasses(tx, ids);
  await markDirty(q, registry, {
    keys: result.rows.map((row) => answerKey(row.inputHash)),
    discovers: await waitingScopes(q, ids),
    reason: "ask-uncertain",
    routine: false,
  });
  if (unknown.length) await requestAskRetryPublication(tx, registry);
  await wakeAfterCommit(tx);
  return true;
}

/**
 * Claim expiry for asks: a `sent` ask whose claim lapsed becomes `answered`
 * when its Answer committed, retries a pinned included route, or becomes
 * `unknown`. Its waiting scopes rerun. The existing expiry scan also tells
 * the runner whether a stuck Ask may need its automatic retry.
 */
export async function expireAsks(
  db: Database,
  registry: KernelRegistry,
): Promise<boolean> {
  const recovery = askRecoveryPolicies(registry.asks.values());
  const expiredPinned = sql`a.state = ${ASK.unknown} AND a."includedRoute" IS NOT NULL
    AND ${claimWork.unleased.sql(sql`a`)}`;
  const [work] = (
    await repositoryQueries(db).execute<{
      lapsed: {
        id: string;
        inputHash: string;
        feature: string;
        promptVersion: string;
        hosted: boolean;
        token: string | null;
        waitCause: string | null;
        lastError: string | null;
      }[];
      terminal: TerminalAsk[];
      expiredPinned: boolean;
      retryCandidates: boolean;
    }>(sql`
    SELECT coalesce((SELECT jsonb_agg(to_jsonb(lapsed)) FROM (
      SELECT id, "inputHash", feature, "promptVersion", hosted, "claimToken" AS token, "waitCause", "lastError" FROM "Ask"
      WHERE state = ${ASK.sent} AND "claimDeadline" <= now() AND "cancelledAt" IS NULL
        AND NOT (${terminalAskRecovery(sql`"Ask"`, recovery)})
      ORDER BY "claimDeadline", id LIMIT 64
    ) lapsed), '[]'::jsonb) AS lapsed,
    coalesce((SELECT jsonb_agg(to_jsonb(terminal) ORDER BY terminal.id) FROM (
      SELECT a.id, a."inputHash", a.feature, a.state, a."promptVersion", a."lastError", a."claimToken" AS token
      FROM "Ask" a WHERE ${terminalAskRecovery(sql`a`, recovery)}
        AND ${terminalAskRecoveryAt(sql`a`)} <= now()
      ORDER BY a.id LIMIT 65
    ) terminal), '[]'::jsonb) AS terminal,
    EXISTS (SELECT FROM "Ask" a WHERE a."cancelledAt" IS NULL
      AND NOT (${terminalAskRecovery(sql`a`, recovery)}) AND ${expiredPinned}) AS "expiredPinned",
    EXISTS (SELECT FROM "Ask" a WHERE (${askStuckSql(sql`a`)})
      AND a."includedRoute" IS NULL
      AND NOT (${terminalAskRecovery(sql`a`, recovery)} AND ${terminalAskRecoveryAt(sql`a`)} <= now())
      AND ${claimWork.unleased.sql(sql`a`)}) AS "retryCandidates"`)
  ).rows;
  const retired = await recoverTerminalAsks(
    db,
    registry,
    work?.terminal ?? [],
  ).catch(async (error: unknown) => {
    log.error("Ask terminal settlement deferred", { error: rawError(error) });
    await wakeAtDeadline(
      db,
      new Date(Date.now() + IN_FLIGHT_WAIT_MS),
      "kernel.ask-terminal-recovery",
    );
    return false;
  });
  const inspected: NonNullable<typeof work>["lapsed"] = [];
  for (const row of work?.lapsed ?? []) {
    if (kernelSliceExpired()) {
      touchDrainWork("ask", "", row.id);
      break;
    }
    inspected.push(row);
    const kind = registry.asks.get(row.feature);
    if (!kind || kind.executeClaim || settledWithoutAnswer(row.lastError))
      continue;
    let cached = false;
    try {
      const receipt = await askResponseClaims.claim(row.inputHash);
      cached = receipt.kind === "hit";
      if (receipt.kind === "hit")
        await commitAnswer(
          db,
          registry,
          { ...kind, promptVersion: row.promptVersion },
          row,
          storedProduced.parse(JSON.parse(receipt.value)),
          null,
          "background",
        );
      else if (receipt.kind === "claimed")
        await askResponseClaims.release(row.inputHash, receipt.token);
    } catch (error) {
      const outcome =
        cached && invalidAnswerPublication(error)
          ? "invalid"
          : cached || row.waitCause === kernelWaitCause.enum.in_flight
            ? "cached"
            : "unknown";
      // A failed cache or publication read belongs to this row. Other
      // expired Asks can still settle even if this row cannot advance.
      await deferAnswerRecovery(db, row, error, outcome, true).catch(
        (failure: UnparsedError) => {
          log.error("Ask recovery could not record its retry", {
            error: rawError(failure),
          });
        },
      );
    }
  }
  const inspectedByLane = new Map<GateLane, typeof inspected>();
  for (const row of inspected) {
    const kind = registry.asks.get(row.feature);
    const lane: GateLane = kind ? askGateLane(registry, kind) : "money";
    const group = inspectedByLane.get(lane) ?? [];
    group.push(row);
    inspectedByLane.set(lane, group);
  }
  if (work?.expiredPinned && !inspectedByLane.has("money")) {
    inspectedByLane.set("money", []);
  }
  let expired = false;
  for (const [lane, laneRows] of inspectedByLane) {
    const includePinned = lane === "money" && Boolean(work?.expiredPinned);
    if (!laneRows.length && !includePinned) continue;
    const laneSettled = await repositoryTransactionDatabase(db, async (tx) => {
      await enterHouseholdGate(tx, "background", undefined, lane);
      return settleUncertainSends(
        tx,
        registry,
        sql`NOT (${terminalAskRecovery(sql`a`, recovery)}) AND (
          ${
            laneRows.length
              ? sql`(a.id = ANY(${uuidArrayParam(laneRows.map(({ id }) => id))})
                  AND a.state = ${ASK.sent} AND a."claimDeadline" <= now())`
              : sql`false`
          }
          ${includePinned ? sql`OR (${expiredPinned})` : sql``}
        )`,
        LAPSED_SEND_ERROR,
      );
    }).catch(async (error: UnparsedError) => {
      if (!isHouseholdGateRefusal(error)) throw error;
      const hosted = laneRows.filter((row) => row.hosted);
      if (!hosted.length) return false;
      await mapConcurrently(hosted, 4, async (row) => {
        await deferAnswerRecovery(
          db,
          row,
          error,
          row.waitCause === kernelWaitCause.enum.in_flight
            ? "cached"
            : "unknown",
          true,
        ).catch((failure: UnparsedError) => {
          log.error("Ask recovery could not record its retry", {
            error: rawError(failure),
          });
        });
      });
      return false;
    });
    expired ||= laneSettled;
  }
  if (work?.retryCandidates)
    await publishUnknownAsks(
      db,
      sql`NOT EXISTS (
    SELECT 1 FROM "ScopeState" s WHERE s."scopeKind" = ${unknownAskScope} AND s."scopeKey" = a.id::text
  )`,
    );
  return retired || expired || work?.retryCandidates === true;
}

/**
 * Queue an owed answer without running its producer (external executors and
 * passes). An Ask the runner produces wakes it after commit.
 */
export async function queueAsk<I, O>(
  db: Database,
  kind: AskKind<I, O>,
  input: I,
  waiters: AskWaiters = {},
  preferredId?: string,
): Promise<string> {
  const envelope = askEnvelope(kind, input);
  const inputHash = await inputHashOf(envelope);
  try {
    return (await fileAsk(db, kind, envelope, inputHash, waiters, preferredId))
      .id;
  } finally {
    // Its waiter may commit before a later statement fails.
    if (runnerOwned(kind, waiters)) await wakeAfterCommit(db);
  }
}

export type ExternalAskClaim<I> = {
  id: string;
  token: string;
  deadline: Date;
  executor: string;
  input: I;
};

/** Claim external work. Replay-safe executors may replace a lapsed token; paid calls keep unknown outcomes. */
export async function claimExternalAsk<I, O>(
  db: Database,
  kind: AskKind<I, O>,
  options: {
    id: string;
    executor: string;
    leaseMs: number;
  },
): Promise<ExternalAskClaim<I> | null> {
  if (kind.produce)
    throw new KernelContractError(
      "An externally claimed Ask must not have an inline producer",
    );
  if (!options.executor || options.leaseMs <= 0)
    throw new KernelContractError(
      "An external claim needs an executor and positive lease",
    );
  const row = await claimExternalAskRow(db, kind, options);
  if (!row) return null;
  return {
    id: row.id,
    token: row.token,
    executor: options.executor,
    deadline: row.deadline,
    input: kind.input.parse(
      z.object({ input: z.unknown() }).parse(row.input).input,
    ),
  };
}

/** Bind a runner's existing reservation to the external receipt protocol. */
export async function activateExternalAsk(
  db: Database,
  claim: { id: string; token: string; deadline: Date },
  executor: string,
): Promise<boolean> {
  const result = await repositoryQueries(db).execute<{ id: string }>(sql`
    UPDATE "Ask" SET executor = ${executor}
    WHERE id = ${claim.id}::uuid AND "claimToken" = ${claim.token}::uuid
      AND "claimDeadline" > clock_timestamp() AND "cancelledAt" IS NULL
      AND state = ${ASK.queued} AND (executor IS NULL OR executor = ${RUNNER_ASK_EXECUTOR})
    RETURNING id`);
  return result.rows.length > 0;
}

/** The replacement claim has not sent anything. Retire it and settle the original send as unknown. */
async function settleUnavailableRoute(
  db: Database,
  claim: { id: string; token: string },
  route: IncludedAskRoute | null,
  registry?: KernelRegistry,
): Promise<AskUnknownError | null> {
  const changed = sql`id = ${claim.id}::uuid AND state = ${ASK.queued} AND "claimToken" = ${claim.token}::uuid
    AND "claimDeadline" > clock_timestamp() AND "cancelledAt" IS NULL
    AND "includedRoute" IS NOT NULL AND "includedRoute" IS DISTINCT FROM ${route}`;
  const held = await repositoryQueries(db).execute<{ feature: string }>(
    sql`SELECT feature FROM "Ask" WHERE ${changed}`,
  );
  if (!held.rows[0]) return null;
  const kinds =
    registry ?? (await (await import("./kernel")).productionKernel()).registry;
  const registered = kinds.asks.get(held.rows[0].feature);
  const lane: GateLane = registered ? askGateLane(kinds, registered) : "money";
  return runInBatchGate(() =>
    repositoryTransactionDatabase(db, async (tx) => {
      await enterHouseholdGate(tx, "member", undefined, lane);
      const { rows } = await repositoryQueries(tx).execute<{
        inputHash: string;
      }>(sql`UPDATE "Ask" SET "includedRoute" = NULL, executor = NULL
        WHERE ${changed} RETURNING "inputHash"`);
      if (!rows[0]) return null;
      const error = new AskUnknownError(
        "The included retry route is unavailable",
        rows[0].inputHash,
      );
      await settleUncertainSends(
        tx,
        kinds,
        sql`a.id = ${claim.id}::uuid AND a."claimToken" = ${claim.token}::uuid`,
        rawError(error),
      );
      return error;
    }),
  );
}

/** Fence a producer's handoff to transport after its local preparation and admission. */
export async function markExternalAskSent(
  db: Database,
  claim: Pick<ExternalAskClaim<unknown>, "id" | "token">,
  route: IncludedAskRoute | null,
): Promise<void> {
  const includedRoute = noCostAskRoute(route);
  const result = await repositoryQueries(db).execute<{ id: string }>(sql`
    UPDATE "Ask" SET state=${ASK.sent}, "sentAt"=coalesce("sentAt",now()),
      "includedRoute"=CASE WHEN "sentAt" IS NULL OR (attempts > 0 AND "includedRoute" IS NOT NULL) THEN ${includedRoute}
        WHEN "includedRoute"=${includedRoute} THEN "includedRoute" END
    WHERE id=${claim.id}::uuid AND "claimToken"=${claim.token}::uuid
      AND executor IS NOT NULL AND "claimDeadline">clock_timestamp()
      AND "cancelledAt" IS NULL AND state IN (${ASK.queued},${ASK.sent})
      AND ("includedRoute" IS NULL OR "includedRoute" = ${includedRoute})
    RETURNING id`);
  if (!result.rows.length) {
    throw (
      (await settleUnavailableRoute(db, claim, includedRoute)) ??
      new ClaimLapsedError()
    );
  }
}

/** A heartbeat accepts an expired but unchanged device claim, matching late result adoption. */
export async function renewExternalAsk(
  db: Database,
  claim: Pick<ExternalAskClaim<unknown>, "id" | "token" | "executor">,
  leaseMs = 60_000,
): Promise<Date | null> {
  const result = await repositoryQueries(db).execute<{ deadline: string }>(sql`
    UPDATE "Ask" SET state=CASE WHEN state=${ASK.unknown} THEN ${ASK.sent} ELSE state END, "claimDeadline"=clock_timestamp()+make_interval(secs=>${leaseMs / 1000})
    WHERE id=${claim.id}::uuid AND "claimToken"=${claim.token}::uuid AND executor=${claim.executor}
      AND state IN (${ASK.queued},${ASK.sent},${ASK.unknown}) AND "cancelledAt" IS NULL
    RETURNING ${isoText(sql`"claimDeadline"`)} AS deadline`);
  const row = result.rows[0];
  if (!row) return null;
  const deadline = new Date(row.deadline);
  await wakeClaimRecovery(deadline, db);
  return deadline;
}

/** A device promises it stopped before a result; release spends no attempt. */
export async function releaseExternalAsk(
  db: Database,
  claim: Pick<ExternalAskClaim<unknown>, "id" | "token" | "executor">,
  options: {
    availableAt?: Date;
    reason?: string;
    waitCause?: KernelWaitCause;
    runnerOwned?: boolean;
    spendAttempt?: boolean;
  } = {},
): Promise<boolean> {
  const result = await repositoryQueries(db).execute<{ id: string }>(sql`
    UPDATE "Ask" SET state=${ASK.queued}, "sentAt"=NULL, "includedRoute"=${retryRouteAfterRefusal}, "claimToken"=NULL, "claimDeadline"=NULL,
      executor=CASE WHEN ${options.runnerOwned ?? false} THEN NULL ELSE executor END,
      attempts=attempts+${options.spendAttempt ? 1 : 0},
      "waitCause"=${options.waitCause ?? null},
      "lastError"=coalesce(${options.reason ?? null}, "lastError"),
      "availableAt"=${options.availableAt ? sql`${options.availableAt.toISOString()}::timestamp` : sql`now()`}
    WHERE id=${claim.id}::uuid AND "claimToken"=${claim.token}::uuid AND executor=${claim.executor}
      AND state IN (${ASK.queued},${ASK.sent},${ASK.unknown}) AND "cancelledAt" IS NULL RETURNING id`);
  return result.rows.length > 0;
}

/**
 * Make released external Asks claimable now: a deferral their executor set
 * ends early because what it waited for arrived. Funding waits keep their
 * deadline. The caller owns the commit wake.
 */
export async function bringExternalAsksForward(
  db: Database,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length) return;
  await repositoryQueries(db).execute(sql`
    UPDATE "Ask" SET "availableAt" = now()
    WHERE id = ANY(${uuidArrayParam(ids)}) AND state = ${ASK.queued} AND "claimToken" IS NULL
      AND "cancelledAt" IS NULL AND "availableAt" > now()
      AND "waitCause" IS DISTINCT FROM ${kernelWaitCause.enum.funding}`);
}

/** Cancellation refuses every later claim and settlement. */
export async function cancelExternalAsk(
  db: Database,
  id: string,
): Promise<void> {
  await repositoryTransactionDatabase(db, async (tx) => {
    const { rows } = await repositoryQueries(tx).execute<{ state: string }>(sql`
      UPDATE "Ask" SET "cancelledAt" = coalesce("cancelledAt", now())
      WHERE id = ${id}::uuid RETURNING state
    `);
    if (rows.some((row) => row.state === "unknown"))
      await withdrawUnknownAsks(tx, [id], true);
  });
}

/**
 * Settle once, with the Answer and evidence in one transaction. The unchanged
 * claim may report late; a released, cancelled or superseded claim cannot.
 * Source validation runs under the same transaction before any append.
 */
export async function settleExternalAsk<I, O>(
  db: Database,
  registry: KernelRegistry,
  kind: AskKind<I, O>,
  claim: Pick<ExternalAskClaim<I>, "id" | "token" | "executor">,
  produced: Produced<O>,
  options: {
    validate(tx: Database, input: I): Promise<boolean>;
    evidence(tx: Database, output: O): Promise<readonly EvidenceRow[]>;
    runId?: string | null;
    mode?: WriteMode;
  },
): Promise<
  { status: "settled" | "replayed"; output: O } | { status: "refused" }
> {
  const mode = options.mode ?? "background";
  const execute = (): Promise<
    { status: "settled" | "replayed"; output: O } | { status: "refused" }
  > =>
    repositoryTransactionDatabase(db, async (tx) => {
      const q = repositoryQueries(tx);
      const lane = askGateLane(registry, kind);
      // The gate precedes the Ask row: commitAnswer and batch filing take the
      // gate before they touch Ask rows.
      if (!anyGateHeld(q)) {
        await enterHouseholdGate(tx, mode, undefined, lane);
      }
      const result = await q.execute<{
        inputHash: string;
        input: unknown;
        state: string;
        token: string | null;
        executor: string | null;
        cancelled: boolean;
      }>(sql`
      SELECT "inputHash",input,state,"claimToken" AS token,executor,"cancelledAt" IS NOT NULL AS cancelled FROM "Ask" WHERE id=${claim.id}::uuid AND feature=${kind.feature} FOR UPDATE`);
      const row = result.rows[0];
      if (!row) return { status: "refused" };
      const [stored] = await q
        .select()
        .from(answer)
        .where(sql`${answer.inputHash}=${row.inputHash}`);
      if (stored)
        return stored.claimToken === claim.token &&
          stored.executor === claim.executor
          ? { status: "replayed", output: kind.output.parse(stored.output) }
          : { status: "refused" };
      if (
        row.cancelled ||
        row.token !== claim.token ||
        row.executor !== claim.executor ||
        ![askState.enum.queued, askState.enum.sent, askState.enum.unknown].some(
          (state) => state === row.state,
        )
      )
        return { status: "refused" };
      const input = kind.input.parse(
        z.object({ input: z.unknown() }).parse(row.input).input,
      );
      if (!(await options.validate(tx, input))) return { status: "refused" };
      const output = kind.output.parse(produced.output);
      const { append } = await import("./append");
      await append(tx, registry, await options.evidence(tx, output), {
        runId: options.runId,
      });
      await commitAnswer(
        tx,
        registry,
        kind,
        { id: claim.id, inputHash: row.inputHash },
        { ...produced, output },
        options.runId ?? null,
        mode,
      );
      await q.execute(
        sql`UPDATE "Answer" SET "claimToken"=${claim.token}::uuid,executor=${claim.executor} WHERE "inputHash"=${row.inputHash}`,
      );
      return { status: "settled", output };
    });
  return runInBatchGate(execute);
}

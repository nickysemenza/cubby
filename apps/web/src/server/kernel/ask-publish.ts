import { AsyncLocalStorage } from "node:async_hooks";

import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import { FIELDS_SCOPE, recordScopeKey } from "@cubby/schemas/kernel/capability";
import {
  askState,
  kernelJson,
  kernelWaitCause,
  MACHINERY_RESPONSE_BYTES,
} from "@cubby/schemas/kernel/machinery";
import type { DecisionActorKind } from "@cubby/schemas/kernel/stage";
import { runStatus, type RunInput } from "@cubby/schemas/run-fields";
import { createLogger } from "@cubby/worker-tracing";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { createConcurrencyLimiter } from "~/lib/concurrency-limiter";
import type { UnparsedError } from "~/lib/error-utils";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { answer } from "~/server/db/kernel-schema";
import {
  repositoryAfterCommit,
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import {
  hostedTurnRetiringSql,
  PURCHASE_AGENT_TURN_FEATURE,
} from "~/server/domains/run/repo/hosted-turn-predicates";
import { findPgError, isHouseholdGateRefusal } from "~/server/errors/db-errors";
import {
  askFeatureIn,
  askRecoveryPolicies,
  askRunFinished,
  askRunOwnerMode,
  askRunPaused,
  settledWithoutAnswer,
  settledWithoutAnswerSql,
  terminalAskError,
} from "~/server/kernel/ask-rejection";
import { classifyWorkFailure } from "~/server/kernel/failure";
import {
  askRoutineSql,
  backoffInterval,
  memberRunIdSql,
  PASS_MEMBER_KEY,
} from "~/server/kernel/pass-timing";
import { loadProductionKernel } from "~/server/kernel/production-loader";
import { quietHoursWaitCause } from "~/server/kernel/quiet-hours";
import { isoText } from "~/server/kernel/sql-time";
import {
  HostedAnswerPublicationWait,
  WorkDeferredError,
  WorkEvidenceObsoleteError,
  WorkRetryableError,
} from "~/server/kernel/work-errors";
import { claimWork } from "~/server/kernel/work-state";
import { retryDoCall } from "~/server/lib/do-retry";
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
  buildRunActorInput,
  startOrResumeRunActor,
  toRunActorTrigger,
} from "~/server/workflows/runs/run-actor";

import {
  publishUnknownAsks,
  requestAskRetryPublication,
  withdrawUnknownAsks,
} from "./ask-retry-publication";
import {
  CLAIM_LEASE_MS,
  ClaimLapsedError,
  rawError,
  RUNNER_ASK_EXECUTOR,
  runnerAskKinds,
  settleFailure,
  type ClaimedAsk,
} from "./claim";
import type {
  AskKind,
  IncludedAskRoute,
  Json,
  Produced,
  ScopeRef,
} from "./define";
import { markDirty } from "./dirty";
import {
  answerRequestColumns,
  askEnvelope,
  inputHashOf,
  type AskEnvelope,
} from "./envelope";
import {
  anyGateHeld,
  enterHouseholdGate,
  HouseholdWriteBusyError,
  type GateLane,
  type WriteMode,
} from "./gate";
import { answerKey, ASK_OUTCOME_FIELD, type AskOutcome } from "./keys";
import { rejectsContent } from "./produce-ledger";
import { KernelContractError } from "./reads";
import { askGateLane, type KernelRegistry } from "./registry";
import {
  ASK,
  noCostAskRoute,
  PASS_WAITER,
  RECORD_WAITER,
  RUN_WAITER,
} from "./vocab";
import { wakeAfterCommit, wakeAtDeadline } from "./wake";

export type AskQuery = Pick<
  RepositoryQueryClient,
  "execute" | "insert" | "select"
>;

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

export const IN_FLIGHT_WAIT_MS = 15_000;
export const RENEW_EVERY_MS = 20_000;

export const inFlight = (message: string, after = 0) =>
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

export const storedProduced = z.object({
  output: z.json(),
  model: z.string().nullable().optional(),
  tier: z.string().nullable().optional(),
  costMicros: z.number().nullable().optional(),
});

export async function readAnswerOutput(
  q: AskQuery,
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
export async function recordAnswerReceipts(
  q: AskQuery,
  askId: string,
  inputHash: string,
) {
  await q.execute(sql`UPDATE "AskScope" s SET receipt=jsonb_build_object(${"answer"}::text, jsonb_build_object(${"inputHash"}::text, a."inputHash"))
    FROM "Answer" a WHERE s."askId"=${askId}::uuid AND a."inputHash"=${inputHash} AND s.receipt IS NULL`);
}

export type AskRow = {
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
export const runnerOwned = (kind: AskKind, waiters: AskWaiters): boolean =>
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
export async function ensureAsk(
  q: AskQuery,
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

export function fileAsk(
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
export async function recordWaiters(
  q: AskQuery,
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
export async function retireHostedWaiters(
  q: AskQuery,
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
  await requestAskRetryPublication(tx, (await loadProductionKernel()).registry);
  return "waiting";
}

/**
 * Wake Run actors and machinery passes waiting on an Ask as soon as it settles.
 * A member's settlement promotes them so routine work replays immediately.
 */
export async function wakeWaitingRunActorsAndPasses(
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
export async function waitingScopes(
  q: AskQuery,
  askId: string | readonly string[],
): Promise<ScopeRef[]> {
  const result = await q.execute<{ kind: string; key: string }>(sql`
    SELECT "scopeKind" AS kind, "scopeKey" AS key FROM "AskScope"
    WHERE "askId" = ANY(${uuidArrayParam(typeof askId === "string" ? [askId] : askId)}) AND "cancelledAt" IS NULL AND "scopeKind" <> ${RUN_WAITER}`);
  return result.rows;
}

/** Refusals from gate admission, before starting Answer publication. */
const gateRefusals = new WeakSet<object>();
export const gateRefused = (error: unknown) =>
  error instanceof Object && gateRefusals.has(error);

export async function commitAnswer(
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
    if (!held.rows.length) {
      // If another claim or expiry already published the immutable Answer for
      // this non-cancelled Ask, adopt the committed Answer without mutating Ask.
      const existing = await q.execute<{ answered: boolean }>(sql`
        SELECT (state = ${ASK.answered} AND "cancelledAt" IS NULL) AS answered
        FROM "Ask" WHERE id = ${ask.id}::uuid`);
      if (existing.rows[0]?.answered) {
        const committed = await readAnswerOutput(q, ask.inputHash);
        if (committed !== undefined) return { output: committed };
      }
      return null;
    }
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
        // A record waiter, else the `fields` scope (keyed `entity:id`) whose
        // field, description or summary Answer readers find by record.
        recordKey: sql`(SELECT "scopeKey" FROM "AskScope"
          WHERE "askId" = ${ask.id}::uuid AND "scopeKind" IN (${RECORD_WAITER}, ${FIELDS_SCOPE})
          ORDER BY "scopeKind" = ${RECORD_WAITER} DESC, "scopeKey" LIMIT 1)`,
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

/**
 * Retry only gate admission while the host still holds the immutable answer.
 * Late publication remains fenced by the Ask's identity and cancellation.
 */
export async function publishAnswer(
  db: Database,
  registry: KernelRegistry,
  kind: AskKind,
  ask: { id: string; inputHash: string; token: string },
  produced: Produced<unknown>,
  runId: string | null,
  mode: WriteMode,
): Promise<Json> {
  const deadline = Date.now() + HOSTED_PUBLISH_BUDGET_MS;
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
        ask.token,
        true,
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
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (Date.now() >= deadline) throw error;
    }
  }
}

/** Keep a transmitted Ask fenced and schedule the expiry owner's next read. */
export async function deferAnswerRecovery(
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

/**
 * A malformed answer is a terminal publication fault. A database outage
 * leaves the receipt for the ordinary claim-expiry recovery.
 */
export function invalidAnswerPublication(error: UnparsedError): boolean {
  const { kind } = classifyWorkFailure(error, { publication: true });
  return kind === "failed" || kind === "isolated";
}

/**
 * An unsent replacement still owes the pin of its earlier ambiguous send.
 * An explicit retry keeps its Decision receipt.
 */
export const retryRouteAfterRefusal = sql`CASE WHEN "includedRoute" IS NOT NULL AND
  (attempts > 0 OR EXISTS (SELECT 1 FROM "Decision" d WHERE d.subject = 'ask:' || "Ask"."inputHash"
    AND d.slot = ${ASK_OUTCOME_FIELD} AND d.value = '"retry"'::jsonb)) THEN "includedRoute" END`;

/**
 * A returned ambiguous result and an expired transport claim spend the same
 * attempt. Its recorded route pins the next send to that route. The winning
 * transition records each admitted retry.
 */
export async function settleUncertainSends(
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
export async function settleSent(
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

/** Serializes gate-taking settlements within one concurrent Ask batch so siblings never self-contend. */
const batchGateLimiter = new AsyncLocalStorage<{
  limiter: ReturnType<typeof createConcurrencyLimiter>;
  signal: AbortSignal;
}>();

export const runInBatchGate = <T>(fn: () => Promise<T>): Promise<T> => {
  const scope = batchGateLimiter.getStore();
  return scope ? scope.limiter.run(fn, scope.signal) : fn();
};

export const withBatchGateLimiter = <T>(fn: () => Promise<T>): Promise<T> =>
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

export const runInAskDbGate = <T>(fn: () => Promise<T>): Promise<T> => {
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

/** The replacement claim has not sent anything. Retire it and settle the original send as unknown. */
export async function settleUnavailableRoute(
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
  const kinds = registry ?? (await loadProductionKernel()).registry;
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

import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { kernelStage } from "@cubby/schemas/kernel/stage";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import type { RunProgressEvent } from "@cubby/schemas/run-fields";
import { type RunHealth, type RunWaitingOn } from "@cubby/schemas/run-health";
import { runStatusEnded } from "@cubby/schemas/run-work-progress";
import { sql, type SQL } from "drizzle-orm";

import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  askEligibleAt,
  passEligibleAt,
  passFreeAt,
  freeAt,
} from "~/server/kernel/pass-timing";
import { firstStartAtSql } from "~/server/kernel/quiet-hours";
import { isoText } from "~/server/kernel/sql-time";

import { runPassStalled } from "./run-execution";

/** Matches `RUN_WAITER` in `server/kernel/vocab.ts` without crossing the repository boundary. */
const RUN_WAITER = "run";

/** Only live waiter links authorize attribution of a shared Ask to a Run. */
export const runOwnsAsk = (runId: SQL) =>
  sql`EXISTS (SELECT FROM "AskScope" s WHERE s."askId"=a.id AND s."runId"=${runId} AND s."cancelledAt" IS NULL)`;
const runScopes = (
  runId: SQL,
) => sql`(SELECT ${RUN_WAITER}::text AS kind,(${runId})::text AS key
  UNION SELECT s."scopeKind",s."scopeKey" FROM "AskScope" s WHERE s."runId"=${runId} AND s."cancelledAt" IS NULL) owned
  JOIN "ScopeDirty" d ON (d."scopeKind",d."scopeKey")=(owned.kind,owned.key)`;

/** Combine timers and parked conditions, including work admitted before typed quiet-hour holds. */
export const runWaitSql = (id: SQL) => sql`
  SELECT cause, ${isoText(sql`nullif(at,'infinity'::timestamp)`)} AS until, label AS detail FROM (
    SELECT name AS label, "waitCause", "availableAt" AS free, ${passEligibleAt(sql`p`)} AS at FROM "Pass" p
      WHERE p."runId"=${id} AND p."claimToken" IS NULL AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND attempts < "maxAttempts"
    UNION ALL SELECT feature, "waitCause", "availableAt", ${askEligibleAt(sql`a`)} FROM "Ask" a
      WHERE ${runOwnsAsk(id)} AND a."claimToken" IS NULL AND a.state=${askState.enum.queued} AND a."cancelledAt" IS NULL AND attempts < "maxAttempts"
    UNION ALL SELECT "scopeKind", "waitCause", "availableAt", ${firstStartAtSql(freeAt(sql`d`), sql`d."admittedAt" IS NULL`)} FROM ${runScopes(id)}
      WHERE d."claimToken" IS NULL
  ) timers CROSS JOIN LATERAL (SELECT CASE WHEN at > free THEN ${kernelWaitCause.enum.quiet_hours} ELSE coalesce(nullif("waitCause",${kernelWaitCause.enum.quiet_hours}), CASE WHEN at>now() THEN ${"timer"}::text END) END AS cause) effective
  WHERE cause IS NOT NULL AND (at > now() OR free='infinity'::timestamp)
  ORDER BY (cause IN (${kernelWaitCause.enum.in_flight}, ${"timer"}::text)), at NULLS LAST, label LIMIT 1`;

type PassDebug = RunHealth["debug"]["passes"][number];
type WorkOperation = {
  kind: string;
  state: string;
  startedAt: Date;
  completedAt: Date | null;
};
export async function readRunHealthRows(
  db: RepositoryQueryInput,
  runId: string,
  now: Date,
) {
  const q = repositoryQueries(db);
  const id = sql`${runId}::uuid`;
  const [passes, facts, asks] = await Promise.all([
    q.execute<PassDebug>(sql`SELECT p.name,p.key,p.cursor,p."claimToken",${isoText(sql`p."claimDeadline"`)} AS "claimDeadline",
      ${isoText(passEligibleAt(sql`p`))} AS "availableAt",
      CASE WHEN p."doneAt" IS NOT NULL THEN ${kernelStage.enum.done}::text WHEN p."cancelledAt" IS NOT NULL THEN ${kernelStage.enum.ended}::text
        WHEN p."claimDeadline">now() THEN ${kernelStage.enum.working}::text WHEN attempts >= "maxAttempts" THEN ${kernelStage.enum.stuck}::text ELSE ${kernelStage.enum.waiting}::text END AS stage,
      CASE WHEN ${passEligibleAt(sql`p`)} > ${passFreeAt(sql`p`)} THEN ${kernelWaitCause.enum.quiet_hours} ELSE nullif(p."waitCause",${kernelWaitCause.enum.quiet_hours}) END AS "waitCause",
      attempts,"maxAttempts","durationHistory","lastError" FROM "Pass" p WHERE p."runId"=${id} ORDER BY p.name,p.key`),
    q.execute<{ waitingOn: RunWaitingOn | null; stallReason: string | null }>(
      sql`SELECT (SELECT row_to_json(w) FROM (${runWaitSql(id)}) w) AS "waitingOn", ${runPassStalled(id, now).reason} AS "stallReason"`,
    ),
    q.execute<{
      executor: string | null;
      deadline: string | null;
      expired: boolean;
      exhausted: boolean;
      needsDecision: boolean;
    }>(sql`SELECT executor,${isoText(sql`deadline`)} AS deadline, expired,exhausted,"needsDecision" FROM (SELECT executor,"claimDeadline" AS deadline,
      coalesce("claimDeadline"<=now(),false) AS expired, attempts >= "maxAttempts" AS exhausted, a.state=${askState.enum.unknown} AS "needsDecision" FROM "Ask" a
      WHERE ${runOwnsAsk(id)} AND a."cancelledAt" IS NULL AND a.state <> ${askState.enum.answered}
        AND ("claimToken" IS NOT NULL OR attempts >= "maxAttempts" OR a.state=${askState.enum.unknown})
      UNION ALL SELECT d."scopeKind",d."claimDeadline",coalesce(d."claimDeadline"<=now(),false),false,false FROM ${runScopes(id)} WHERE d."claimToken" IS NOT NULL) leases
      ORDER BY (deadline>now()) DESC NULLS LAST, "needsDecision" DESC, exhausted DESC, deadline DESC NULLS LAST LIMIT 1`),
  ]);
  return {
    passes: passes.rows,
    waitingOn: facts.rows[0]?.waitingOn ?? null,
    stallReason: facts.rows[0]?.stallReason ?? null,
    ask: asks.rows[0],
  };
}

function mergeExternalGateWait(
  waitingOn: RunWaitingOn | null,
  externalGate: ProviderGateState | null,
  nowMs: number,
): RunWaitingOn | null {
  if (!waitingOn || waitingOn.until || !externalGate?.blockedUntil) {
    return waitingOn;
  }
  if (Date.parse(externalGate.blockedUntil) <= nowMs) return waitingOn;
  return {
    ...waitingOn,
    until: externalGate.blockedUntil,
    detail: externalGate.lastErrorDetail ?? waitingOn.detail,
  };
}

export function buildRunHealth(
  rows: Awaited<ReturnType<typeof readRunHealthRows>>,
  input: {
    status: string;
    failureCode: string | null;
    heartbeat: Date | null;
    progress: RunProgressEvent[];
    endedAt: Date | null;
    now: Date;
    lastTool: WorkOperation | undefined;
    cost: RunHealth["cost"];
    lastWatchdogNudgeAt: string | null;
    externalGate?: ProviderGateState | null;
  },
): RunHealth {
  const { passes, ask } = rows;
  const active = passes.filter(
    (p) => p.stage !== "ended" && p.stage !== "done",
  );
  const actualLease = runLease(active, ask, input.now);
  const funding =
    input.failureCode === "execution_limit" &&
    ["paused_auth", "needs_review"].includes(input.status);
  const externalGate = input.externalGate ?? null;
  const waitingOn = mergeExternalGateWait(
    funding
      ? { cause: "funding", until: null, detail: "Waiting for AI funding" }
      : rows.waitingOn,
    externalGate,
    input.now.getTime(),
  );
  const stallReason =
    (actualLease && !actualLease.expired) || waitingOn
      ? null
      : (rows.stallReason ??
        (active.some((p) => p.stage === "stuck")
          ? "Pass attempts exhausted"
          : ask?.exhausted
            ? "Ask attempts exhausted"
            : null));
  const verdict = healthVerdict({
    funding,
    status: input.status,
    ended: !!input.endedAt,
    needsDecision:
      !!ask?.needsDecision || !!input.progress.at(-1)?.awaitingApproval,
    working: !!actualLease && !actualLease.expired,
    waitingOn,
    stallReason,
  });
  const phases = runPhases(
    input.progress,
    input.endedAt,
    passes,
    verdict,
    kernelWaitCause.safeParse(waitingOn?.cause).data ?? null,
  );
  const at = Math.max(
    ...phases.map((p) => Date.parse(p.endedAt ?? p.startedAt)),
    input.lastTool?.completedAt?.getTime() ?? 0,
  );
  const age = (ms: number) =>
    Math.max(0, Math.floor((input.now.getTime() - ms) / 1000));
  const tool = input.lastTool;
  const ended = verdict === "ended" || (!!input.endedAt && !funding);
  const nextWakeAt =
    ended || (verdict === "held" && !waitingOn?.until) || verdict === "stalled"
      ? null
      : (waitingOn?.until ??
        (actualLease && !actualLease.expired
          ? actualLease.deadline
          : (active
              .filter((p) => p.stage === "waiting")
              .map((p) => p.availableAt)
              .filter((at): at is string => !!at)
              .sort()[0] ?? null)));
  return {
    verdict,
    waitingOn: ended ? null : waitingOn,
    heartbeatAgeS: input.heartbeat ? age(input.heartbeat.getTime()) : null,
    lastProgressAgeS: at ? age(at) : null,
    lease: actualLease,
    nextWakeAt,
    wakeSource: nextWakeAt
      ? waitingOn?.cause === "quiet_hours"
        ? "cron"
        : actualLease && !actualLease.expired
          ? "continuation"
          : "queue"
      : null,
    lastTool: tool
      ? {
          name: tool.kind,
          outcome: tool.state,
          at: tool.startedAt.toISOString(),
          durationMs: tool.completedAt
            ? Math.max(0, tool.completedAt.getTime() - tool.startedAt.getTime())
            : null,
        }
      : null,
    cost: input.cost,
    phases,
    stallReason: verdict === "stalled" ? stallReason : null,
    lastWatchdogNudgeAt: input.lastWatchdogNudgeAt,
    externalGate: ended ? null : externalGate,
    debug: { passes },
  };
}

function healthVerdict(facts: {
  funding: boolean;
  status: string;
  ended: boolean;
  needsDecision: boolean;
  working: boolean;
  waitingOn: RunWaitingOn | null;
  stallReason: string | null;
}): RunHealth["verdict"] {
  if (facts.funding) return "held";
  if (facts.status === "needs_review" || (!facts.ended && facts.needsDecision))
    return "needs_you";
  if (facts.ended || runStatusEnded(facts.status)) return "ended";
  if (facts.status.startsWith("paused")) return "held";
  if (facts.working) return "progressing";
  if (facts.waitingOn) return facts.waitingOn.until ? "waiting" : "held";
  return facts.stallReason ? "stalled" : "progressing";
}

function runLease(
  active: PassDebug[],
  ask: Awaited<ReturnType<typeof readRunHealthRows>>["ask"],
  now: Date,
) {
  const claimed = active
    .filter((p) => p.claimToken && p.claimDeadline)
    .sort((a, b) =>
      (b.claimDeadline ?? "").localeCompare(a.claimDeadline ?? ""),
    )[0];
  const lease = claimed?.claimDeadline
    ? {
        executor: claimed.name,
        deadline: claimed.claimDeadline,
        expired: Date.parse(claimed.claimDeadline) <= now.getTime(),
      }
    : null;
  return ask?.deadline && (!lease || lease.expired)
    ? { executor: ask.executor, deadline: ask.deadline, expired: ask.expired }
    : lease;
}

function runPhases(
  progress: RunProgressEvent[],
  endedAtDate: Date | null,
  passes: PassDebug[],
  verdict: RunHealth["verdict"],
  waitCause: PassDebug["waitCause"],
) {
  const phases: RunHealth["phases"] = progress.map((event, index) => {
    const endedAt =
      progress[index + 1]?.createdAt ?? endedAtDate?.toISOString() ?? null;
    return {
      phase: event.phase,
      label: event.currentItem ?? event.phase,
      startedAt: event.createdAt,
      endedAt,
      durationMs: endedAt
        ? Math.max(0, Date.parse(endedAt) - Date.parse(event.createdAt))
        : null,
      state: endedAt ? "ended" : verdict,
      waitCause: endedAt ? null : waitCause,
    };
  });
  for (const pass of passes)
    for (const sample of pass.durationHistory)
      phases.push({
        phase: pass.name,
        label: pass.name,
        startedAt: new Date(Date.parse(sample.at) - sample.ms).toISOString(),
        endedAt: sample.at,
        durationMs: sample.ms,
        state: "ended",
        waitCause: null,
      });
  phases.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  return phases;
}

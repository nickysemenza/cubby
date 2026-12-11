import type { ActorContext } from "@cubby/schemas/context";
import { problemQuery } from "@cubby/schemas/entity-definitions/problems/problem-registry";
import type { ProblemKey } from "@cubby/schemas/problems";
import { runStatus } from "@cubby/schemas/run-fields";
import {
  workDiagnostics,
  type WorkStatus,
  type workRetryTarget,
} from "@cubby/schemas/work-status";
import { scrubErrorMessage } from "@cubby/worker-tracing/scrub-error-message";
import { sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { workRunVisibleTo } from "~/server/domains/run/repo/work-owners";
import { loadWorkDiagnosticFacts } from "~/server/domains/work/repo/work-diagnostic-facts";
import { isStatementTimeout } from "~/server/errors/db-errors";
import { countReferentialLivenessViolations } from "~/server/generic/problems/repo/detectors-integrity";
import {
  clearCronProviderGate,
  getCronGateStub,
  readCronGateStatus,
} from "~/server/machinery/cron-gate/client";
import type { CronGateStatus } from "~/server/machinery/cron-gate/rpc";

type StuckGroup = WorkStatus["stuckGroups"][number];
type Failure = z.infer<typeof workDiagnostics>["failures"][number];

const PROVIDER_KIND = "provider:";
const STUCK_RUN_WINDOW = "7 days";
const BEHIND_MS = 5 * 60_000;
const ERROR_TEXT_MAX_CHARS = 16 * 1024;

/** A `timestamp` as ISO text with `Z`; raw driver strings carry no zone. */
const isoText = (expression: SQL): SQL =>
  sql`to_char(${expression}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** Credentials are scrubbed before the diagnostic length cap. */
const errorText = (raw: string | null | undefined) =>
  raw ? scrubErrorMessage(raw).slice(0, ERROR_TEXT_MAX_CHARS) : null;

/**
 * A failed or auth-paused Run is Stuck until a retry successor carries it or a
 * later Run of the same purpose for the same owner completes. Funding stops
 * (`execution_limit`) resume on their own and member cancellations are done.
 */
const stuckRunWhere = (
  now: Date,
) => sql`${notDeleted("r")} AND r."retiredAt" IS NULL
  AND r.status IN (${runStatus.enum.failed}, ${runStatus.enum.dispatch_failed}, ${runStatus.enum.paused_auth})
  AND r."failureCode" IS DISTINCT FROM 'user_cancelled'
  AND r."failureCode" IS DISTINCT FROM 'execution_limit'
  AND r."updatedAt" >= ${now.toISOString()}::timestamp - ${STUCK_RUN_WINDOW}::interval
  AND NOT EXISTS (
    SELECT 1 FROM "Run" later
    WHERE ${notDeleted("later")} AND later."predecessorRunId" = r.id
  )
  AND NOT (r."ledgerPartyId" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "Run" later
    WHERE ${notDeleted("later")}
      AND later.purpose = r.purpose
      AND later."ledgerPartyId" = r."ledgerPartyId"
      AND later.status = ${runStatus.enum.completed}
      AND later."createdAt" > r."createdAt"
  ))
  AND NOT (r."ledgerPartyId" IS NULL AND EXISTS (
    SELECT 1 FROM "Run" later
    WHERE ${notDeleted("later")}
      AND later.purpose = r.purpose
      AND later."ledgerPartyId" IS NULL
      AND later.status = ${runStatus.enum.completed}
      AND later."createdAt" > r."createdAt"
  ))`;

async function readCronGate(): Promise<CronGateStatus | null> {
  try {
    return await readCronGateStatus(getCronGateStub());
  } catch {
    return null;
  }
}

function blockedGates(gate: CronGateStatus | null, nowMs: number) {
  return (gate?.gates ?? []).filter(
    (entry) =>
      entry.status !== "open" &&
      entry.blockedUntilMs !== null &&
      entry.blockedUntilMs > nowMs,
  );
}

function stuckGroupsOf(
  runGroups: readonly { purpose: string; count: number }[],
  gate: CronGateStatus | null,
  nowMs: number,
): StuckGroup[] {
  return [
    ...runGroups.map(({ purpose, count }): StuckGroup => ({
      type: "pass",
      kind: purpose,
      reason: "attempt_limit",
      count,
    })),
    ...blockedGates(gate, nowMs).map((entry): StuckGroup => ({
      type: "pass",
      kind: `${PROVIDER_KIND}${entry.provider}`,
      reason: "attempt_limit_retrying",
      count: 1,
    })),
  ];
}

const byGroupKey = (a: StuckGroup, b: StuckGroup) =>
  a.type.localeCompare(b.type) ||
  a.kind.localeCompare(b.kind) ||
  a.reason.localeCompare(b.reason);

function lastFinished(
  runFinishedAt: string | null,
  gate: CronGateStatus | null,
): string | null {
  const candidates = [
    runFinishedAt ? Date.parse(runFinishedAt) : null,
    ...(gate?.jobs ?? []).map((job) =>
      job.lastStatus === "ok" ? job.lastFinishedAtMs : null,
    ),
  ].filter((ms): ms is number => ms !== null && Number.isFinite(ms));
  return candidates.length
    ? new Date(Math.max(...candidates)).toISOString()
    : null;
}

/**
 * Hard data-integrity invariants whose standing findings count as Stuck. The
 * hourly Work diagnostics publication already counts these three.
 */
const PUBLISHED_INTEGRITY = [
  "cancellationConservationViolations",
  "duplicateSettledMoney",
] as const satisfies readonly ProblemKey[];
/** Referential liveness is not published, so it is counted live within this budget. */
const LIVE_INTEGRITY_BUDGET_MS = 1_000;

const integrityKind = (key: ProblemKey) => {
  const source = problemQuery(key)?.source;
  return source?.kind === "derived" ? source.diagnostic : key;
};

/**
 * Null when the count overran its budget; Stuck then omits it rather than
 * wait. The prior timeout is restored so a caller's enclosing transaction
 * never inherits the budget.
 */
async function countLiveReferences(db: Database): Promise<number | null> {
  const timeout = (value: string) =>
    sql`SELECT set_config('statement_timeout', ${value}, true)`;
  try {
    return await withTransactionDatabase(
      db,
      async (tx) => {
        const q = repositoryQueries(tx);
        const [prior] = (
          await q.execute<{ timeout: string }>(
            sql`SELECT current_setting('statement_timeout') AS timeout`,
          )
        ).rows;
        await q.execute(timeout(String(LIVE_INTEGRITY_BUDGET_MS)));
        const count = await countReferentialLivenessViolations(tx);
        await q.execute(timeout(prior?.timeout ?? "0"));
        return count;
      },
      { accessMode: "read only" },
    );
  } catch (error) {
    if (isStatementTimeout(error)) return null;
    throw error;
  }
}

/** One Stuck group per integrity invariant with standing findings. */
async function readIntegrityGroups(db: Database): Promise<StuckGroup[]> {
  const [published, references] = await Promise.all([
    loadWorkDiagnosticFacts(db),
    countLiveReferences(db),
  ]);
  const counts: (readonly [ProblemKey, number | null | undefined])[] = [
    ...PUBLISHED_INTEGRITY.map(
      (key) => [key, published?.counts?.[key]] as const,
    ),
    ["referentialLivenessViolations", references],
  ];
  return counts.flatMap(([key, count]) =>
    count
      ? [
          {
            type: "integrity" as const,
            kind: integrityKind(key),
            reason: "integrity_violation" as const,
            count,
          },
        ]
      : [],
  );
}

/** Household totals contain aggregate metadata only, including for private or unlinked work. */
export async function readKernelHealth(db: Database, now: Date) {
  const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const routineOpen = !quietHoursEnd(minute);
  const behindCutoff = new Date(minute.getTime() - BEHIND_MS).toISOString();
  const [aggregate, gate] = await Promise.all([
    repositoryQueries(db).execute<{
      runGroups: { purpose: string; count: number }[];
      lastFinishedAt: string | null;
      behind: boolean;
    }>(sql`SELECT
      coalesce((SELECT jsonb_agg(jsonb_build_object('purpose', purpose, 'count', count) ORDER BY purpose)
        FROM (SELECT r.purpose, count(*)::int AS count FROM "Run" r WHERE ${stuckRunWhere(now)} GROUP BY r.purpose) g), '[]'::jsonb) AS "runGroups",
      (SELECT ${isoText(sql`max("endedAt")`)} FROM "Run" r WHERE ${notDeleted("r")} AND r.status = ${runStatus.enum.completed}) AS "lastFinishedAt",
      EXISTS (SELECT 1 FROM "Run" r WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
        AND r.status = ${runStatus.enum.running} AND (NOT r.routine OR ${routineOpen})
        AND coalesce(r."heartbeatAt", r."updatedAt") <= ${behindCutoff}::timestamp) AS behind`),
    readCronGate(),
  ]);
  const row = aggregate.rows[0];
  if (!row) throw new Error("Missing kernel health aggregate");
  const stuckGroups = stuckGroupsOf(row.runGroups, gate, now.getTime()).sort(
    byGroupKey,
  );
  return {
    readAt: now.toISOString(),
    lastFinishedAt: lastFinished(row.lastFinishedAt, gate),
    stuckGroups,
    behind: row.behind,
    stuckCount: stuckGroups.reduce((total, group) => total + group.count, 0),
  };
}

/** Stuck work diagnostics: failed Runs and blocked provider gates. */
export async function readKernelDiagnostics(
  db: Database,
  viewer: ActorContext,
) {
  const now = new Date();
  const nowMs = now.getTime();
  const q = repositoryQueries(db);
  const [groups, failures, finished, gate, integrity] = await Promise.all([
    q.execute<{ purpose: string; count: number }>(sql`
      SELECT r.purpose, count(*)::int AS count FROM "Run" r
      WHERE ${stuckRunWhere(now)} GROUP BY r.purpose`),
    q.execute<{
      shortcode: string;
      purpose: string;
      status: string;
      error: string | null;
      at: string;
    }>(sql`
      SELECT r.shortcode, r.purpose, r.status,
        coalesce(r."dispatchError", r."failureCode") AS error, ${isoText(sql`r."updatedAt"`)} AS at
      FROM "Run" r
      WHERE ${stuckRunWhere(now)} AND ${workRunVisibleTo(sql`r`, viewer.userId)}
      ORDER BY r."updatedAt" LIMIT 100`),
    q.execute<{ at: string | null }>(sql`
      SELECT ${isoText(sql`max("endedAt")`)} AS at FROM "Run" r
      WHERE ${notDeleted("r")} AND r.status = ${runStatus.enum.completed}`),
    readCronGate(),
    readIntegrityGroups(db),
  ]);

  const runFailures = failures.rows.map((row): Failure => ({
    target: { type: "pass", kind: row.purpose, key: row.shortcode },
    kind: row.purpose,
    reason: "attempt_limit",
    record: { entity: "run", id: row.shortcode },
    label: `${row.purpose.replaceAll("_", " ")} run`,
    unknown: false,
    failureClass: null,
    error:
      errorText(row.error) ??
      (row.status === runStatus.enum.paused_auth
        ? "Authorization required"
        : "Run failed"),
    at: row.at,
  }));
  const gateFailures = blockedGates(gate, nowMs).map((entry): Failure => ({
    target: {
      type: "pass",
      kind: `${PROVIDER_KIND}${entry.provider}`,
      key: entry.provider,
    },
    kind: `${PROVIDER_KIND}${entry.provider}`,
    reason: "attempt_limit_retrying",
    record: null,
    label: `${entry.provider} provider`,
    unknown: false,
    failureClass: null,
    error:
      entry.status === "funding"
        ? `Waiting for AI funding until ${new Date(entry.blockedUntilMs ?? nowMs).toISOString()}`
        : `Rate limited (streak ${entry.streak}) until ${new Date(entry.blockedUntilMs ?? nowMs).toISOString()}`,
    at: new Date(entry.updatedAtMs).toISOString(),
  }));

  return workDiagnostics.parse({
    groups: [...stuckGroupsOf(groups.rows, gate, nowMs), ...integrity].sort(
      byGroupKey,
    ),
    writeGate: {
      observedAt: now.toISOString(),
      waiting: 0,
      longestCurrentWaitMs: null,
      holderTransactionAgeMs: null,
      refusalCount: null,
      retainedRefusalCount: 0,
    },
    lastFinishedAt: lastFinished(finished.rows[0]?.at ?? null, gate),
    failures: [...runFailures, ...gateFailures]
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .slice(0, 100),
    retainedWriteFailures: [],
  });
}

/**
 * A member retry clears a blocked provider gate so its next call is admitted.
 * Failed Runs retry through the Run's own retry action, and Asks no longer exist.
 */
export async function retryKernelWork(
  _db: Database,
  target: z.infer<typeof workRetryTarget>,
  _actor: ActorContext,
): Promise<{ retried: boolean }> {
  if (target.type !== "pass" || !target.kind.startsWith(PROVIDER_KIND)) {
    return { retried: false };
  }
  const stub = getCronGateStub();
  const gate = await readCronGateStatus(stub);
  const blocked = blockedGates(gate, Date.now()).some(
    (entry) => entry.provider === target.key,
  );
  if (!blocked) return { retried: false };
  await clearCronProviderGate(stub, target.key);
  return { retried: true };
}

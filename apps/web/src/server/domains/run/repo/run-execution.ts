import type {
  WorkWaitingOnReason,
  RunWaitGroup,
} from "@cubby/schemas/execution";
/**
 * A Run's execution as the kernel's `run.execute` Pass (ADR 0029 section 7):
 * one Pass row per step-ledger or AI-work Run, keyed by the Run's id. These
 * reads expose that row to Run surfaces (status, wait, progress); the Pass
 * itself is declared in `workflows/runs/run-pass.ts`. Mail discovery still
 * uses the same Pass claim and retains its provider-page checkpoint.
 */
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { importOperationStatusOut } from "@cubby/schemas/purchase-import";
import {
  isExecutedRunPurpose,
  runPurpose,
  runStatus,
  type ExecutedRunPurpose,
  type RunPurpose,
} from "@cubby/schemas/run-fields";
import { QUIET_HOURS_END } from "@cubby/shared/client-constants";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  householdDateTime,
  householdLocalDate,
  quietHoursEnd,
} from "~/lib/household-date";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import {
  memberRunForPassSql,
  passFreeAt,
  passEligibleAt,
  passRoutineSql,
  runOwnedPassRoutineSql,
} from "~/server/kernel/pass-timing";

export const PREPARED_IMPORT_WAIT = "Prepared, waiting to commit";

/** The durable prepare receipt stays available through an unstarted or refused commit. */
export const preparedImportWaitingSql = (owner: {
  id: SQL;
  purpose: SQL;
  status: SQL;
}) =>
  sql<boolean>`(${owner.status} = ${runStatus.enum.running} AND ${owner.purpose} = ${runPurpose.enum.file_import}
    AND EXISTS (SELECT 1 FROM "RunOperation" o WHERE o."runId" = ${owner.id}
      AND o.kind = 'prepare_purchase_import' AND o.state = ${importOperationStatusOut.shape.state.enum.completed})
    AND NOT EXISTS (SELECT 1 FROM "RunOperation" o WHERE o."runId" = ${owner.id} AND o.kind = 'commit_purchase_import'))`;

export const RUN_EXECUTE_PASS = "run.execute";
const RUN_PASSES = [RUN_EXECUTE_PASS, "purchase.dispatch"] as const;

/** Executed kinds the `run.execute` Pass runs: the step ledger and AI work. */
export type PassRunPurpose = ExecutedRunPurpose;
export const isPassRunPurpose = (
  purpose: RunPurpose | string,
): purpose is PassRunPurpose => isExecutedRunPurpose(purpose);

export { runWorkClass } from "@cubby/schemas/run-fields";

/** A Run's own member request or a member's promotion of one of its Passes. */
export const runPassMemberRequestedSql = (
  runId: SQL,
  passes: readonly (typeof RUN_PASSES)[number][] = RUN_PASSES,
): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM "Pass" p
  WHERE p.name = ANY(${textArrayParam(passes)}) AND p.key = ${runId}
    AND NOT ${runOwnedPassRoutineSql(sql`p`)}
)`;

/** Work the Run starts inherits a member request; a paid grant is never inherited. */
export async function runPassMemberRequested(
  db: RepositoryQueryInput,
  runId: string,
  pass: (typeof RUN_PASSES)[number] = RUN_EXECUTE_PASS,
): Promise<boolean> {
  const result = await repositoryQueries(db).execute<{ member: boolean }>(
    sql`SELECT ${runPassMemberRequestedSql(sql`${runId}`, [pass])} AS member`,
  );
  return result.rows[0]?.member ?? false;
}

/** The Pass cursor: which Run, of which kind, under which execution generation. */
export const runPassCursor = z.object({
  runId: z.uuid(),
  purpose: z.string(),
  generation: z.number().int().positive(),
  page: z.json().optional(),
  answerWait: z.object({ pending: z.number(), seconds: z.number() }).optional(),
});
export type RunPassCursor = z.infer<typeof runPassCursor>;

/** Where a Run's Pass stands; `null` when the Run has no Pass row. */
export type RunPassState = {
  name: string;
  runId: string;
  generation: number | null;
  /** `working` while a claim is live; `stuck` once attempts are spent. */
  state: "due" | "waiting" | "working" | "done" | "cancelled" | "stuck";
  availableAt: Date | null;
  waitCause: string | null;
  attempts: number;
  maxAttempts: number;
  transientFailures: number;
  lastError: string | null;
  claimDeadline: Date | null;
  updatedAt: Date;
  medianPageMs: number | null;
};

type PassRow = {
  name: string;
  runId: string;
  cursor: unknown;
  availableAt: string | null;
  waitCause: string | null;
  attempts: number;
  maxAttempts: number;
  transientFailures: number;
  lastError: string | null;
  claimDeadline: string | null;
  updatedAt: string;
  medianPageMs: number | null;
  done: boolean;
  cancelled: boolean;
  working: boolean;
  due: boolean;
};

const iso = (column: string) =>
  sql.raw(`to_char("${column}", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

/** The `run.execute` Pass rows of `runIds`, keyed by Run id. */
export async function readRunPasses(
  db: RepositoryQueryInput,
  runIds: readonly string[],
): Promise<Map<string, RunPassState>> {
  if (!runIds.length) return new Map();
  const result = await repositoryQueries(db).execute<PassRow>(sql`
    WITH selected AS MATERIALIZED (
      SELECT name, key, cursor, "availableAt", "waitCause", ${passEligibleAt(sql`"Pass"`)} AS "eligibleAt", ${passFreeAt(sql`"Pass"`)} AS "freeAt", attempts, "maxAttempts",
        "transientFailures", "lastError", "claimDeadline", "updatedAt", "doneAt",
        "cancelledAt", "claimToken"
      FROM "Pass"
      WHERE name = ANY(${textArrayParam(RUN_PASSES)}) AND key = ANY(${textArrayParam(runIds)})
    ), medians AS MATERIALIZED (
      SELECT history.name,
        CASE WHEN count(*) >= 3 THEN percentile_cont(0.5) WITHIN GROUP (ORDER BY (sample->>'ms')::float8) END AS "medianPageMs"
      FROM (SELECT DISTINCT name FROM selected) names
      JOIN "Pass" history USING (name)
      CROSS JOIN LATERAL jsonb_array_elements(history."durationHistory") sample
      WHERE (sample->>'at')::timestamptz > now() - interval '7 days'
      GROUP BY history.name
    )
    SELECT name, key AS "runId", cursor, ${iso("eligibleAt")} AS "availableAt", CASE WHEN "eligibleAt" > "freeAt" THEN ${"quiet_hours"} ELSE "waitCause" END AS "waitCause",
      attempts, "maxAttempts", "transientFailures", "lastError",
      "medianPageMs",
      CASE WHEN "claimDeadline" IS NULL THEN NULL ELSE ${iso("claimDeadline")} END AS "claimDeadline",
      ${iso("updatedAt")} AS "updatedAt",
      "doneAt" IS NOT NULL AS done, "cancelledAt" IS NOT NULL AS cancelled,
      ("claimToken" IS NOT NULL AND "claimDeadline" > now()) AS working,
      "eligibleAt" <= now() AS due
    FROM selected LEFT JOIN medians USING (name)`);
  return new Map(
    result.rows.map((row) => {
      const cursor = runPassCursor.safeParse(row.cursor).data;
      const state: RunPassState["state"] = row.done
        ? "done"
        : row.cancelled
          ? "cancelled"
          : row.working
            ? "working"
            : row.attempts >= row.maxAttempts
              ? "stuck"
              : row.due
                ? "due"
                : "waiting";
      return [
        row.runId,
        {
          name: row.name,
          runId: row.runId,
          generation: cursor?.generation ?? null,
          state,
          availableAt: row.availableAt ? new Date(row.availableAt) : null,
          waitCause: row.waitCause,
          attempts: row.attempts,
          maxAttempts: row.maxAttempts,
          transientFailures: row.transientFailures,
          lastError: row.lastError,
          claimDeadline: row.claimDeadline ? new Date(row.claimDeadline) : null,
          updatedAt: new Date(row.updatedAt),
          medianPageMs: row.medianPageMs,
        },
      ];
    }),
  );
}

export async function readRunPass(
  db: RepositoryQueryInput,
  runId: string,
): Promise<RunPassState | null> {
  return (await readRunPasses(db, [runId])).get(runId) ?? null;
}

/** SQL true while `runId`'s Pass is claimable or held: its execution is still owed. */
export const runPassOwed = (runId: SQL): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM "Pass" p WHERE p.name = ANY(${textArrayParam(RUN_PASSES)}) AND p.key = (${runId})::text
    AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND p.attempts < p."maxAttempts")`;

/** SQL true while `runId`'s Pass holds a live claim: its executor is mid-page. */
export const runPassWorking = (
  runId: SQL,
): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM "Pass" p WHERE p.name = ANY(${textArrayParam(RUN_PASSES)}) AND p.key = (${runId})::text
    AND p."claimToken" IS NOT NULL AND p."claimDeadline" > now()
    AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL)`;

/** Due and unclaimed for the grace period in which the Pass was eligible to run. */
export const runPassStalled = (
  runId: SQL,
  now: Date,
  stallMs: number,
): SQL<boolean> => {
  const cutoff = new Date(now.getTime() - stallMs);
  const p = sql`p`;
  const morning = householdDateTime(
    householdLocalDate(now),
    QUIET_HOURS_END * 60,
  );
  const automaticHadTime = !quietHoursEnd(now) && cutoff >= morning;
  const canStall = passFreeAt(p);
  return sql<boolean>`EXISTS (
    SELECT 1 FROM "Pass" p WHERE p.name = ANY(${textArrayParam(RUN_PASSES)}) AND p.key = (${runId})::text
      AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND p.attempts < p."maxAttempts"
      AND (${automaticHadTime} OR NOT ${passRoutineSql(p)}) AND ${canStall} <= ${cutoff.toISOString()}::timestamp)`;
};

const PASS_GROUP_REASON = {
  funding: "ai_funding_window",
  provider_capacity: "provider_capacity",
  in_flight: "dependency",
  stopped: "stopped",
  configuration: "configuration",
  rendition: "rendition",
  sweep_turn: "sweep_turn",
  quiet_hours: "quiet_hours",
  rate_limit: "rate_limit",
  device: "device",
} as const satisfies Record<string, RunWaitGroup["reason"]>;

/** The first cause name of a stored raw error (`describeErrorCauses` JSON). */
const errorClassOf = (raw: string | null) => {
  if (!raw) return null;
  try {
    const parsed = z
      .object({ causes: z.array(z.object({ name: z.string().optional() })) })
      .safeParse(JSON.parse(raw));
    return parsed.data?.causes[0]?.name ?? null;
  } catch {
    return null;
  }
};

/**
 * A Run's Pass as Run rollup facts: the waiting-on reason it counts under
 * and, while it waits, its wait group. Null once the Pass ended or stopped.
 */
export function runPassRollup(
  pass: RunPassState | undefined,
  position: { position: number; total: number } | undefined,
): {
  reason: WorkWaitingOnReason;
  group: RunWaitGroup | null;
  perMinute: number | null;
} | null {
  if (!pass) return null;
  if (pass.state === "working")
    return { reason: "leased", group: null, perMinute: null };
  if (pass.state !== "due" && pass.state !== "waiting") return null;
  if (!pass.availableAt && !pass.waitCause)
    return { reason: "paused", group: null, perMinute: null };
  const cause =
    // SAFETY: the `in` check narrows the stored cause to a declared key.
    pass.waitCause && pass.waitCause in PASS_GROUP_REASON
      ? PASS_GROUP_REASON[pass.waitCause as keyof typeof PASS_GROUP_REASON]
      : null;
  const reason: WorkWaitingOnReason =
    pass.state === "due"
      ? "due"
      : cause === "ai_funding_window"
        ? "waiting_funding"
        : "backing_off";
  return {
    reason,
    perMinute:
      pass.medianPageMs && pass.medianPageMs > 0
        ? 60_000 / pass.medianPageMs
        : null,
    group: {
      kind: pass.name,
      reason: cause ?? (pass.attempts > 0 ? "retry" : "turn"),
      mine: 1,
      position: pass.state === "due" ? (position?.position ?? null) : null,
      total: pass.state === "due" ? (position?.total ?? null) : null,
      nextAt: pass.availableAt,
      errorClass: errorClassOf(pass.lastError),
    },
  };
}

/** Each due Pass's place in the claim order (every pass name, by `availableAt`). */
export async function readDuePassPositions(
  db: RepositoryQueryInput,
  runIds: readonly string[],
): Promise<Map<string, { position: number; total: number }>> {
  if (!runIds.length) return new Map();
  const result = await repositoryQueries(db).execute<{
    key: string;
    position: number;
    total: number;
  }>(sql`
    SELECT ranked.key, ranked.position, ranked.total FROM (
      -- includes-deleted: priority follows the originating Run's member request.
      SELECT name, key, row_number() OVER (ORDER BY ${memberRunForPassSql(sql`"Pass"`)} DESC, "availableAt", "createdAt", name, key)::int AS position,
        count(*) OVER ()::int AS total
      FROM "Pass"
      WHERE "doneAt" IS NULL AND "cancelledAt" IS NULL AND ${passEligibleAt(sql`"Pass"`)} <= now()
        AND attempts < "maxAttempts" AND ("claimToken" IS NULL OR attempts + 1 < "maxAttempts")
    ) ranked
    WHERE ranked.name = ANY(${textArrayParam(RUN_PASSES)}) AND ranked.key = ANY(${textArrayParam(runIds)})`);
  return new Map(
    result.rows.map((row) => [
      row.key,
      { position: row.position, total: row.total },
    ]),
  );
}

/** A mail admission owner must still owe this exact Run generation. */
export const runHasLivePass = (input: {
  id: SQL;
  purpose: SQL;
  generation: SQL;
  requireAttempt?: boolean;
}): SQL<boolean> => sql<boolean>`EXISTS (
 SELECT 1 FROM "Pass" p WHERE p.name = ${RUN_EXECUTE_PASS} AND p.key = (${input.id})::text
 AND p.cursor->>'purpose' = ${input.purpose} AND p.cursor->>'generation' = (${input.generation})::text
 AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND p.attempts < p."maxAttempts"
 ${input.requireAttempt ? sql`AND ((p.cursor->>'generation')::int > 1 OR p.attempts > 0 OR p."claimToken" IS NOT NULL)` : sql``})`;

/** The frozen future funding deadline of a Run's kernel work, or all work when unscoped. */
export const fundingWaitUntilSql = (runId?: SQL): SQL => sql`least(
  (SELECT min(p."availableAt") FROM "Pass" p WHERE p."waitCause" = ${kernelWaitCause.enum.funding}
    AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND p."availableAt" > now()
    ${runId ? sql`AND p."runId" = ${runId}` : sql``}),
  (SELECT min(a."availableAt") FROM "Ask" a WHERE a.state = ${askState.enum.queued}
    AND a."waitCause" = ${kernelWaitCause.enum.funding} AND a."cancelledAt" IS NULL AND a."availableAt" > now()
    ${runId ? sql`AND EXISTS (SELECT 1 FROM "AskScope" s WHERE s."askId" = a.id AND s."runId" = ${runId})` : sql``})
)`;

/** Admission checks whether the Run's current executor still holds its Pass. */
export async function hasLiveRunPassClaim(
  db: RepositoryQueryInput,
  runId: string,
): Promise<boolean> {
  const result = await repositoryQueries(db).execute<{ held: boolean }>(
    sql`SELECT ${runPassWorking(sql`${runId}::uuid`)} AS held`,
  );
  return result.rows[0]?.held ?? false;
}

/** Hosted calls a Run still owes: not answered, not cancelled. */
const runHostedAsksSql = (a: SQL): SQL =>
  sql`${a}.hosted AND ${a}."cancelledAt" IS NULL AND ${a}.state <> ${askState.enum.answered}`;

/**
 * A finished Run (completed, failed or stopped for review) owes no more
 * execution: its hosted calls and its execution Passes are cancelled. It keeps
 * every other Pass, such as its Run summary, and shared scope Asks. A retry,
 * resume or paid run-now relaunches the execution Pass at a fresh dispatch
 * generation, whose hosted calls are new Asks. Scoped to one Run, it cancels
 * live claims too, which stop at their next renewal or fence. Unscoped, it
 * retires the work of every finished Run except live claims, skipping a Run
 * another transaction holds; returns how many rows it retired.
 */
export async function retireFinishedRunWork(
  db: RepositoryQueryInput,
  runId?: string,
): Promise<number> {
  const live = (t: SQL) =>
    runId ? sql`false` : sql`coalesce(${t}."claimDeadline" > now(), false)`;
  const result = await repositoryQueries(db).execute<{ retired: number }>(sql`
    WITH candidates AS (
      SELECT s."runId" AS id FROM "AskScope" s JOIN "Ask" a ON a.id = s."askId"
      WHERE ${runHostedAsksSql(sql`a`)} AND s."runId" IS NOT NULL
        ${runId ? sql`AND s."runId" = ${runId}::uuid` : sql``}
      UNION
      SELECT p."runId" FROM "Pass" p
      WHERE p.name = ANY(${textArrayParam(RUN_PASSES)}) AND p."doneAt" IS NULL
        AND p."cancelledAt" IS NULL AND p."runId" IS NOT NULL
        ${runId ? sql`AND p."runId" = ${runId}::uuid` : sql``}
    ), finished AS MATERIALIZED (
      -- includes-deleted: a deleted Run owes no execution either.
      SELECT r.id FROM "Run" r JOIN candidates c ON c.id = r.id
      WHERE r.status = ANY(${textArrayParam(FINISHED_RUN_STATUSES)})
      FOR SHARE OF r SKIP LOCKED
    ), asks AS (
      UPDATE "Ask" a SET "cancelledAt" = now(), "updatedAt" = now()
      WHERE ${runHostedAsksSql(sql`a`)} AND NOT ${live(sql`a`)}
        AND EXISTS (SELECT 1 FROM "AskScope" s JOIN finished f ON f.id = s."runId" WHERE s."askId" = a.id)
      RETURNING 1
    ), passes AS (
      UPDATE "Pass" p SET "cancelledAt" = now(), "updatedAt" = now()
      FROM finished f
      WHERE p."runId" = f.id AND p.name = ANY(${textArrayParam(RUN_PASSES)})
        AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND NOT ${live(sql`p`)}
      RETURNING 1
    )
    SELECT ((SELECT count(*) FROM asks) + (SELECT count(*) FROM passes))::int AS retired`);
  return result.rows[0]?.retired ?? 0;
}

const FINISHED_RUN_STATUSES = ["completed", "failed", "needs_review"] as const;

/** Stop a paused Run's Passes and hosted calls without cancelling shared scope Asks. */
export async function cancelRunWork(
  db: RepositoryQueryInput,
  runId: string,
): Promise<void> {
  await repositoryQueries(db).execute(sql`WITH stopped AS (
    UPDATE "Ask" a SET "cancelledAt" = coalesce(a."cancelledAt", now()), "updatedAt" = now()
    WHERE a.hosted AND a.state <> ${askState.enum.answered} AND EXISTS (
      SELECT 1 FROM "AskScope" s WHERE s."askId" = a.id AND s."runId" = ${runId}::uuid)
    RETURNING id
  ) UPDATE "Pass" SET "cancelledAt" = coalesce("cancelledAt", now()), "updatedAt" = now()
    WHERE "runId" = ${runId}::uuid AND "doneAt" IS NULL
      AND (SELECT count(*) FROM stopped) >= 0`);
}

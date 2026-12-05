import type {
  WorkWaitingOnReason,
  RunWaitGroup,
} from "@cubby/schemas/execution";
import { TARGETED_MAIL_SEARCH_WAIT_KIND } from "@cubby/schemas/execution";
/**
 * A Run's execution as the kernel's `run.execute` Pass (ADR 0029 section 7):
 * one Pass row per step-ledger or AI-work Run, keyed by the Run's id. These
 * reads expose that row to Run surfaces (status, wait, progress); the Pass
 * itself is declared in `workflows/runs/run-pass.ts`. Mail discovery still
 * uses the same Pass claim and retains its provider-page checkpoint.
 */
import { PREPARED_IMPORT_SCOPE } from "@cubby/schemas/kernel/background-work";
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { resolveStage, type KernelGap } from "@cubby/schemas/kernel/stage";
import {
  importOperationStatusOut,
  purchaseAgentEvent,
} from "@cubby/schemas/purchase-import";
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
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  memberRunForPassSql,
  memberRunIdSql,
  PASS_DEPLOY_FENCE,
  PASS_MEMBER_KEY,
  passFreeAt,
  passEligibleAt,
  passRoutineSql,
  runOwnedPassRoutineSql,
} from "~/server/kernel/pass-timing";
import { isoText } from "~/server/kernel/sql-time";

export const PREPARED_IMPORT_WAIT =
  "Prepared, waiting for a member to approve and import";

export const preparedImportHasCommitSql = (
  runId: SQL,
  { allowFailed = false } = {},
) =>
  sql<boolean>`EXISTS (SELECT 1 FROM "RunOperation" o WHERE o."runId" = ${runId}
    AND o.kind = 'commit_purchase_import'
    ${allowFailed ? sql`AND o.state <> ${importOperationStatusOut.shape.state.enum.failed}` : sql``})`;

/** The durable prepare receipt stays available through an unstarted or refused commit. */
export const preparedImportWaitingSql = (owner: {
  id: SQL;
  purpose: SQL;
  status: SQL;
}) =>
  sql<boolean>`(${owner.status} = ${runStatus.enum.running} AND ${owner.purpose} = ${runPurpose.enum.file_import}
    AND EXISTS (SELECT 1 FROM "RunOperation" o WHERE o."runId" = ${owner.id}
      AND o.kind = 'prepare_purchase_import' AND o.state = ${importOperationStatusOut.shape.state.enum.completed})
    AND NOT ${preparedImportHasCommitSql(owner.id)})`;

const preparedImportReadyGap = {
  kind: "evidence",
  input: PREPARED_IMPORT_WAIT,
  actor: "source:member approval",
  workClass: "evidence_wait",
  holdKind: null,
  cause: "run.prepared-import-ready",
  roster: "stable",
  until: null,
  inputHash: null,
  actions: [],
} satisfies Omit<KernelGap, "since">;
const preparedImportHeldGap = {
  kind: "decision",
  input:
    "Review Product choices on the prepared import Run, then approve and import",
  actor: "you",
  workClass: "member_hold",
  holdKind: "identity_ambiguity",
  cause: "run.prepared-import-hold",
  roster: "stable",
  until: null,
  inputHash: null,
  actions: [],
} satisfies Omit<KernelGap, "since" | "cohort">;

const preparedImportStage = {
  ready: resolveStage({
    ended: false,
    working: false,
    stuck: false,
    gaps: [preparedImportReadyGap],
  }),
  held: resolveStage({
    ended: false,
    working: false,
    stuck: false,
    gaps: [preparedImportHeldGap],
  }),
};

/**
 * A prepare receipt is ready when it lists at least one order and every order
 * lists its lines, each with `requiresProductResolution` false. Anything
 * else, including a malformed receipt, holds the Run for the member.
 */
const preparationReadySql = (result: SQL) => sql<boolean>`CASE
  WHEN jsonb_typeof(${result}->'orders') = 'array' AND jsonb_array_length(${result}->'orders') > 0
  THEN NOT EXISTS (SELECT FROM jsonb_array_elements(${result}->'orders') ord(value)
    WHERE CASE WHEN jsonb_typeof(ord.value->'lines') = 'array'
      THEN EXISTS (SELECT FROM jsonb_array_elements(ord.value->'lines') line(value)
        WHERE jsonb_typeof(line.value->'requiresProductResolution') IS DISTINCT FROM ${"boolean"}
          OR line.value->'requiresProductResolution' = 'true'::jsonb)
      ELSE true END)
  ELSE false END`;

/**
 * Prepared-import Work, derived from each waiting Run's latest prepare
 * receipt: ready for the member's approval, or held for Product choices.
 * A commit operation, retirement or the Run ending removes it in the same read.
 */
export const preparedImportWorkSql = () => sql`
  SELECT r.id AS "runId", r."startedAt", receipt.at, receipt.ready
  FROM "Run" r
  CROSS JOIN LATERAL (
    SELECT o."completedAt" AS at, ${preparationReadySql(sql`o.result`)} AS ready
    FROM "RunOperation" o
    WHERE o."runId" = r.id AND o.kind = 'prepare_purchase_import'
      AND o.state = ${importOperationStatusOut.shape.state.enum.completed} AND o.result IS NOT NULL
    ORDER BY o."completedAt" DESC, o.id DESC LIMIT 1
  ) receipt
  WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
    AND ${preparedImportWaitingSql({ id: sql`r.id`, purpose: sql`r.purpose`, status: sql`r.status` })}`;

/**
 * Derived `preparedImport` scope rows for waiting prepared-import Runs.
 */
export const preparedImportScopeSql = () => sql`
  SELECT ${PREPARED_IMPORT_SCOPE}::text AS "scopeKind", w."runId"::text AS "scopeKey",
    CASE WHEN w.ready THEN ${preparedImportStage.ready} ELSE ${preparedImportStage.held} END AS stage,
    jsonb_build_array(CASE WHEN w.ready THEN ${JSON.stringify(preparedImportReadyGap)}::jsonb
      ELSE ${JSON.stringify(preparedImportHeldGap)}::jsonb || jsonb_build_object('cohort', w."runId"::text) END
      || jsonb_build_object('since', ${isoText(sql`w.at`)})) AS gaps,
    NULL::text AS "mergedIntoKey", ${"derived"}::text AS rules, NULL::timestamp AS "inputsChangedAt", w.at AS "reconciledAt"
  FROM (${preparedImportWorkSql()}) w`;

/**
 * `ScopeState` for Work readers: stored scopes plus each waiting prepared
 * import as a derived `preparedImport` scope with one gap since its receipt.
 */
export const workScopeStateSql = () => sql`(
  SELECT "scopeKind", "scopeKey", stage, gaps, "mergedIntoKey", rules, "inputsChangedAt", "reconciledAt"
  FROM "ScopeState" WHERE "scopeKind" <> ${PREPARED_IMPORT_SCOPE}
  UNION ALL
  ${preparedImportScopeSql()}
)`;

export const RUN_EXECUTE_PASS = "run.execute";
const MAIL_SEARCH_PACE_MINUTES = 60;

/** Executed kinds the `run.execute` Pass runs: the step ledger and AI work. */
export type PassRunPurpose = ExecutedRunPurpose;
export const isPassRunPurpose = (
  purpose: RunPurpose | string,
): purpose is PassRunPurpose => isExecutedRunPurpose(purpose);

export { runWorkClass } from "@cubby/schemas/run-fields";

/** includes-deleted: origin keeps its member-request admission class after deletion or retirement. */
const hostedRunMemberRequestedSql = (
  runId: SQL,
): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM "Run" r
  WHERE r.id = (${runId})::uuid
    AND r."commitSeq" IS NOT NULL
    AND (
      (r.progress->>${PASS_MEMBER_KEY}) IS NOT NULL
      OR ${memberRunIdSql(sql`r.id`)}
    )
)`;

/** A Run's own member request or a member's promotion of one of its Passes or RunDO host. */
export const runPassMemberRequestedSql = (
  runId: SQL,
): SQL<boolean> => sql<boolean>`(EXISTS (
  SELECT 1 FROM "Pass" p
  WHERE p.name = ${RUN_EXECUTE_PASS} AND p.key = ${runId}
    AND NOT ${runOwnedPassRoutineSql(sql`p`)}
) OR ${hostedRunMemberRequestedSql(runId)})`;

/** Work the Run starts inherits a member request; a paid grant is never inherited. */
export async function runPassMemberRequested(
  db: RepositoryQueryInput,
  runId: string,
): Promise<boolean> {
  const result = await repositoryQueries(db).execute<{ member: boolean }>(
    sql`SELECT ${runPassMemberRequestedSql(sql`${runId}`)} AS member`,
  );
  return result.rows[0]?.member ?? false;
}

/** The Pass cursor: which Run, of which kind, under which execution generation. */
export const runPassCursor = z.object({
  runId: z.uuid(),
  purpose: z.string(),
  generation: z.number().int().positive(),
  broadMail: z.literal(true).optional(),
  page: z.json().optional(),
  answerWait: z.object({ pending: z.number(), seconds: z.number() }).optional(),
});
export type RunPassCursor = z.infer<typeof runPassCursor>;

/** A coordinator Run's Pass cursor: its queued agent events, drained in order. */
export const coordinatorCursor = z.object({
  coordinator: z.literal(true),
  runId: z.uuid(),
  events: z.array(purchaseAgentEvent).default([]),
  drainAdmitted: z.literal(true).optional(),
});

/** Whether the Pass row aliased `pass` carries coordinator work. */
export const coordinatorPassSql = (pass: SQL) =>
  sql`coalesce(${pass}.cursor ? ${"coordinator"}, false)`;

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
  targetedSearchesCompleted: number | null;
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
  targetedSearchesCompleted: number | null;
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
        "cancelledAt", "claimToken", "claimPartition"
      FROM "Pass"
      WHERE name = ${RUN_EXECUTE_PASS} AND key = ANY(${textArrayParam(runIds)})
    ), requested_searches AS MATERIALIZED (
      SELECT selected.key AS "runKey", owner."ledgerPartyId", owner.input->>'mailboxId' AS mailbox
      FROM selected JOIN "Run" owner ON owner.id=selected.key::uuid AND ${notDeleted("owner")}
      WHERE selected."doneAt" IS NULL AND selected."cancelledAt" IS NULL
        AND owner.purpose=${"mail_discovery"}
        AND (owner.progress->'discoveryScope'->>'kind'=${"query"}
          OR owner.progress->'discoveryScope'->>'mode'=${"broad"})
    ), medians AS MATERIALIZED (
      SELECT names.name,
        CASE WHEN count(*) >= 3 THEN percentile_cont(0.5) WITHIN GROUP (ORDER BY (sample->>'ms')::float8) END AS "medianPageMs"
      FROM (SELECT DISTINCT name FROM selected
        WHERE "doneAt" IS NULL AND "cancelledAt" IS NULL
          AND NOT EXISTS (SELECT 1 FROM requested_searches r WHERE r."runKey"=selected.key)) names
      CROSS JOIN LATERAL (
        SELECT history."durationHistory" FROM "Pass" history
        WHERE history.name = names.name AND history."updatedAt" > now() - interval '7 days'
          AND jsonb_array_length(history."durationHistory") > 0
        ORDER BY history."updatedAt" DESC NULLS LAST LIMIT 100
      ) recent
      CROSS JOIN LATERAL jsonb_array_elements(recent."durationHistory") sample
      WHERE (sample->>'at')::timestamptz > now() - interval '7 days'
      GROUP BY names.name
    ), search_pace AS MATERIALIZED (
      SELECT requested.*, totals.completed
      FROM (SELECT DISTINCT "ledgerPartyId", mailbox FROM requested_searches) requested
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS completed FROM "Run" history
        WHERE history."ledgerPartyId"=requested."ledgerPartyId" AND history.input->>'mailboxId'=requested.mailbox
          AND ${notDeleted("history")} AND history.purpose=${sqlEnumConstant(runPurpose, "mail_discovery")} AND history.status=${sqlEnumConstant(runStatus, "completed")}
          AND history.progress->'discoveryScope'->>'kind'=${"query"}
          AND history."endedAt" IS NOT NULL
          AND history."endedAt">=now()-make_interval(mins=>${MAIL_SEARCH_PACE_MINUTES})
      ) totals
    )
    SELECT name, key AS "runId", cursor, ${iso("eligibleAt")} AS "availableAt", CASE WHEN "eligibleAt" > "freeAt" THEN ${"quiet_hours"} ELSE nullif("waitCause", ${kernelWaitCause.enum.quiet_hours}) END AS "waitCause",
      attempts, "maxAttempts", "transientFailures", "lastError",
      CASE WHEN "doneAt" IS NULL AND "cancelledAt" IS NULL AND owner."runKey" IS NULL THEN "medianPageMs" END AS "medianPageMs",
      CASE WHEN "claimDeadline" IS NULL THEN NULL ELSE ${iso("claimDeadline")} END AS "claimDeadline",
      ${iso("updatedAt")} AS "updatedAt",
      "doneAt" IS NOT NULL AS done, "cancelledAt" IS NOT NULL AS cancelled,
      ("claimToken" IS NOT NULL AND "claimDeadline" > now() AND "claimPartition" IS DISTINCT FROM ${PASS_DEPLOY_FENCE}) AS working,
      "eligibleAt" <= now() AS due, search_pace.completed AS "targetedSearchesCompleted"
    FROM selected LEFT JOIN medians USING (name)
    LEFT JOIN requested_searches owner ON owner."runKey"=selected.key
    LEFT JOIN search_pace ON search_pace."ledgerPartyId"=owner."ledgerPartyId" AND search_pace.mailbox=owner.mailbox`);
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
          targetedSearchesCompleted: row.targetedSearchesCompleted,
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

/** SQL true while `runId`'s Pass or RunDO host still owes execution. */
export const runPassOwed = (runId: SQL): SQL<boolean> => sql<boolean>`(EXISTS (
  SELECT 1 FROM "Pass" p WHERE p.name = ${RUN_EXECUTE_PASS} AND p.key = (${runId})::text
    AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND p.attempts < p."maxAttempts")
  OR EXISTS (
  SELECT 1 FROM "Run" r WHERE r.id = (${runId})::uuid
    AND r."commitSeq" IS NOT NULL
    AND (
      r.status IN (${runStatus.enum.running}, ${runStatus.enum.paused})
      OR (r.status = ${runStatus.enum.paused_auth} AND r."failureCode" = ${"execution_limit"})
    )
    AND ${notDeleted("r")}
    AND r."retiredAt" IS NULL))`;

/** List filters can hash the open Pass keys once; detail and write guards probe one primary key. */
function runPassMatches(
  runId: SQL,
  condition: SQL,
  population: boolean,
): SQL<boolean> {
  const passes = sql`FROM "Pass" p WHERE p.name = ${RUN_EXECUTE_PASS}
    AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND ${condition}`;
  return population
    ? sql<boolean>`(${runId})::text IN (SELECT p.key ${passes})`
    : sql<boolean>`EXISTS (SELECT 1 ${passes} AND p.key = (${runId})::text)`;
}

/** SQL true while `runId`'s Pass holds a live claim or its RunDO host is actively running. */
export const runPassWorking = (
  runId: SQL,
  population = false,
  at = sql`now()`,
): SQL<boolean> => {
  const passWorking = runPassMatches(
    runId,
    sql`p."claimToken" IS NOT NULL AND p."claimDeadline" > ${at}`,
    population,
  );
  const hostedRunning = population
    ? sql<boolean>`(${runId})::uuid IN (
        SELECT r.id FROM "Run" r
        WHERE r."commitSeq" IS NOT NULL
          AND r.status = ${runStatus.enum.running}
          AND ${notDeleted("r")}
          AND r."retiredAt" IS NULL
      )`
    : sql<boolean>`EXISTS (
        SELECT 1 FROM "Run" r
        WHERE r.id = (${runId})::uuid
          AND r."commitSeq" IS NOT NULL
          AND r.status = ${runStatus.enum.running}
          AND ${notDeleted("r")}
          AND r."retiredAt" IS NULL
      )`;
  return sql<boolean>`(${passWorking} OR ${hostedRunning})`;
};

/** Due and unclaimed for the grace period in which the Pass was eligible to run. */
export const runPassStalled = (runId: SQL, now: Date, population = false) => {
  const cutoff = new Date(now.getTime() - 15 * 60_000);
  const p = sql`p`;
  const morning = householdDateTime(
    householdLocalDate(now),
    QUIET_HOURS_END * 60,
  );
  const automaticHadTime = !quietHoursEnd(now) && cutoff >= morning;
  const canStall = passFreeAt(p);
  const matches = runPassMatches(
    runId,
    sql`p.attempts < p."maxAttempts"
      AND (${automaticHadTime} OR NOT ${passRoutineSql(p)}) AND ${canStall} <= ${cutoff.toISOString()}::timestamp`,
    population,
  );
  return {
    matches,
    reason: sql<
      string | null
    >`CASE WHEN ${matches} THEN 'Pass remained eligible beyond the 15-minute claim grace period' END`,
  };
};

const PASS_GROUP_REASON = {
  funding: "ai_funding_window",
  provider_capacity: "provider_capacity",
  in_flight: "dependency",
  configuration: "configuration",
  rendition: "rendition",
  sweep_turn: "sweep_turn",
  quiet_hours: "quiet_hours",
  rate_limit: "rate_limit",
  rate_limited: "rate_limit",
  device: "device",
  gate_contention: "gate_contention",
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
  paceMinutes?: number;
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
  const searchPace = pass.targetedSearchesCompleted;
  return {
    reason,
    perMinute:
      searchPace !== null
        ? searchPace / MAIL_SEARCH_PACE_MINUTES
        : pass.medianPageMs && pass.medianPageMs > 0
          ? 60_000 / pass.medianPageMs
          : null,
    ...(searchPace !== null && { paceMinutes: MAIL_SEARCH_PACE_MINUTES }),
    group: {
      kind: searchPace !== null ? TARGETED_MAIL_SEARCH_WAIT_KIND : pass.name,
      reason: cause ?? (pass.attempts > 0 ? "retry" : "turn"),
      mine: 1,
      position:
        searchPace === null && pass.state === "due"
          ? (position?.position ?? null)
          : null,
      total:
        searchPace === null && pass.state === "due"
          ? (position?.total ?? null)
          : null,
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
    WHERE ranked.name = ${RUN_EXECUTE_PASS} AND ranked.key = ANY(${textArrayParam(runIds)})`);
  return new Map(
    result.rows.map((row) => [
      row.key,
      { position: row.position, total: row.total },
    ]),
  );
}

/** A mail admission owner must still owe this exact Run generation (Pass or RunDO). */
export const runHasLivePass = (input: {
  id: SQL;
  purpose: SQL;
  generation: SQL;
  requireAttempt?: boolean;
}): SQL<boolean> => sql<boolean>`(EXISTS (
 SELECT 1 FROM "Pass" p WHERE p.name = ${RUN_EXECUTE_PASS} AND p.key = (${input.id})::text
 AND p.cursor->>'purpose' = ${input.purpose} AND p.cursor->>'generation' = (${input.generation})::text
 AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND p.attempts < p."maxAttempts"
 ${input.requireAttempt ? sql`AND ((p.cursor->>'generation')::int > 1 OR p.attempts > 0 OR p."claimToken" IS NOT NULL)` : sql``})
 OR EXISTS (
 SELECT 1 FROM "Run" r WHERE r.id = (${input.id})::uuid
 AND r."commitSeq" IS NOT NULL
 AND r.purpose = ${input.purpose}
 AND r.status IN (${runStatus.enum.running}, ${runStatus.enum.paused})
 AND ${notDeleted("r")}
 AND r."retiredAt" IS NULL
 AND coalesce((r.progress->>'attempt')::int, 0) >= 1
 AND (r.progress->>'attempt') = (${input.generation})::text
 ${input.requireAttempt ? sql`AND (coalesce((r.progress->>'attempt')::int, 0) > 1 OR r."commitSeq" > 0)` : sql``}))`;

/** The frozen future funding deadline of a Run's kernel or RunDO work, or all work when unscoped. */
export const fundingWaitUntilSql = (runId?: SQL): SQL => sql`least(
  (SELECT min(p."availableAt") FROM "Pass" p WHERE p."waitCause" = ${kernelWaitCause.enum.funding}
    AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND p."availableAt" > now()
    ${runId ? sql`AND p."runId" = ${runId}` : sql``}),
  (SELECT min(a."availableAt") FROM "Ask" a WHERE a.state = ${askState.enum.queued}
    AND a."waitCause" = ${kernelWaitCause.enum.funding} AND a."cancelledAt" IS NULL AND a."availableAt" > now()
    ${runId ? sql`AND EXISTS (SELECT 1 FROM "AskScope" s WHERE s."askId" = a.id AND s."runId" = ${runId})` : sql``}),
  (SELECT min(((r.progress->>'fundingWaitUntil')::timestamptz AT TIME ZONE 'UTC'))
    FROM "Run" r WHERE r."commitSeq" IS NOT NULL
    AND r.status = ${runStatus.enum.paused_auth}
    AND r."failureCode" = ${"execution_limit"}
    AND ${notDeleted("r")}
    AND r."retiredAt" IS NULL
    AND (r.progress->>'fundingReleasedAt') IS NULL
    AND (r.progress->>'fundingWaitUntil') IS NOT NULL
    AND (r.progress->>'fundingWaitUntil')::timestamptz > now()
    ${runId ? sql`AND r.id = ${runId}` : sql``})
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

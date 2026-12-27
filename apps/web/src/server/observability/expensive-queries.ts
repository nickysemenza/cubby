import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { getSourceRelease, getTelemetryDataset } from "~/server/cf-env";
import type { Database } from "~/server/db/database";
import { columnArrayParam } from "~/server/db/helpers/array-param";
import { repositoryTransaction } from "~/server/db/repository-access.boundary";
import { findPgError, isStatementTimeout } from "~/server/errors/db-errors";
import {
  recordExpensiveQueryMetric,
  type AnalyticsEngineWriter,
} from "~/server/observability/analytics-engine";
import { createLogger, type Logger } from "~/server/observability/log";

const defaultLog = createLogger("pg-stat-statements");

/**
 * Single source of truth for expensive query shape detection.
 *
 * Ranking uses ALL shared pages (`shared_blks_hit + shared_blks_read`) rather
 * than disk reads alone because repeated scans served from shared buffers
 * (with near-zero reads) are invisible to read-only metrics.
 */
export interface ExpensiveQueryThresholds {
  /** Minimum executions in the current stats window before flagging. */
  readonly minCalls: number;
  /** Minimum shared pages (hits + reads) per call (8,192 pages = 64 MiB). */
  readonly minPagesPerCall: number;
  /** Minimum share of all shared pages in the current DB window (0.05 = 5%). */
  readonly minShareOfTotalPages: number;
  /**
   * Unconditional total shared pages floor (still gated by `minCalls` and
   * `minPagesPerCall`) so a very large window cannot dilute a runaway query.
   */
  readonly minTotalPagesOverride: number;
  /** Maximum flagged shapes emitted per check. */
  readonly maxFlaggedShapes: number;
  /** Server-side `SET LOCAL statement_timeout` bound in milliseconds. */
  readonly statementTimeoutMs: number;
  /** Maximum characters kept for the normalized DML statement prefix. */
  readonly maxQueryPrefixLength: number;
}

export const EXPENSIVE_QUERY_THRESHOLDS: ExpensiveQueryThresholds = {
  minCalls: 3,
  minPagesPerCall: 8_192,
  minShareOfTotalPages: 0.05,
  minTotalPagesOverride: 20_000_000,
  maxFlaggedShapes: 10,
  statementTimeoutMs: 2_000,
  maxQueryPrefixLength: 200,
};

/**
 * Maximum characters fetched from `pg_stat_statements(true)` per flagged shape.
 * Large enough to strip leading SQL comments and still build a short prefix,
 * small enough to bound wire transfer for huge generated statements.
 */
const MAX_RAW_QUERY_FETCH_CHARS = 2_000;

/**
 * Fetch extra Phase-1 candidates so skipping utility statements in Phase 2
 * cannot hide an eligible DML shape behind them.
 */
const CANDIDATE_OVERFETCH_MULTIPLIER = 3;

/**
 * Only plannable DML statements are eligible: `pg_stat_statements` normalizes
 * constants to `$n` in DML, whereas utility statements (`SET`, `CREATE`,
 * `COPY`, `EXPLAIN`, `DO`, `NOTIFY`, etc.) can retain literal values.
 */
const PLANNABLE_DML_PREFIX =
  /^(?:SELECT|WITH|INSERT|UPDATE|DELETE|MERGE|VALUES)\b/iu;

const PG_QUIET_SKIP_CODES = new Map<
  string,
  "insufficient_privilege" | "extension_missing" | "extension_not_loaded"
>([
  ["42501", "insufficient_privilege"],
  ["42883", "extension_missing"],
  ["42P01", "extension_missing"],
  ["55000", "extension_not_loaded"],
]);

const extensionRowSchema = z.object({
  schemaName: z.string().min(1),
});

const numericField = z.union([z.number(), z.string()]).transform((value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
});

const rankedCandidateSchema = z.object({
  userId: z.string(),
  role: z.string(),
  queryId: z.string(),
  calls: numericField,
  totalPages: numericField,
  sharedBlksHit: numericField,
  sharedBlksRead: numericField,
  meanExecTimeMs: numericField,
  rows: numericField,
  statsSince: z.string().nullable(),
});

const phaseOneRowSchema = z.object({
  windowTotalPages: numericField,
  totalShapes: numericField,
  statsResetAt: z.string().nullable(),
  dealloc: numericField,
  candidates: z.array(rankedCandidateSchema).default([]),
});

const phaseTwoRowSchema = z.object({
  userId: z.string(),
  queryId: z.string(),
  query: z.string().nullable(),
});

function queryRows(
  result: { rows: unknown[] } | readonly { rows: unknown[] }[],
): readonly unknown[] {
  return "rows" in result ? result.rows : (result.at(-1)?.rows ?? []);
}

export interface ExpensiveQueryCandidate {
  readonly userId: string;
  readonly role: string;
  readonly queryId: string;
  readonly calls: number;
  readonly totalPages: number;
  readonly sharedBlksHit: number;
  readonly sharedBlksRead: number;
  readonly meanExecTimeMs: number;
  readonly rows: number;
  readonly statsSince: string | null;
}

export interface FlaggedExpensiveQuery {
  readonly queryId: string;
  readonly role: string;
  readonly calls: number;
  readonly totalPages: number;
  readonly sharedBlksHit: number;
  readonly sharedBlksRead: number;
  readonly pagesPerCall: number;
  readonly share: number;
  readonly meanExecTimeMs: number;
  readonly rows: number;
  readonly statsSince: string | null;
  readonly queryPrefix: string;
}

export type ExpensiveQueryCheckResult =
  | {
      readonly status: "ok";
      readonly release: string;
      readonly windowTotalPages: number;
      readonly totalShapes: number;
      readonly statsResetAt: string | null;
      readonly dealloc: number;
      readonly skippedUtilityShapes: number;
      readonly flagged: readonly FlaggedExpensiveQuery[];
    }
  | {
      readonly status: "skipped";
      readonly reason:
        | "extension_missing"
        | "extension_not_loaded"
        | "insufficient_privilege";
    }
  | {
      readonly status: "failed";
      readonly reason: "statement_timeout" | "query_error";
      readonly error: string;
    };

export interface CheckExpensiveQueriesOptions {
  readonly thresholds?: Partial<ExpensiveQueryThresholds>;
  readonly dataset?: AnalyticsEngineWriter | undefined;
  readonly logger?: Logger;
  readonly release?: string;
}

/**
 * True when a `pg_stat_statements` shape crosses the call-count, per-call cost,
 * and window-share (or absolute-total) thresholds.
 */
export function shouldFlagQueryShape(
  candidate: Pick<ExpensiveQueryCandidate, "calls" | "totalPages">,
  windowTotalPages: number,
  thresholds: ExpensiveQueryThresholds = EXPENSIVE_QUERY_THRESHOLDS,
): boolean {
  if (candidate.calls < thresholds.minCalls || candidate.calls <= 0)
    return false;
  const pagesPerCall = candidate.totalPages / candidate.calls;
  if (pagesPerCall < thresholds.minPagesPerCall) return false;
  const share =
    windowTotalPages > 0 ? candidate.totalPages / windowTotalPages : 0;
  return (
    share >= thresholds.minShareOfTotalPages ||
    candidate.totalPages >= thresholds.minTotalPagesOverride
  );
}

/**
 * Strip SQL comments (`/* ... * /` and `-- ...`), verify the statement is a
 * normalized plannable DML query (skipping utility statements that can retain
 * literals), scrub any residual quoted literals as defense-in-depth, and
 * return a short single-line prefix. Returns `null` when the statement must be
 * skipped.
 */
export function sanitizeNormalizedQueryPrefix(
  rawQuery: string | null | undefined,
  maxLength: number = EXPENSIVE_QUERY_THRESHOLDS.maxQueryPrefixLength,
): string | null {
  if (!rawQuery) return null;
  if (rawQuery.includes("<insufficient privilege>")) return null;

  let out = "";
  let i = 0;
  while (i < rawQuery.length) {
    const ch = rawQuery[i]!;
    const next = rawQuery[i + 1];

    // Single-quoted string literal
    if (ch === "'") {
      out += "$?";
      i += 1;
      while (i < rawQuery.length) {
        if (rawQuery[i] === "\\" && i + 1 < rawQuery.length) {
          i += 2;
          continue;
        }
        if (rawQuery[i] === "'") {
          if (rawQuery[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Dollar-quoted literal ($tag$...$tag$ or $$...$$)
    if (ch === "$") {
      const rest = rawQuery.slice(i);
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(rest);
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIndex = rawQuery.indexOf(tag, i + tag.length);
        out += "$?";
        i = closeIndex === -1 ? rawQuery.length : closeIndex + tag.length;
        continue;
      }
    }

    // Double-quoted identifier ("TableName") — keep intact, never a value literal
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < rawQuery.length) {
        const cur = rawQuery[i]!;
        out += cur;
        if (cur === '"') {
          if (rawQuery[i + 1] === '"') {
            out += '"';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Block comment /* ... */ (PostgreSQL supports nested block comments)
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < rawQuery.length && depth > 0) {
        if (rawQuery[i] === "/" && rawQuery[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (rawQuery[i] === "*" && rawQuery[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += " ";
      continue;
    }

    // Line comment -- ...
    if (ch === "-" && next === "-") {
      const newline = rawQuery.indexOf("\n", i + 2);
      out += " ";
      i = newline === -1 ? rawQuery.length : newline + 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  // Strip PostgreSQL escape/bit/hex string literal prefix letters left before `$?`
  const normalized = out
    .replace(/\b[EeBbXx]\$\?/gu, "$?")
    .replace(/\s+/gu, " ")
    .trim();

  if (!normalized || !PLANNABLE_DML_PREFIX.test(normalized)) return null;
  if (/\bpg_stat_statements(?:_info)?\b/iu.test(normalized)) return null;

  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

/**
 * Inspect `pg_stat_statements` in two bounded phases:
 * 1. Rank with `pg_stat_statements(false)` (no external query text file load).
 * 2. Fetch text with `pg_stat_statements(true)` only for flagged query IDs.
 *
 * Emits one structured `warn` log and one `cubby_telemetry` (`expensive_query`)
 * data point per flagged DML shape. Quietly skips when the extension or
 * privileges are absent; logs a warning and returns without throwing on other
 * errors so the host job is never disrupted.
 */
export async function checkExpensiveQueries(
  db: Database,
  options: CheckExpensiveQueriesOptions = {},
): Promise<ExpensiveQueryCheckResult> {
  const thresholds: ExpensiveQueryThresholds = {
    ...EXPENSIVE_QUERY_THRESHOLDS,
    ...options.thresholds,
  };
  const logger = options.logger ?? defaultLog;
  const dataset =
    "dataset" in options ? options.dataset : getTelemetryDataset();
  const release = options.release ?? getSourceRelease().commit;
  const candidateLimit = Math.max(
    thresholds.maxFlaggedShapes,
    thresholds.maxFlaggedShapes * CANDIDATE_OVERFETCH_MULTIPLIER,
  );

  try {
    const inspection = await repositoryTransaction(
      db,
      async (tx) => {
        await tx.execute(sql`
          SELECT set_config(
            'statement_timeout',
            least(nullif(setting::int, 0), ${Math.max(1, Math.round(thresholds.statementTimeoutMs))})::text,
            true
          )
          FROM pg_settings
          WHERE name = 'statement_timeout'
        `);

        const extensionResult = await tx.execute(sql`
          SELECT n.nspname AS "schemaName"
          FROM pg_extension e
          JOIN pg_namespace n ON n.oid = e.extnamespace
          WHERE e.extname = 'pg_stat_statements'
          LIMIT 1
        `);
        const extensionRow = queryRows(extensionResult)[0];
        if (!extensionRow) {
          return {
            status: "skipped" as const,
            reason: "extension_missing" as const,
          };
        }
        const { schemaName } = extensionRowSchema.parse(extensionRow);
        const schemaIdent = sql.identifier(schemaName);

        // Phase 1: rank using pg_stat_statements(false) so the query text file
        // is not read at all when nothing crosses the thresholds.
        const phaseOneResult = await tx.execute(sql`
          WITH info AS (
            SELECT stats_reset, dealloc
            FROM ${schemaIdent}.pg_stat_statements_info
          ),
          scoped AS (
            SELECT
              s.userid,
              s.queryid,
              s.calls,
              (s.shared_blks_hit + s.shared_blks_read)::bigint AS total_pages,
              s.shared_blks_hit::bigint AS shared_blks_hit,
              s.shared_blks_read::bigint AS shared_blks_read,
              s.mean_exec_time,
              s.rows,
              s.stats_since
            FROM ${schemaIdent}.pg_stat_statements(false) s
            WHERE s.dbid = (
              SELECT oid FROM pg_database WHERE datname = current_database()
            )
              AND s.toplevel = true
          ),
          totals AS (
            SELECT
              COALESCE(SUM(total_pages), 0)::bigint AS window_total_pages,
              COUNT(*)::int AS total_shapes
            FROM scoped
          ),
          candidates AS (
            SELECT
              sc.userid::text AS "userId",
              COALESCE(r.rolname, sc.userid::text) AS "role",
              sc.queryid::text AS "queryId",
              sc.calls::double precision AS "calls",
              sc.total_pages::double precision AS "totalPages",
              sc.shared_blks_hit::double precision AS "sharedBlksHit",
              sc.shared_blks_read::double precision AS "sharedBlksRead",
              sc.mean_exec_time AS "meanExecTimeMs",
              sc.rows::double precision AS "rows",
              to_char(
                sc.stats_since AT TIME ZONE 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
              ) AS "statsSince"
            FROM scoped sc
            CROSS JOIN totals t
            LEFT JOIN pg_roles r ON r.oid = sc.userid
            WHERE sc.queryid IS NOT NULL
              AND sc.calls >= ${thresholds.minCalls}
              AND (sc.total_pages::double precision / sc.calls) >= ${thresholds.minPagesPerCall}
              AND (
                (
                  t.window_total_pages > 0
                  AND (sc.total_pages::double precision / t.window_total_pages) >= ${thresholds.minShareOfTotalPages}
                )
                OR sc.total_pages >= ${thresholds.minTotalPagesOverride}
              )
            ORDER BY sc.total_pages DESC
            LIMIT ${candidateLimit}
          )
          SELECT
            t.window_total_pages::text AS "windowTotalPages",
            t.total_shapes AS "totalShapes",
            to_char(
              i.stats_reset AT TIME ZONE 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
            ) AS "statsResetAt",
            COALESCE(i.dealloc, 0)::text AS "dealloc",
            COALESCE(
              (SELECT jsonb_agg(c ORDER BY c."totalPages" DESC) FROM candidates c),
              '[]'::jsonb
            ) AS "candidates"
          FROM totals t
          LEFT JOIN info i ON true
        `);

        const phaseOne = phaseOneRowSchema.parse(
          queryRows(phaseOneResult)[0] ?? {},
        );
        const eligible = phaseOne.candidates.filter((candidate) =>
          shouldFlagQueryShape(
            candidate,
            phaseOne.windowTotalPages,
            thresholds,
          ),
        );
        if (eligible.length === 0) {
          return {
            status: "ok" as const,
            windowTotalPages: phaseOne.windowTotalPages,
            totalShapes: phaseOne.totalShapes,
            statsResetAt: phaseOne.statsResetAt,
            dealloc: phaseOne.dealloc,
            skippedUtilityShapes: 0,
            flagged: [] as FlaggedExpensiveQuery[],
          };
        }

        // Phase 2: fetch bounded normalized SQL text ONLY for flagged query IDs.
        const queryIds = [...new Set(eligible.map((item) => item.queryId))];
        const phaseTwoResult = await tx.execute(sql`
          SELECT
            s.userid::text AS "userId",
            s.queryid::text AS "queryId",
            left(s.query, ${MAX_RAW_QUERY_FETCH_CHARS}) AS "query"
          FROM ${schemaIdent}.pg_stat_statements(true) s
          WHERE s.dbid = (
            SELECT oid FROM pg_database WHERE datname = current_database()
          )
            AND s.toplevel = true
            AND s.queryid = ANY(${columnArrayParam(queryIds)})
        `);

        const textByKey = new Map<string, string | null>();
        for (const rawRow of queryRows(phaseTwoResult)) {
          const parsed = phaseTwoRowSchema.parse(rawRow);
          textByKey.set(`${parsed.userId}:${parsed.queryId}`, parsed.query);
        }

        const flagged: FlaggedExpensiveQuery[] = [];
        let skippedUtilityShapes = 0;

        for (const candidate of eligible) {
          if (flagged.length >= thresholds.maxFlaggedShapes) break;
          const rawQuery = textByKey.get(
            `${candidate.userId}:${candidate.queryId}`,
          );
          const queryPrefix = sanitizeNormalizedQueryPrefix(
            rawQuery,
            thresholds.maxQueryPrefixLength,
          );
          if (!queryPrefix) {
            skippedUtilityShapes += 1;
            continue;
          }
          const pagesPerCall = candidate.totalPages / candidate.calls;
          const share =
            phaseOne.windowTotalPages > 0
              ? candidate.totalPages / phaseOne.windowTotalPages
              : 0;
          flagged.push({
            queryId: candidate.queryId,
            role: candidate.role,
            calls: candidate.calls,
            totalPages: candidate.totalPages,
            sharedBlksHit: candidate.sharedBlksHit,
            sharedBlksRead: candidate.sharedBlksRead,
            pagesPerCall: Math.round(pagesPerCall),
            share: Math.round(share * 1_000_000) / 1_000_000,
            meanExecTimeMs:
              Math.round(candidate.meanExecTimeMs * 1_000) / 1_000,
            rows: candidate.rows,
            statsSince: candidate.statsSince,
            queryPrefix,
          });
        }

        return {
          status: "ok" as const,
          windowTotalPages: phaseOne.windowTotalPages,
          totalShapes: phaseOne.totalShapes,
          statsResetAt: phaseOne.statsResetAt,
          dealloc: phaseOne.dealloc,
          skippedUtilityShapes,
          flagged,
        };
      },
      { accessMode: "read only" },
    );

    if (inspection.status === "skipped") return inspection;

    for (const shape of inspection.flagged) {
      logger.warn("expensive_query_shape", {
        queryId: shape.queryId,
        role: shape.role,
        calls: shape.calls,
        totalPages: shape.totalPages,
        sharedBlksHit: shape.sharedBlksHit,
        sharedBlksRead: shape.sharedBlksRead,
        pagesPerCall: shape.pagesPerCall,
        share: shape.share,
        meanExecTimeMs: shape.meanExecTimeMs,
        rows: shape.rows,
        windowTotalPages: inspection.windowTotalPages,
        statsSince: shape.statsSince,
        statsResetAt: inspection.statsResetAt,
        dealloc: inspection.dealloc,
        queryPrefix: shape.queryPrefix,
        release,
      });
      recordExpensiveQueryMetric(
        {
          queryId: shape.queryId,
          role: shape.role,
          queryPrefix: shape.queryPrefix,
          release,
          statsSince: shape.statsSince,
          statsResetAt: inspection.statsResetAt,
          calls: shape.calls,
          pagesPerCall: shape.pagesPerCall,
          totalPages: shape.totalPages,
          share: shape.share,
          meanExecTimeMs: shape.meanExecTimeMs,
          sharedBlksRead: shape.sharedBlksRead,
          windowTotalPages: inspection.windowTotalPages,
          dealloc: inspection.dealloc,
        },
        dataset,
      );
    }

    return {
      ...inspection,
      release,
    };
  } catch (error) {
    const pgError = findPgError(error);
    const skipReason = pgError ? PG_QUIET_SKIP_CODES.get(pgError.code) : null;
    if (skipReason) {
      return { status: "skipped", reason: skipReason };
    }
    const reason = isStatementTimeout(error)
      ? "statement_timeout"
      : "query_error";
    const message = getErrorMessage(error);
    logger.warn("expensive_query_check_failed", {
      reason,
      ...(pgError?.code ? { pgCode: pgError.code } : {}),
      error: message,
    });
    return { status: "failed", reason, error: message };
  }
}

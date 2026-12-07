import { FIELDS_SCOPE } from "@cubby/schemas/kernel/capability";
import { createLogger } from "@cubby/worker-tracing";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { kernelApplyScopes } from "~/server/db/kernel-apply-context";
import {
  repositorySavepoint,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import {
  recordShadowDiscoverMissMetric,
  type AnalyticsEngineWriter,
} from "~/server/observability/analytics-engine";

import type { Key, ScopeRef } from "./define";
import { dependentsSql } from "./dependents";
import type { KernelRegistry } from "./registry";
import { decodeRows } from "./sql-scalars";
import { STAGE } from "./vocab";

/**
 * Shadow mode for retiring `ScopeDep` (ADR 0029, "Shadow-mode rollout gate").
 *
 * After `markDirty` wakes the `ScopeDep` targets, this compares them with the
 * targets the rows alone reach: the explicit discoveries, each reconciler's
 * `discover` and its {@link dependentsSql}. A `ScopeDep` target missing from
 * the second set is a miss: retiring `ScopeDep` today would leave that scope
 * stale. Misses are logged and counted; nothing here writes, so the wake is
 * exactly the authoritative `ScopeDep` wake. A failure or timeout rolls back
 * only its own savepoint.
 */
const log = createLogger("kernel.shadow-discover");

/** A slow comparison is abandoned rather than delaying the write. */
const SHADOW_TIMEOUT_MS = 500;
/** Missed scopes named per log line; the counts cover all of them. */
const SHADOW_SAMPLE = 20;

export type ShadowDiscoverInput = {
  keys: readonly Key[];
  discovers?: readonly ScopeRef[];
  exclude?: ScopeRef;
  excludes?: readonly ScopeRef[];
  reason: string;
};

/**
 * The family of a key for diagnostics, without the ids it names:
 * `row:Email:<id>` → `row:Email`, `decision:bank:<key>` → `decision:bank`.
 */
export function keyFamily(key: Key): string {
  const [head, second] = key.split(":", 3);
  return second === undefined ? head! : `${head}:${second}`;
}

/** `SELECT kind, key, via, stage, settled, missed` of `ScopeDep` targets missed. */
export function shadowDiscoverSql(
  registry: KernelRegistry,
  input: ShadowDiscoverInput,
): SQL | null {
  const kinds = [...registry.reconcilers.values()];
  if (!input.keys.length || !kinds.length) return null;
  const discovered = JSON.stringify(
    (input.discovers ?? []).map(({ kind, key }) => ({ kind, key })),
  );
  const found = kinds.flatMap((reconciler) =>
    [reconciler.discover?.(input.keys), dependentsSql(reconciler, input.keys)]
      .filter((from): from is SQL => !!from)
      .map(
        (from) =>
          sql`UNION SELECT ${reconciler.scope}::text, found.key::text FROM (${from}) found`,
      ),
  );
  const excluded = JSON.stringify(
    [
      ...(input.excludes ?? []),
      ...(input.exclude ? [input.exclude] : []),
      ...kernelApplyScopes(),
    ].map(({ kind, key }) => ({ kind, key })),
  );
  return sql`
    WITH dependency AS MATERIALIZED (
      SELECT dep."scopeKind" AS kind, dep."scopeKey" AS key, dep.key AS via
      FROM "ScopeDep" dep
      WHERE dep.key = ANY(${textArrayParam(input.keys)})
        AND dep."scopeKind" = ANY(${textArrayParam(kinds.map((reconciler) => reconciler.scope))})
        AND NOT (dep."scopeKind" = ${FIELDS_SCOPE} AND dep.key ~ '^(column|table):')
    ), found (kind, key) AS MATERIALIZED (
      SELECT found.kind, found.key FROM jsonb_to_recordset(${discovered}::jsonb) AS found(kind text, key text)
      ${sql.join(found, sql` `)}
    ), missed AS (
      SELECT dependency.kind, dependency.key, min(dependency.via) AS via
      FROM dependency
      WHERE NOT EXISTS (
        SELECT 1 FROM found WHERE found.kind = dependency.kind AND found.key = dependency.key
      ) AND NOT EXISTS (
        SELECT 1 FROM jsonb_to_recordset(${excluded}::jsonb) AS excluded(kind text, key text)
        WHERE excluded.kind = dependency.kind AND excluded.key = dependency.key
      )
      GROUP BY dependency.kind, dependency.key
    ), classified AS (
      SELECT missed.kind, missed.key, missed.via, state.stage,
        coalesce(state."mergedIntoKey" IS NOT NULL OR state.stage = ${STAGE.ended}
          OR (state.stage = ${STAGE.done} AND state.gaps = '[]'::jsonb), false) AS settled
      FROM missed
      LEFT JOIN "ScopeState" state
        ON state."scopeKind" = missed.kind AND state."scopeKey" = missed.key
    )
    SELECT kind, key, via, stage, settled, count(*) OVER () AS missed,
      count(*) FILTER (WHERE NOT settled) OVER () AS unsettled
    FROM classified
    ORDER BY settled, kind, key
    LIMIT ${SHADOW_SAMPLE}`;
}

const missRow = z.object({
  kind: z.string(),
  key: z.string(),
  via: z.string(),
  stage: z.string().nullable(),
  settled: z.boolean(),
  missed: z.coerce.number(),
  unsettled: z.coerce.number(),
});
export type ShadowMiss = z.infer<typeof missRow>;

export type ShadowMissReport = {
  readonly missed: number;
  readonly unsettled: number;
  readonly settled: number;
  /** Per scope kind and key family of the sampled misses. */
  readonly families: readonly {
    scopeKind: string;
    family: string;
    unsettled: number;
    settled: number;
  }[];
  readonly sample: readonly ShadowMiss[];
};

/** Summarize the sampled misses; the totals come from the window counts. */
export function summarizeShadowMisses(
  rows: readonly ShadowMiss[],
): ShadowMissReport | null {
  const first = rows[0];
  if (!first) return null;
  const families = new Map<
    string,
    { scopeKind: string; family: string; unsettled: number; settled: number }
  >();
  for (const row of rows) {
    const family = keyFamily(row.via);
    const id = `${row.kind}\u0000${family}`;
    const entry = families.get(id) ?? {
      scopeKind: row.kind,
      family,
      unsettled: 0,
      settled: 0,
    };
    if (row.settled) entry.settled++;
    else entry.unsettled++;
    families.set(id, entry);
  }
  return {
    missed: first.missed,
    unsettled: first.unsettled,
    settled: first.missed - first.unsettled,
    families: [...families.values()],
    sample: rows,
  };
}

/**
 * Compare and report, never failing the caller's write: the comparison runs
 * in its own savepoint under a short statement timeout, and any error is
 * logged and dropped.
 */
export async function reportShadowDiscoverMisses(
  q: Pick<RepositoryQueryClient, "execute">,
  registry: KernelRegistry,
  input: ShadowDiscoverInput,
  /** The Analytics Engine writer; the Worker's binding when omitted. */
  telemetry?: AnalyticsEngineWriter,
): Promise<ShadowMissReport | null> {
  let statement: SQL | null;
  try {
    statement = shadowDiscoverSql(registry, input);
  } catch (error) {
    log.warn("Shadow discovery could not build its comparison", {
      reason: input.reason,
      error,
    });
    return null;
  }
  if (!statement) return null;
  let report: ShadowMissReport | null;
  try {
    report = await repositorySavepoint(q, async (tx) => {
      const [{ previous } = { previous: "0" }] = decodeRows(
        await tx.execute(sql`
          SELECT current_setting('statement_timeout') AS previous,
            set_config('statement_timeout', ${`${SHADOW_TIMEOUT_MS}ms`}, true)`),
        z.object({ previous: z.string() }),
      );
      const rows = decodeRows(await tx.execute(statement), missRow);
      await tx.execute(
        sql`SELECT set_config('statement_timeout', ${previous}, true)`,
      );
      return summarizeShadowMisses(rows);
    });
  } catch (error) {
    log.warn("Shadow discovery comparison failed", {
      reason: input.reason,
      keys: input.keys.length,
      error,
    });
    return null;
  }
  if (!report) return null;
  for (const family of report.families)
    if (telemetry) recordShadowDiscoverMissMetric(family, telemetry);
    else recordShadowDiscoverMissMetric(family);
  const detail = {
    reason: input.reason,
    keys: input.keys.length,
    missed: report.missed,
    unsettled: report.unsettled,
    settled: report.settled,
    families: report.families,
    sample: report.sample.map(({ kind, key, via, stage, settled }) => ({
      kind,
      key,
      family: keyFamily(via),
      stage,
      settled,
    })),
  };
  if (report.unsettled > 0)
    log.warn("ScopeDep woke unsettled scopes discovery missed", detail);
  else log.info("ScopeDep woke settled scopes discovery missed", detail);
  return report;
}

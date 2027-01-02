import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db";
import { DERIVED_BROAD_ENTITY_ID } from "~/server/db/derived-write-schema";
import {
  derivedSink,
  type DerivedPublishOptions,
} from "~/server/generic/derived/repo/compute";

const DIRTY_LIVE_OVERLAY_LIMIT = 250;

const DIRTY_LIVE_OVERLAY_LIMIT_SQL = sql.raw(String(DIRTY_LIVE_OVERLAY_LIMIT));
const DIRTY_LIVE_OVERLAY_PROBE_LIMIT_SQL = sql.raw(
  String(DIRTY_LIVE_OVERLAY_LIMIT + 1),
);
const DERIVED_BROAD_ENTITY_ID_SQL = sql.raw(
  `'${DERIVED_BROAD_ENTITY_ID}'::uuid`,
);

/** PostgreSQL case-insensitive UUID regex literal for validating jsonb previous IDs. */
export const UUID_TEXT_REGEX_SQL = sql.raw(
  "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'",
);

const COMPUTE_NAME_PATTERN = /^[A-Za-z0-9_.:-]+$/;

function computeLiteralSql(compute: string): SQL {
  if (!COMPUTE_NAME_PATTERN.test(compute)) {
    throw new Error(`Invalid derived compute name: ${compute}`);
  }
  return sql.raw(`'${compute}'`);
}

/**
 * Shared bounded narrow dirty-child live-overlay CTE used by read-snapshot
 * overlays (`ProductReadSnapshot`, `VendorReadSnapshot`,
 * `IngredientReadSnapshot`). Probes up to `DIRTY_LIVE_OVERLAY_LIMIT + 1`
 * pending child writes per compute, drops any compute exceeding the threshold,
 * runs the caller-supplied `resolvedIdsSql` over `narrow_dirty`, and returns
 * rows only when total resolved parent IDs stay within `DIRTY_LIVE_OVERLAY_LIMIT`.
 */
export function narrowDirtyChildOverlaySql({
  computes,
  resolvedIdsSql,
}: {
  computes: readonly string[];
  resolvedIdsSql: SQL;
}): SQL {
  const computeValues = sql.join(
    computes.map((compute) => sql`(${computeLiteralSql(compute)})`),
    sql`, `,
  );
  return sql`
    WITH child_targets AS MATERIALIZED (
      SELECT c.compute, t."entityId", t.previous
      FROM (VALUES ${computeValues}) AS c(compute)
      CROSS JOIN LATERAL (
        SELECT d."entityId", d.previous
        FROM "DerivedDirtyTarget" d
        WHERE d.compute = c.compute
          AND d."entityId" <> ${DERIVED_BROAD_ENTITY_ID_SQL}
        LIMIT ${DIRTY_LIVE_OVERLAY_PROBE_LIMIT_SQL}
      ) t
    ), narrow_dirty AS MATERIALIZED (
      SELECT ct.compute, ct."entityId", ct.previous
      FROM child_targets ct
      WHERE ct.compute IN (
        SELECT compute
        FROM child_targets
        GROUP BY compute
        HAVING count(*) <= ${DIRTY_LIVE_OVERLAY_LIMIT_SQL}
      )
    ), resolved_ids AS MATERIALIZED (
      (
        ${resolvedIdsSql}
      )
      LIMIT ${DIRTY_LIVE_OVERLAY_PROBE_LIMIT_SQL}
    )
    SELECT id
    FROM resolved_ids
    WHERE (SELECT count(*) <= ${DIRTY_LIVE_OVERLAY_LIMIT_SQL} FROM resolved_ids)
  `;
}

/**
 * Bounded per-row dirty predicate combining a direct O(1) PK probe on
 * `"DerivedDirtyTarget"` for `directComputes` with an uncorrelated InitPlan
 * `ARRAY(...)` over `childOverlaySql`.
 */
export function snapshotDirtyOverlaySql({
  entityIdSql,
  directComputes,
  childOverlaySql,
}: {
  entityIdSql: SQL;
  directComputes: readonly string[];
  childOverlaySql: SQL;
}): SQL {
  const directList = sql.join(
    directComputes.map((compute) => computeLiteralSql(compute)),
    sql`, `,
  );
  return sql`(
    EXISTS (
      SELECT 1 FROM "DerivedDirtyTarget" d
      WHERE d.compute IN (${directList})
        AND d."entityId" = ${entityIdSql}
    )
    OR ${entityIdSql} = ANY (ARRAY(${childOverlaySql}))
  )`;
}

/**
 * Shorthand for a sink whose `prepare` passes IDs straight through to `publish`
 * (the common pattern for set-based snapshot/materialized refresh sinks).
 */
export function idBatchDerivedSink(
  refresh: (
    tx: Database,
    ids: readonly string[],
    options?: DerivedPublishOptions,
  ) => Promise<void>,
  preparationBatchSize = 200,
) {
  return derivedSink({
    preparationBatchSize,
    prepare: async (_db, ids) => ids,
    publish: async (tx, ids, _prepared, _followUpLimit, options) => {
      await refresh(tx, ids, options);
    },
  });
}

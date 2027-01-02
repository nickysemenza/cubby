import { entitySchema } from "@cubby/schemas/entity";
import {
  shipmentTimeBasis,
  type ShipmentEvidenceSource,
} from "@cubby/schemas/shipment-evidence";
import {
  SHIPMENT_IDENTITY_PERIOD_DAYS,
  SHIPMENT_TRACKING_GRAMMAR,
} from "@cubby/schemas/shipment-fields";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

/**
 * Shared inline PostgreSQL SQL builders for the 6 read-only `shipment_*`
 * helpers so runtime callers never invoke database-stored `shipment_*(` functions.
 *
 * Every helper preserves exact PostgreSQL 17 semantics (timezone conversion,
 * `22007`/`22008`-only invalid-datetime handling via `pg_input_error_info`,
 * strict `jsonb_array_elements` array validation, USPS routing prefix
 * normalization, recursive `Entity.mergedIntoId` carrier resolution, Email/SMS
 * window fallbacks, and ±60-day `ShipmentTrackingKey`-indexed candidate narrowing).
 */

const USPS_TRACKING_KEY_REGEX_LITERAL = `'^${SHIPMENT_TRACKING_GRAMMAR.usps.routingPrefix}(${SHIPMENT_TRACKING_GRAMMAR.usps.suffix})$'`;
const SHIPMENT_IDENTITY_PERIOD_DAYS_LITERAL = String(
  SHIPMENT_IDENTITY_PERIOD_DAYS,
);
const TIME_BASIS_ESTIMATE_SQL = sql.raw(`'${shipmentTimeBasis.enum.estimate}'`);
const TIME_KIND_INSTANT_SQL = sql.raw("'instant'");
const TIME_KIND_DATE_SQL = sql.raw("'date'");
const TIME_KIND_LOCAL_SQL = sql.raw("'local'");
const PG_TYPE_TIMESTAMPTZ_SQL = sql.raw("'timestamptz'");
const PG_TYPE_DATE_SQL = sql.raw("'date'");
const PG_ERR_INVALID_DATETIME_SQL = sql.raw("'22007'");
const PG_ERR_DATETIME_OVERFLOW_SQL = sql.raw("'22008'");
const VENDOR_ENTITY_KIND_SQL = sql.raw(`'${entitySchema.enum.vendor}'`);
const SOURCE_KIND_EMAIL_SQL = sql.raw("'email'");

export const SMS_KINDS_IN_SQL = sql.raw(
  (["sms_export", "sms_message"] satisfies ShipmentEvidenceSource["kind"][])
    .map((v) => `'${v.replaceAll("'", "''")}'`)
    .join(","),
);

/**
 * Inline SQL equivalent of `shipment_event_day(event jsonb) RETURNS date`.
 *
 * Uses PostgreSQL 16+ `pg_input_error_info(...)` inside nested `CASE`
 * expressions so ONLY `invalid_datetime_format` (`22007`) and
 * `datetime_field_overflow` (`22008`) evaluate to `NULL::date` while other
 * errors such as `22009` (`invalid_time_zone_displacement_value`) still raise.
 */
export function shipmentEventDaySql(eventExpr: SQLWrapper): SQL<string | null> {
  return sql<string | null>`(CASE
    WHEN (${eventExpr})->>'timeBasis' = ${TIME_BASIS_ESTIMATE_SQL} THEN NULL::date
    WHEN (${eventExpr})->'time'->>'kind' = ${TIME_KIND_INSTANT_SQL} THEN
      CASE WHEN (pg_input_error_info((${eventExpr})->'time'->>'value', ${PG_TYPE_TIMESTAMPTZ_SQL})).sql_error_code
        IN (${PG_ERR_INVALID_DATETIME_SQL}, ${PG_ERR_DATETIME_OVERFLOW_SQL})
        THEN NULL::date
        ELSE (((${eventExpr})->'time'->>'value')::timestamptz AT TIME ZONE 'America/Los_Angeles')::date
      END
    WHEN (${eventExpr})->'time'->>'kind' IN (${TIME_KIND_DATE_SQL}, ${TIME_KIND_LOCAL_SQL})
      AND (${eventExpr})->'time'->>'value' ~ '^\\d{4}-\\d{2}-\\d{2}($|T)' THEN
      CASE WHEN (pg_input_error_info(left((${eventExpr})->'time'->>'value', 10), ${PG_TYPE_DATE_SQL})).sql_error_code
        IN (${PG_ERR_INVALID_DATETIME_SQL}, ${PG_ERR_DATETIME_OVERFLOW_SQL})
        THEN NULL::date
        ELSE left((${eventExpr})->'time'->>'value', 10)::date
      END
    ELSE NULL::date
  END)`;
}

/**
 * Inline SQL equivalent of `shipment_tracking_key(value text) RETURNS text`.
 *
 * Strips whitespace, uppercases, and strips any USPS routing prefix matching
 * `SHIPMENT_TRACKING_GRAMMAR.usps`. Uses constant string literals (`sql.raw`)
 * so identical expressions in `SELECT` and `GROUP BY` match cleanly in Postgres.
 */
export function shipmentTrackingKeySql(
  valueExpr: SQLWrapper,
): SQL<string | null> {
  return sql<
    string | null
  >`regexp_replace(upper(regexp_replace(${valueExpr}, '[[:space:]]', '', 'g')), ${sql.raw(USPS_TRACKING_KEY_REGEX_LITERAL)}, '\\1')`;
}

/** SQL twin of `shipmentTrackingComparisonKey`: compare both sides by it. */
export const shipmentTrackingComparisonKeySql = (valueExpr: SQLWrapper) =>
  shipmentTrackingKeySql(
    sql`regexp_replace(${valueExpr}, '[^A-Za-z0-9]', '', 'g')`,
  );

/**
 * Inline SQL equivalent of `shipment_carrier_key(code text) RETURNS text`.
 *
 * Resolves a vendor shortcode through arbitrarily deep `"Entity"."mergedIntoId"`
 * chains to the canonical root vendor `id::text`, or `NULL` if unresolved.
 */
export function shipmentCarrierKeySql(
  codeExpr: SQLWrapper,
): SQL<string | null> {
  return sql<string | null>`(
    WITH RECURSIVE _shipment_carrier_identities AS (
      SELECT _e.id, _e."mergedIntoId"
      FROM "Entity" _e
      WHERE _e.shortcode = (${codeExpr}) AND _e.kind = ${VENDOR_ENTITY_KIND_SQL}
      UNION ALL
      SELECT _e.id, _e."mergedIntoId"
      FROM "Entity" _e
      JOIN _shipment_carrier_identities _i ON _e.id = _i."mergedIntoId"
    )
    SELECT id::text
    FROM _shipment_carrier_identities
    WHERE "mergedIntoId" IS NULL
    LIMIT 1
  )`;
}

/**
 * Inline SQL equivalent of `shipment_tracking_refs(p_id uuid) RETURNS jsonb`.
 *
 * Produces a JSONB array of `{ trackingNumber, carrier }` pairs for a Shipment's
 * primary tracking number and all `extraTrackingNumbers` entries, with canonical
 * normalized tracking keys and canonical merged vendor IDs.
 */
export function shipmentTrackingRefsSql(
  shipmentIdExpr: SQLWrapper,
): SQL<unknown> {
  return sql`(
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'trackingNumber', ${shipmentTrackingKeySql(sql`_r.number`)},
      'carrier', ${shipmentCarrierKeySql(sql`_r.carrier`)}
    )), '[]'::jsonb)
    FROM "Shipment" _s
    LEFT JOIN "Vendor" _v ON _v.id = _s."carrierId"
    CROSS JOIN LATERAL (
      SELECT _s."trackingNumber" AS number, _v.shortcode AS carrier
      UNION ALL
      SELECT _ref->>'trackingNumber', _ref->>'carrierId'
      FROM jsonb_array_elements(_s."extraTrackingNumbers") _ref
    ) _r
    WHERE _s.id = (${shipmentIdExpr})
      AND nullif(regexp_replace(_r.number, '[[:space:]]', '', 'g'), '') IS NOT NULL
  )`;
}

/**
 * Inline SQL derived-table equivalent of `shipment_identity_window(p_id uuid)`
 * returning one row `(first_day date, last_day date)`.
 *
 * Evaluates live (`supersededById IS NULL`) `"ShipmentObservation"` event days,
 * falling back to linked `"Email"."receivedAt"` (America/Los_Angeles) or SMS
 * `source->'sentAt'` days when no stated event day is present.
 *
 * When referencing an outer table column inside `shipmentIdExpr`, place
 * `LATERAL` before this subquery in `FROM` / `JOIN`.
 */
export function shipmentIdentityWindowSql(shipmentIdExpr: SQLWrapper): SQL {
  const eventDay = shipmentEventDaySql(sql`_o.event`);
  const smsSentDay = shipmentEventDaySql(
    sql`jsonb_build_object('time', _c.source->'sentAt')`,
  );
  return sql`(
    SELECT
      coalesce(min(${eventDay}), min(_n.day)) AS first_day,
      coalesce(max(${eventDay}), max(_n.day)) AS last_day
    FROM "ShipmentObservation" _o
    JOIN "ShipmentSourceCapture" _c ON _c.id = _o."sourceCaptureId"
    LEFT JOIN "Email" _e ON _e.id = _c."emailId"
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN _c.source->>'kind' = ${SOURCE_KIND_EMAIL_SQL}
          THEN (_e."receivedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::date
        WHEN _c.source->>'kind' IN ('sms_export', 'sms_message')
          THEN ${smsSentDay}
      END AS day
    ) _n
    WHERE _o."shipmentId" = (${shipmentIdExpr})
      AND _o."supersededById" IS NULL
  )`;
}

const shipmentIdentityWindowRow = z.object({
  first: z.string().nullable(),
  last: z.string().nullable(),
});

/** Load a Shipment's `[first, last]` identity date window via {@link shipmentIdentityWindowSql}. */
export async function loadShipmentIdentityWindow(
  db: Database,
  shipmentId: string,
): Promise<{ first: string | null; last: string | null }> {
  const rows = await repositoryQueries(db).execute(
    sql`SELECT first_day::text AS first, last_day::text AS last FROM ${shipmentIdentityWindowSql(sql`${shipmentId}::uuid`)} w`,
    "objects",
  );
  return shipmentIdentityWindowRow.parse(rows[0]);
}

/**
 * Inline SQL derived-table equivalent of
 * `shipment_identity_candidates(p_refs jsonb, p_first date, p_last date)`
 * returning `(id uuid, shortcode text, purchase_id uuid, first_day date, last_day date, carrier_conflict boolean)`.
 *
 * Preserves the exact `MATERIALIZED` `_probe` + `_matched_shipments` btree
 * lookup on `"ShipmentTrackingKey"` (`ShipmentTrackingKey_trackingKey_shipment_idx`)
 * followed by `"Shipment_pkey"` probe, ±60-day overlap check, and canonical
 * carrier-conflict aggregation.
 *
 * When referencing outer query columns inside `refsExpr`, `firstDayExpr`, or
 * `lastDayExpr`, place `LATERAL` before this subquery in `FROM` / `JOIN`.
 */
export function shipmentIdentityCandidatesSql(
  refsExpr: SQLWrapper,
  firstDayExpr: SQLWrapper,
  lastDayExpr: SQLWrapper,
): SQL {
  return sql`(
    WITH _params AS MATERIALIZED (
      SELECT
        (${refsExpr})::jsonb AS p_refs,
        (${firstDayExpr})::date AS p_first,
        (${lastDayExpr})::date AS p_last
    ),
    _probe AS MATERIALIZED (
      SELECT
        ${shipmentTrackingKeySql(sql`_b->>'trackingNumber'`)} AS tracking_key,
        _b->>'carrier' AS carrier_key
      FROM _params _pr
      CROSS JOIN LATERAL jsonb_array_elements(_pr.p_refs) _b
      WHERE nullif(regexp_replace(_b->>'trackingNumber', '[[:space:]]', '', 'g'), '') IS NOT NULL
    ),
    _matched_shipments AS MATERIALIZED (
      SELECT DISTINCT _k."shipmentId" AS id
      FROM "ShipmentTrackingKey" _k
      WHERE _k."trackingKey" = ANY(ARRAY(
        SELECT DISTINCT _p.tracking_key
        FROM _probe _p
        WHERE _p.tracking_key IS NOT NULL AND _p.tracking_key <> ''
      ))
    )
    SELECT
      _cs.id AS id,
      _cs.shortcode AS shortcode,
      _cs."purchaseId" AS purchase_id,
      _cw.first_day AS first_day,
      _cw.last_day AS last_day,
      (bool_or(_ca->>'carrier' IS NOT NULL AND _cp.carrier_key IS NOT NULL AND _ca->>'carrier' <> _cp.carrier_key)
        AND NOT coalesce(bool_or(_ca->>'carrier' = _cp.carrier_key), false)) AS carrier_conflict
    FROM "Shipment" _cs
    CROSS JOIN _params _cpr
    CROSS JOIN LATERAL ${shipmentIdentityWindowSql(sql`_cs.id`)} _cw
    CROSS JOIN LATERAL jsonb_array_elements(${shipmentTrackingRefsSql(sql`_cs.id`)}) _ca
    JOIN _probe _cp ON _ca->>'trackingNumber' = _cp.tracking_key
    WHERE _cs.id = ANY(ARRAY(SELECT _ms.id FROM _matched_shipments _ms))
      AND ${notDeleted("_cs")}
      AND (_cpr.p_first IS NULL OR _cw.first_day IS NULL OR
        (_cpr.p_first <= _cw.last_day + ${sql.raw(SHIPMENT_IDENTITY_PERIOD_DAYS_LITERAL)}
          AND _cw.first_day <= _cpr.p_last + ${sql.raw(SHIPMENT_IDENTITY_PERIOD_DAYS_LITERAL)}))
    GROUP BY _cs.id, _cs.shortcode, _cs."purchaseId", _cw.first_day, _cw.last_day
  )`;
}

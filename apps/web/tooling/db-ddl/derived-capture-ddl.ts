import {
  derivedCaptureTables,
  membershipKey,
  type DerivedCaptureTable,
} from "../../src/server/db/derived-capture";
import { DERIVED_BROAD_ENTITY_ID } from "../../src/server/db/derived-write-schema";

const textArray = (values: readonly string[]) =>
  `{${values.map((value) => `"${value}"`).join(",")}}`;

/** Past this many rows one statement records its table broadly instead of by ID. */
const DERIVED_CAPTURE_MAX_IDS = 1000;
/**
 * A bulk update proven to leave every row's owner in place is still recorded
 * by ID up to this many rows. Each pending row lengthens the digest every
 * publication checks, and a drain takes 1,000 of them, so a larger one sweeps.
 */
const DERIVED_CAPTURE_MAX_OWNED_IDS = 10_000;
/** The columns such an update may change. */
const OWNER_STABLE_COLUMNS = ["reason", "updatedAt"];

/**
 * Statement-level capture of writes to declared derived inputs. Each
 * statement that changes a watched column coalesces dirty targets into
 * `"DerivedDirtyTarget"` by PK `(compute, entityId)` in the writer's own
 * transaction, preventing append-only queue flooding while retaining merged
 * changed-column lists and prior match-column values for reparenting.
 * A table with `ownerKinds` also records a bulk update by ID when the
 * transition rows prove it moved no owner: only owner-stable columns changed,
 * no row changed its `id`, and every owner is of a declared kind. Its rows
 * carry no prior values, because their current owner is their only one, and
 * a `DerivedWriteReceipt` tracks what refreshing the owners does.
 * Derived publishers turn capture off (`cubby.derived_capture = 'off'`);
 * every value they change is reached through `dependsOn` instead.
 */
const captureFunctionDdl =
  () => `CREATE OR REPLACE FUNCTION derived_merge_previous(a jsonb, b jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN a IS NULL THEN b
    WHEN b IS NULL THEN a
    ELSE (
      SELECT jsonb_object_agg(k, merged_vals)
      FROM (
        SELECT k, jsonb_agg(DISTINCT elem) AS merged_vals
        FROM (
          SELECT j.key AS k, arr.elem AS elem
          FROM jsonb_each(a) AS j(key, val) CROSS JOIN LATERAL jsonb_array_elements(j.val) AS arr(elem)
          UNION ALL
          SELECT j.key AS k, arr.elem AS elem
          FROM jsonb_each(b) AS j(key, val) CROSS JOIN LATERAL jsonb_array_elements(j.val) AS arr(elem)
        ) combined
        GROUP BY k
      ) grouped
    )
  END;
$$;

CREATE OR REPLACE FUNCTION derived_capture() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  watched text[] := CASE WHEN TG_ARGV[0] = '*' THEN NULL ELSE TG_ARGV[0]::text[] END;
  ignored text[] := TG_ARGV[1]::text[];
  matched text[] := TG_ARGV[2]::text[];
  owner_kinds text[] := TG_ARGV[3]::text[];
  by_owner boolean := false;
  moved_ids boolean := false;
  written uuid[];
  changed text[];
  prior jsonb;
  target_compute text := 'table:' || TG_TABLE_NAME;
  write_op text := lower(TG_OP);
BEGIN
  IF current_setting('cubby.derived_capture', true) = 'off' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT n.id) INTO written FROM derived_new n;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT o.id) INTO written FROM derived_old o;
  ELSE
    WITH pairs AS MATERIALIZED (
      SELECT n.id, o.id AS old_id, to_jsonb(n) AS after, to_jsonb(o) AS before
      FROM derived_new n LEFT JOIN derived_old o ON o.id = n.id
    ), diff AS (
      SELECT p.id, field.key
      FROM pairs p CROSS JOIN LATERAL jsonb_each(p.after) AS field(key, value)
      WHERE p.old_id IS NOT NULL
        AND p.after IS DISTINCT FROM p.before
        AND p.before -> field.key IS DISTINCT FROM field.value
        AND field.key <> ALL(ignored)
        AND (watched IS NULL OR field.key = ANY(watched))
    )
    SELECT d.written, d.changed, m.moved
    INTO written, changed, moved_ids
    FROM (
      SELECT array_agg(DISTINCT diff.id) AS written, array_agg(DISTINCT diff.key) AS changed
      FROM diff
    ) d
    CROSS JOIN (
      SELECT EXISTS (SELECT 1 FROM pairs WHERE old_id IS NULL) AS moved
    ) m;
  END IF;
  IF written IS NULL AND NOT moved_ids THEN
    RETURN NULL;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('cubby:derived-src:' || TG_TABLE_NAME));
  IF owner_kinds IS NOT NULL AND NOT moved_ids
    AND cardinality(written) BETWEEN ${DERIVED_CAPTURE_MAX_IDS + 1} AND ${DERIVED_CAPTURE_MAX_OWNED_IDS}
    AND 'reason' = ANY(changed) AND changed <@ '${textArray(OWNER_STABLE_COLUMNS)}'::text[] THEN
    SELECT COALESCE(bool_and(n."entityKind" = ANY(owner_kinds)), false)
    INTO by_owner
    FROM derived_new n;
  END IF;
  IF NOT by_owner AND TG_OP <> 'INSERT' AND cardinality(matched) > 0 THEN
    SELECT jsonb_object_agg(seen.key, seen.values) INTO prior FROM (
      SELECT m.key, jsonb_agg(DISTINCT v.value #>> '{}') AS values
      FROM derived_old o CROSS JOIN unnest(matched) AS m(key)
      CROSS JOIN LATERAL jsonb_path_query(to_jsonb(o), ('$.' || m.key)::jsonpath) AS v(value)
      WHERE (moved_ids OR o.id = ANY(written)) AND jsonb_typeof(v.value) <> 'null'
      GROUP BY m.key
    ) seen;
  END IF;
  IF by_owner THEN
    WITH owner AS MATERIALIZED (
      SELECT DISTINCT n."entityId" AS id, n."entityKind" AS kind
      FROM derived_new n JOIN unnest(written) AS w(id) ON w.id = n.id
    ), receipt AS (
      INSERT INTO "DerivedWriteReceipt" ("table", columns, xid, rows, owners, affected)
      SELECT TG_TABLE_NAME, changed, pg_current_xact_id(), cardinality(written),
        jsonb_object_agg(k.kind, k.owners), sum(k.owners)
      FROM (SELECT kind, count(*) AS owners FROM owner GROUP BY kind) k
      RETURNING id
    )
    INSERT INTO "DerivedWriteReceiptTarget" ("entityId", "receiptId", kind)
    SELECT owner.id, receipt.id, owner.kind FROM owner CROSS JOIN receipt;
  END IF;
  IF moved_ids OR (cardinality(written) > ${DERIVED_CAPTURE_MAX_IDS} AND NOT by_owner) THEN
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, columns, previous, "dirtyAt")
    VALUES (
      target_compute,
      '${DERIVED_BROAD_ENTITY_ID}'::uuid,
      write_op,
      CASE WHEN moved_ids THEN NULL ELSE changed END,
      prior,
      clock_timestamp()
    )
    ON CONFLICT (compute, "entityId") DO UPDATE SET
      op = CASE WHEN "DerivedDirtyTarget".op = 'insert' OR EXCLUDED.op = 'insert' THEN 'insert' ELSE EXCLUDED.op END,
      columns = CASE
        WHEN "DerivedDirtyTarget".columns IS NULL OR EXCLUDED.columns IS NULL THEN NULL
        ELSE ARRAY(SELECT DISTINCT unnest("DerivedDirtyTarget".columns || EXCLUDED.columns))
      END,
      previous = derived_merge_previous("DerivedDirtyTarget".previous, EXCLUDED.previous),
      version = DEFAULT,
      "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt");
  ELSE
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, columns, previous, "dirtyAt")
    SELECT
      target_compute,
      id,
      write_op,
      changed,
      prior,
      clock_timestamp()
    FROM unnest(written) AS id
    ON CONFLICT (compute, "entityId") DO UPDATE SET
      op = CASE WHEN "DerivedDirtyTarget".op = 'insert' OR EXCLUDED.op = 'insert' THEN 'insert' ELSE EXCLUDED.op END,
      columns = CASE
        WHEN "DerivedDirtyTarget".columns IS NULL OR EXCLUDED.columns IS NULL THEN NULL
        ELSE ARRAY(SELECT DISTINCT unnest("DerivedDirtyTarget".columns || EXCLUDED.columns))
      END,
      previous = derived_merge_previous("DerivedDirtyTarget".previous, EXCLUDED.previous),
      version = DEFAULT,
      "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt");
  END IF;
  RAISE NOTICE 'cubby.derived_write';
  RETURN NULL;
END $$;`;

/** Every receipt with its counts so far; `pending` owners still hold a target row. */
const receiptStatusDdl =
  () => `CREATE OR REPLACE VIEW "DerivedWriteReceiptStatus" AS
SELECT r.id, r."table", r.columns, r.rows, r.owners, r.affected,
  s.changed + s.unchanged + s.removed AS checked,
  s.changed, s.unchanged, s.removed, s.superseded, s.shared,
  r.affected - s.changed - s.unchanged - s.removed - s.superseded AS pending,
  r."createdAt"
FROM "DerivedWriteReceipt" r CROSS JOIN LATERAL (
  SELECT coalesce(sum(changed), 0) AS changed, coalesce(sum(unchanged), 0) AS unchanged,
    coalesce(sum(removed), 0) AS removed, coalesce(sum(superseded), 0) AS superseded,
    coalesce(sum(shared), 0) AS shared
  FROM "DerivedWriteReceiptSettlement" WHERE "receiptId" = r.id
) s;`;

const triggerDdl = (
  table: string,
  { watched, ignored, previous, ownerKinds }: DerivedCaptureTable,
) => {
  const args = `'${watched ? textArray(watched) : "*"}', '${textArray(ignored)}', '${textArray(previous)}'`;
  const events = [
    ["insert", "INSERT", "NEW TABLE AS derived_new"],
    ["update", "UPDATE", "OLD TABLE AS derived_old NEW TABLE AS derived_new"],
    ["delete", "DELETE", "OLD TABLE AS derived_old"],
  ] as const;
  return events
    .map(
      ([suffix, event, referencing]) =>
        `CREATE OR REPLACE TRIGGER "${table}_derived_capture_${suffix}" AFTER ${event} ON "${table}" REFERENCING ${referencing} FOR EACH STATEMENT EXECUTE FUNCTION derived_capture(${args}${ownerKinds && event === "UPDATE" ? `, '${textArray(ownerKinds)}'` : ""});`,
    )
    .join("\n");
};

/**
 * The capture function, one trigger per event on every SQL-captured input
 * table, and the receipt view. Membership tables (currently
 * `"TransactionImportRecord"`) are captured directly by their AST-guarded
 * application writer rather than `derived_membership_*` SQL triggers.
 */
export function derivedCaptureDdl(): string {
  return [
    captureFunctionDdl(),
    ...[...derivedCaptureTables()]
      .filter(([table]) => !membershipKey(table))
      .map(([table, capture]) => triggerDdl(table, capture)),
    receiptStatusDdl(),
  ].join("\n\n");
}

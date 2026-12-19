import {
  derivedCaptureTables,
  membershipKey,
} from "../../src/server/db/derived-capture";
import { DERIVED_BROAD_ENTITY_ID } from "../../src/server/db/derived-write-schema";

/** Past this many rows one statement records its table broadly instead of by ID. */
const DERIVED_CAPTURE_MAX_IDS = 1000;

/**
 * Statement-level capture of writes to declared derived inputs. Each
 * statement that changes a watched column coalesces dirty targets into
 * `"DerivedDirtyTarget"` by PK `(compute, entityId)` in the writer's own
 * transaction, preventing append-only queue flooding while retaining merged
 * changed-column lists and prior match-column values for reparenting.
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
      SELECT n.id, to_jsonb(n) AS after, to_jsonb(o) AS before
      FROM derived_new n JOIN derived_old o ON o.id = n.id
    ), diff AS (
      SELECT p.id, field.key
      FROM pairs p CROSS JOIN LATERAL jsonb_each(p.after) AS field(key, value)
      WHERE p.after IS DISTINCT FROM p.before
        AND p.before -> field.key IS DISTINCT FROM field.value
        AND field.key <> ALL(ignored)
        AND (watched IS NULL OR field.key = ANY(watched))
    )
    SELECT array_agg(DISTINCT diff.id), array_agg(DISTINCT diff.key)
    INTO written, changed FROM diff;
  END IF;
  IF written IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('cubby:derived-src:' || TG_TABLE_NAME));
  IF TG_OP <> 'INSERT' AND cardinality(matched) > 0 THEN
    SELECT jsonb_object_agg(seen.key, seen.values) INTO prior FROM (
      SELECT m.key, jsonb_agg(DISTINCT v.value #>> '{}') AS values
      FROM derived_old o CROSS JOIN unnest(matched) AS m(key)
      CROSS JOIN LATERAL jsonb_path_query(to_jsonb(o), ('$.' || m.key)::jsonpath) AS v(value)
      WHERE o.id = ANY(written) AND jsonb_typeof(v.value) <> 'null'
      GROUP BY m.key
    ) seen;
  END IF;
  IF cardinality(written) > ${DERIVED_CAPTURE_MAX_IDS} THEN
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, columns, previous, "dirtyAt")
    VALUES (
      target_compute,
      '${DERIVED_BROAD_ENTITY_ID}'::uuid,
      write_op,
      changed,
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

const textArray = (values: readonly string[]) =>
  `{${values.map((value) => `"${value}"`).join(",")}}`;

// Both ends of a changed membership matter. The normal row trigger joins
// old and new on id, which would lose one side of a repointed composite key.
const membershipDdl = (table: string, key: string) => {
  const events = [
    [
      "insert",
      "INSERT",
      "NEW TABLE AS derived_new",
      "SELECT * FROM derived_new",
    ],
    [
      "delete",
      "DELETE",
      "OLD TABLE AS derived_old",
      "SELECT * FROM derived_old",
    ],
    [
      "update",
      "UPDATE",
      "OLD TABLE AS derived_old NEW TABLE AS derived_new",
      "SELECT * FROM derived_old UNION ALL SELECT * FROM derived_new",
    ],
  ] as const;
  return events
    .map(
      ([
        suffix,
        event,
        refs,
        rows,
      ]) => `CREATE OR REPLACE FUNCTION derived_membership_${suffix}() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('cubby.derived_capture', true) = 'off' THEN
    RETURN NULL;
  END IF;
  INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, previous, "dirtyAt")
  WITH affected AS MATERIALIZED (
    SELECT DISTINCT "${key}", "importId" FROM (${rows}) changed
  ), bounded AS (
    SELECT count(*) <= ${DERIVED_CAPTURE_MAX_IDS} AS narrow FROM affected
  )
  SELECT 'table:' || TG_TABLE_NAME, "${key}", 'insert',
    jsonb_build_object('importId', jsonb_agg(DISTINCT "importId")), clock_timestamp()
  FROM affected, bounded WHERE narrow
  GROUP BY "${key}"
  UNION ALL
  SELECT 'table:' || TG_TABLE_NAME, '${DERIVED_BROAD_ENTITY_ID}'::uuid, 'insert',
    NULL::jsonb, clock_timestamp() FROM bounded WHERE NOT narrow
  ORDER BY 2
  ON CONFLICT (compute, "entityId") DO UPDATE SET
    op = 'insert', columns = NULL, version = DEFAULT,
    previous = derived_merge_previous("DerivedDirtyTarget".previous, EXCLUDED.previous),
    "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt");
  IF FOUND THEN
    PERFORM pg_advisory_xact_lock_shared(hashtext('cubby:derived-src:' || TG_TABLE_NAME));
    RAISE NOTICE 'cubby.derived_write';
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER "${table}_derived_capture_${suffix}" AFTER ${event} ON "${table}" REFERENCING ${refs} FOR EACH STATEMENT EXECUTE FUNCTION derived_membership_${suffix}();`,
    )
    .join("\n");
};

const triggerDdl = (
  table: string,
  watched: readonly string[] | null,
  ignored: readonly string[],
  previous: readonly string[],
) => {
  const key = membershipKey(table);
  if (key) return membershipDdl(table, key);
  const args = `'${watched ? textArray(watched) : "*"}', '${textArray(ignored)}', '${textArray(previous)}'`;
  const events = [
    ["insert", "INSERT", "NEW TABLE AS derived_new"],
    ["update", "UPDATE", "OLD TABLE AS derived_old NEW TABLE AS derived_new"],
    ["delete", "DELETE", "OLD TABLE AS derived_old"],
  ] as const;
  return events
    .map(
      ([suffix, event, referencing]) =>
        `CREATE OR REPLACE TRIGGER "${table}_derived_capture_${suffix}" AFTER ${event} ON "${table}" REFERENCING ${referencing} FOR EACH STATEMENT EXECUTE FUNCTION derived_capture(${args});`,
    )
    .join("\n");
};

/** The capture function and one trigger per event on every captured input table. */
export function derivedCaptureDdl(): string {
  return [
    captureFunctionDdl(),
    ...[...derivedCaptureTables()].map(([table, capture]) =>
      triggerDdl(table, capture.watched, capture.ignored, capture.previous),
    ),
  ].join("\n\n");
}

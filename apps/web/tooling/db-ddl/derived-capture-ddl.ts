import { derivedCaptureTables } from "../../src/server/db/derived-capture";

/** Past this many rows one statement records its table broadly instead of by ID. */
export const DERIVED_CAPTURE_MAX_IDS = 1000;

/**
 * Statement-level capture of writes to declared derived inputs. Each
 * statement that changes a watched column appends one `DerivedWrite` row in
 * the writer's own transaction, so a write commits with the record of the
 * refresh it owes, whichever code path made it. The derived publishers turn
 * capture off for their own transaction (`cubby.derived_capture`); every
 * value they change is reached through `dependsOn` instead.
 */
const captureFunctionDdl =
  () => `CREATE OR REPLACE FUNCTION derived_capture() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  watched text[] := CASE WHEN TG_ARGV[0] = '*' THEN NULL ELSE TG_ARGV[0]::text[] END;
  ignored text[] := TG_ARGV[1]::text[];
  matched text[] := TG_ARGV[2]::text[];
  written uuid[];
  changed text[];
  prior jsonb;
BEGIN
  IF current_setting('cubby.derived_capture', true) = 'off' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(n.id) INTO written FROM derived_new n;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(o.id) INTO written FROM derived_old o;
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
  IF TG_OP <> 'INSERT' AND cardinality(matched) > 0 THEN
    SELECT jsonb_object_agg(seen.key, seen.values) INTO prior FROM (
      SELECT m.key, jsonb_agg(DISTINCT v.value #>> '{}') AS values
      FROM derived_old o CROSS JOIN unnest(matched) AS m(key)
      CROSS JOIN LATERAL jsonb_path_query(to_jsonb(o), ('$.' || m.key)::jsonpath) AS v(value)
      WHERE o.id = ANY(written) AND jsonb_typeof(v.value) <> 'null'
      GROUP BY m.key
    ) seen;
  END IF;
  INSERT INTO "DerivedWrite" ("table", op, ids, columns, previous)
  VALUES (
    TG_TABLE_NAME,
    lower(TG_OP),
    CASE WHEN cardinality(written) > ${DERIVED_CAPTURE_MAX_IDS} THEN NULL ELSE written END,
    changed,
    prior
  );
  RAISE NOTICE 'cubby.derived_write';
  RETURN NULL;
END $$;`;

const textArray = (values: readonly string[]) =>
  `{${values.map((value) => `"${value}"`).join(",")}}`;

const triggerDdl = (
  table: string,
  watched: readonly string[] | null,
  ignored: readonly string[],
  previous: readonly string[],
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

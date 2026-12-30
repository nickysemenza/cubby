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
    AND cardinality(written) BETWEEN 1001 AND 10000
    AND 'reason' = ANY(changed) AND changed <@ '{"reason","updatedAt"}'::text[] THEN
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
  IF moved_ids OR (cardinality(written) > 1000 AND NOT by_owner) THEN
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, columns, previous, "dirtyAt")
    VALUES (
      target_compute,
      '00000000-0000-0000-0000-000000000000'::uuid,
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
END $$;

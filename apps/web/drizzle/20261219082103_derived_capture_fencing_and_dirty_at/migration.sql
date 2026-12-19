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
  IF cardinality(written) > 1000 THEN
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, columns, previous, "dirtyAt")
    VALUES (
      target_compute,
      '00000000-0000-0000-0000-000000000000'::uuid,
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
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION derived_membership_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('cubby.derived_capture', true) = 'off' THEN
    RETURN NULL;
  END IF;
  INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, previous, "dirtyAt")
  WITH affected AS MATERIALIZED (
    SELECT DISTINCT "statementRowId", "importId" FROM (SELECT * FROM derived_new) changed
  ), bounded AS (
    SELECT count(*) <= 1000 AS narrow FROM affected
  )
  SELECT 'table:' || TG_TABLE_NAME, "statementRowId", 'insert',
    jsonb_build_object('importId', jsonb_agg(DISTINCT "importId")), clock_timestamp()
  FROM affected, bounded WHERE narrow
  GROUP BY "statementRowId"
  UNION ALL
  SELECT 'table:' || TG_TABLE_NAME, '00000000-0000-0000-0000-000000000000'::uuid, 'insert',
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
--> statement-breakpoint
CREATE OR REPLACE FUNCTION derived_membership_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('cubby.derived_capture', true) = 'off' THEN
    RETURN NULL;
  END IF;
  INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, previous, "dirtyAt")
  WITH affected AS MATERIALIZED (
    SELECT DISTINCT "statementRowId", "importId" FROM (SELECT * FROM derived_old) changed
  ), bounded AS (
    SELECT count(*) <= 1000 AS narrow FROM affected
  )
  SELECT 'table:' || TG_TABLE_NAME, "statementRowId", 'insert',
    jsonb_build_object('importId', jsonb_agg(DISTINCT "importId")), clock_timestamp()
  FROM affected, bounded WHERE narrow
  GROUP BY "statementRowId"
  UNION ALL
  SELECT 'table:' || TG_TABLE_NAME, '00000000-0000-0000-0000-000000000000'::uuid, 'insert',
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
--> statement-breakpoint
CREATE OR REPLACE FUNCTION derived_membership_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('cubby.derived_capture', true) = 'off' THEN
    RETURN NULL;
  END IF;
  INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, previous, "dirtyAt")
  WITH affected AS MATERIALIZED (
    SELECT DISTINCT "statementRowId", "importId" FROM (SELECT * FROM derived_old UNION ALL SELECT * FROM derived_new) changed
  ), bounded AS (
    SELECT count(*) <= 1000 AS narrow FROM affected
  )
  SELECT 'table:' || TG_TABLE_NAME, "statementRowId", 'insert',
    jsonb_build_object('importId', jsonb_agg(DISTINCT "importId")), clock_timestamp()
  FROM affected, bounded WHERE narrow
  GROUP BY "statementRowId"
  UNION ALL
  SELECT 'table:' || TG_TABLE_NAME, '00000000-0000-0000-0000-000000000000'::uuid, 'insert',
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

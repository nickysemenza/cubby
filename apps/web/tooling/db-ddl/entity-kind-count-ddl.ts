/**
 * Statement-level triggers on `"Entity"` that append lock-free live-count deltas
 * into `"EntityKindCountDelta"` (zero hot-row contention or cross-kind deadlocks,
 * zero writes on updates that do not toggle `"deletedAt"`). Readers sum the
 * compacted `"EntityKindCount"` base + uncompacted deltas under MVCC, and
 * `compactEntityKindCounts` periodically folds deltas into `"EntityKindCount"`.
 */
export function entityKindCountDdl(): string {
  return `CREATE OR REPLACE FUNCTION entity_kind_count_on_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('cubby.app_entity_kind_count', true) = 'on' THEN
    RETURN NULL;
  END IF;
  INSERT INTO "EntityKindCountDelta" (kind, delta)
  SELECT kind, count(*)::int
  FROM new_rows
  WHERE "deletedAt" IS NULL
  GROUP BY kind;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION entity_kind_count_on_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('cubby.app_entity_kind_count', true) = 'on' THEN
    RETURN NULL;
  END IF;
  INSERT INTO "EntityKindCountDelta" (kind, delta)
  SELECT kind, -count(*)::int
  FROM old_rows
  WHERE "deletedAt" IS NULL
  GROUP BY kind;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION entity_kind_count_on_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('cubby.app_entity_kind_count', true) = 'on' THEN
    RETURN NULL;
  END IF;
  INSERT INTO "EntityKindCountDelta" (kind, delta)
  SELECT kind, sum(delta)::int
  FROM (
    SELECT kind, -1 AS delta FROM old_rows WHERE "deletedAt" IS NULL
    UNION ALL
    SELECT kind, 1 AS delta FROM new_rows WHERE "deletedAt" IS NULL
  ) changes
  GROUP BY kind
  HAVING sum(delta) <> 0;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS "Entity_kind_count_insert" ON "Entity";
CREATE TRIGGER "Entity_kind_count_insert" AFTER INSERT ON "Entity"
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION entity_kind_count_on_insert();

DROP TRIGGER IF EXISTS "Entity_kind_count_delete" ON "Entity";
CREATE TRIGGER "Entity_kind_count_delete" AFTER DELETE ON "Entity"
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION entity_kind_count_on_delete();

DROP TRIGGER IF EXISTS "Entity_kind_count_update" ON "Entity";
CREATE TRIGGER "Entity_kind_count_update" AFTER UPDATE ON "Entity"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION entity_kind_count_on_update();`;
}

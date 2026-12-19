-- Online handoff guard for Wave C2d-1: skip trigger delta emission when an
-- owning app writer sets transaction-local `cubby.app_entity_kind_count = 'on'`.
-- Predecessor Workers leave the GUC unset and keep trigger maintenance active
-- until the successor Worker deploys and Wave C2d-2 drops the triggers.
CREATE OR REPLACE FUNCTION entity_kind_count_on_insert() RETURNS trigger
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

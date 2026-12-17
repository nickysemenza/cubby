-- Refresh quality projections when their declared inputs change.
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
    "dirtyAt" = clock_timestamp();
  IF FOUND THEN RAISE NOTICE 'cubby.derived_write'; END IF;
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
    "dirtyAt" = clock_timestamp();
  IF FOUND THEN RAISE NOTICE 'cubby.derived_write'; END IF;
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
    "dirtyAt" = clock_timestamp();
  IF FOUND THEN RAISE NOTICE 'cubby.derived_write'; END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "DeviceInstall_derived_capture_insert" AFTER INSERT ON "DeviceInstall" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "DeviceInstall_derived_capture_update" AFTER UPDATE ON "DeviceInstall" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "DeviceInstall_derived_capture_delete" AFTER DELETE ON "DeviceInstall" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShopOrder_derived_capture_insert" AFTER INSERT ON "ShopOrder" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"linkedPurchaseId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShopOrder_derived_capture_update" AFTER UPDATE ON "ShopOrder" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"linkedPurchaseId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShopOrder_derived_capture_delete" AFTER DELETE ON "ShopOrder" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"linkedPurchaseId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "TransactionImportRecord_derived_capture_insert" AFTER INSERT ON "TransactionImportRecord" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_membership_insert();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "TransactionImportRecord_derived_capture_delete" AFTER DELETE ON "TransactionImportRecord" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_membership_delete();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "TransactionImportRecord_derived_capture_update" AFTER UPDATE ON "TransactionImportRecord" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_membership_update();

/**
 * Trigger keeping typed `RunOperation.targetEntityId`, `targetEntityKind`, and
 * `hasMailOutcome` synchronized with `result` on every insert or update.
 */
export function runOperationTargetDdl(): string {
  return `CREATE OR REPLACE FUNCTION run_operation_sync_target() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  raw_target_id text;
BEGIN
  IF NEW.result IS NULL OR jsonb_typeof(NEW.result) <> 'object' THEN
    NEW."targetEntityId" := NULL;
    NEW."targetEntityKind" := NULL;
    NEW."hasMailOutcome" := false;
    RETURN NEW;
  END IF;

  raw_target_id := NEW.result #>> '{target,entityId}';
  IF raw_target_id IS NOT NULL AND raw_target_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    NEW."targetEntityId" := raw_target_id::uuid;
  ELSE
    NEW."targetEntityId" := NULL;
  END IF;

  NEW."targetEntityKind" := NULLIF(NEW.result #>> '{target,entityKind}', '');
  NEW."hasMailOutcome" := (NEW.result ? 'mailOutcome') AND jsonb_typeof(NEW.result -> 'mailOutcome') <> 'null';
  RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER "RunOperation_sync_target"
  BEFORE INSERT OR UPDATE OF result ON "RunOperation"
  FOR EACH ROW EXECUTE FUNCTION run_operation_sync_target();`;
}

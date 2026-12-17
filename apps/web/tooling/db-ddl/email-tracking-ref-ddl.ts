/**
 * Synchronous triggers maintaining `"EmailTrackingRef"` from
 * `"Email"."trackingKeys"` and `"Email"."funnelPreviewState"` from
 * `"EmailCandidateObservation"`.
 */
export function emailTrackingRefDdl(): string {
  return `CREATE OR REPLACE FUNCTION email_tracking_ref_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."trackingKeys" IS NOT DISTINCT FROM OLD."trackingKeys" THEN
    RETURN NULL;
  END IF;
  DELETE FROM "EmailTrackingRef" WHERE "emailId" = NEW.id;
  IF NEW."trackingKeys" IS NOT NULL AND jsonb_typeof(NEW."trackingKeys") = 'array' THEN
    INSERT INTO "EmailTrackingRef" ("emailId", "normalizedNumber", carrier)
    SELECT
      NEW.id,
      norm.normalized_number,
      min(norm.carrier)
    FROM (
      SELECT
        upper(regexp_replace(coalesce(entry->>'number', ''), '[^A-Za-z0-9]', '', 'g')) AS normalized_number,
        NULLIF(btrim(entry->>'carrier'), '') AS carrier
      FROM jsonb_array_elements(NEW."trackingKeys") AS entry
    ) norm
    WHERE length(norm.normalized_number) >= 8
    GROUP BY norm.normalized_number
    ON CONFLICT ("emailId", "normalizedNumber") DO UPDATE SET
      carrier = COALESCE(EXCLUDED.carrier, "EmailTrackingRef".carrier);
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION email_preview_state_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  preview_status text;
  preview_checksum text;
BEGIN
  IF NEW.preview IS NULL OR jsonb_typeof(NEW.preview) <> 'object' THEN
    RETURN NULL;
  END IF;
  preview_status := NEW.preview ->> 'status';
  preview_checksum := NEW.preview ->> 'checksum';
  IF preview_status IS NOT NULL AND preview_checksum IS NOT NULL THEN
    UPDATE "Email"
    SET "funnelPreviewState" = preview_status
    WHERE id = NEW."emailId"
      AND checksum = preview_checksum
      AND "funnelPreviewState" IS DISTINCT FROM preview_status;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE TRIGGER "Email_tracking_ref_sync"
  AFTER INSERT OR UPDATE OF "trackingKeys" ON "Email"
  FOR EACH ROW EXECUTE FUNCTION email_tracking_ref_sync();

CREATE OR REPLACE TRIGGER "EmailCandidateObservation_preview_state_sync"
  AFTER INSERT ON "EmailCandidateObservation"
  FOR EACH ROW EXECUTE FUNCTION email_preview_state_sync();`;
}

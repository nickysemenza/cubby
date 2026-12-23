-- Mail read before the parser saw order numbers past invisible marks and table
-- cells. Without this marker the maintenance `mail-keys` step reads a related
-- mail again. `mailKeysChecksum` stays, so the stored keys count until then.
-- No derived value reads the marker, so the change is not captured.
SELECT set_config('cubby.derived_capture', 'off', true);--> statement-breakpoint
UPDATE "Email"
SET "structuredSignals" = "structuredSignals" - 'trackingIndexVersion'
WHERE "classification" = 'related'
  AND "orderKeys" = '[]'::jsonb
  AND "structuredSignals" ? 'trackingIndexVersion'
  AND "contentClearedAt" IS NULL
  AND "deletedAt" IS NULL;--> statement-breakpoint
SELECT set_config('cubby.derived_capture', 'on', true);

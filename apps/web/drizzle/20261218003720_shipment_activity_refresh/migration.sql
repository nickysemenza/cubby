-- Existing summaries predate the activity date and status used by the list,
-- pivot and chart. Let the bounded projection worker reconcile the evidence.
INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
VALUES ('sweep:shipment.eventSummary', '00000000-0000-0000-0000-000000000000', 'sweep', clock_timestamp() - interval '15 minutes')
ON CONFLICT (compute, "entityId") DO NOTHING;

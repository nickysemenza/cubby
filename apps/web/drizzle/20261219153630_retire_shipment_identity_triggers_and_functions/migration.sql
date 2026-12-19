-- Wave C2g-2: retire all 7 Shipment* identity triggers and all 9 shipment_* SQL functions
-- now that all runtime reads and writes run through shipment-identity-sql.ts and
-- shipment-identity-writer.ts behind an AST write-boundary guard (live in 08cc1879c7).
DROP TRIGGER IF EXISTS "Shipment_identity_lock_stmt" ON "Shipment";
--> statement-breakpoint
DROP TRIGGER IF EXISTS "ShipmentObservation_identity_lock_stmt" ON "ShipmentObservation";
--> statement-breakpoint
DROP TRIGGER IF EXISTS "Shipment_identity_lock" ON "Shipment";
--> statement-breakpoint
DROP TRIGGER IF EXISTS "ShipmentObservation_identity_lock" ON "ShipmentObservation";
--> statement-breakpoint
DROP TRIGGER IF EXISTS "Shipment_tracking_key_sync" ON "Shipment";
--> statement-breakpoint
DROP TRIGGER IF EXISTS "Shipment_tracking_period_unique" ON "Shipment";
--> statement-breakpoint
DROP TRIGGER IF EXISTS "ShipmentObservation_tracking_period_unique" ON "ShipmentObservation";
--> statement-breakpoint
DROP FUNCTION IF EXISTS shipment_identity_check();
--> statement-breakpoint
DROP FUNCTION IF EXISTS shipment_identity_lock();
--> statement-breakpoint
DROP FUNCTION IF EXISTS shipment_tracking_key_sync_trigger();
--> statement-breakpoint
DROP FUNCTION IF EXISTS shipment_identity_candidates(jsonb, date, date);
--> statement-breakpoint
DROP FUNCTION IF EXISTS shipment_identity_window(uuid);
--> statement-breakpoint
DROP FUNCTION IF EXISTS shipment_tracking_refs(uuid);
--> statement-breakpoint
DROP FUNCTION IF EXISTS shipment_tracking_key(text);
--> statement-breakpoint
DROP FUNCTION IF EXISTS shipment_carrier_key(text);
--> statement-breakpoint
DROP FUNCTION IF EXISTS shipment_event_day(jsonb);

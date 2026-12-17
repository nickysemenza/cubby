CREATE OR REPLACE TRIGGER "ShipmentItem_derived_capture_insert" AFTER INSERT ON "ShipmentItem" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"expenseId","shipmentId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShipmentItem_derived_capture_update" AFTER UPDATE ON "ShipmentItem" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"expenseId","shipmentId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShipmentItem_derived_capture_delete" AFTER DELETE ON "ShipmentItem" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"expenseId","shipmentId"}');

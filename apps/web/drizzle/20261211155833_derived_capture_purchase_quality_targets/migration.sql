CREATE OR REPLACE TRIGGER "Email_derived_capture_insert" AFTER INSERT ON "Email" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Email_derived_capture_update" AFTER UPDATE ON "Email" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Email_derived_capture_delete" AFTER DELETE ON "Email" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "OrderMail_derived_capture_insert" AFTER INSERT ON "OrderMail" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "OrderMail_derived_capture_update" AFTER UPDATE ON "OrderMail" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "OrderMail_derived_capture_delete" AFTER DELETE ON "OrderMail" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "SourceOrderObservation_derived_capture_insert" AFTER INSERT ON "SourceOrderObservation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "SourceOrderObservation_derived_capture_update" AFTER UPDATE ON "SourceOrderObservation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "SourceOrderObservation_derived_capture_delete" AFTER DELETE ON "SourceOrderObservation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');
--> statement-breakpoint
-- Workers still on the previous build drain with the old purchase inputs until
-- the new one deploys; one sweep recomputes anything they resolved narrowly.
INSERT INTO "DerivedWrite" ("table", op) VALUES ('sweep:purchase.dataQuality', 'sweep');

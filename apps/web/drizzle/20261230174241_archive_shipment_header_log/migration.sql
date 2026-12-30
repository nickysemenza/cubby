CREATE SCHEMA IF NOT EXISTS archive;--> statement-breakpoint
DROP INDEX "ShipmentPackageObservation_scope_idx";--> statement-breakpoint
-- cubby:contract the release before this one stopped reading and writing the table; both Workers must serve it before this merges
ALTER TABLE "ShipmentPackageObservation" SET SCHEMA archive;--> statement-breakpoint
-- cubby:contract the same release replaced these lock rows with one advisory lock, and they hold no member facts
DROP TABLE "ShipmentIdentityLock";

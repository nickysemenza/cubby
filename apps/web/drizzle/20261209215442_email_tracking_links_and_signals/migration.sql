CREATE TABLE "ShipmentTrackingLink" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"emailId" uuid,
	"shipmentId" uuid,
	"purchaseId" uuid,
	"url" text NOT NULL,
	"portalKind" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"nextCheckAt" timestamp,
	"attemptCount" integer DEFAULT 0 NOT NULL,
	"expiresAt" timestamp NOT NULL,
	"lastCheckedAt" timestamp,
	"lastOutcome" text,
	"lastError" text,
	"lastDurationMs" integer,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ShipmentTrackingLink_status_check" CHECK ("status" IN ('active', 'delivered', 'failed', 'expired')),
	CONSTRAINT "ShipmentTrackingLink_portalKind_check" CHECK ("portalKind" IN ('shopify_order_status', 'narvar', 'malomo', 'wonderment', 'aftership', 'route', 'cirro', 'swiship', 'ontrac', 'uniuni')),
	CONSTRAINT "ShipmentTrackingLink_lastOutcome_check" CHECK ("lastOutcome" IS NULL OR "lastOutcome" IN ('observed', 'no_change', 'no_match', 'unavailable', 'not_found', 'auth_wall', 'error')),
	CONSTRAINT "ShipmentTrackingLink_attemptCount_check" CHECK ("attemptCount" >= 0)
);
--> statement-breakpoint
ALTER TABLE "Email" ADD COLUMN "structuredSignals" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "ShipmentTrackingLink_url_key" ON "ShipmentTrackingLink" ("url");--> statement-breakpoint
CREATE INDEX "ShipmentTrackingLink_due_idx" ON "ShipmentTrackingLink" ("nextCheckAt") WHERE "status" = 'active';--> statement-breakpoint
CREATE INDEX "ShipmentTrackingLink_emailId_idx" ON "ShipmentTrackingLink" ("emailId");--> statement-breakpoint
CREATE INDEX "ShipmentTrackingLink_shipmentId_idx" ON "ShipmentTrackingLink" ("shipmentId");--> statement-breakpoint
CREATE INDEX "ShipmentTrackingLink_purchaseId_idx" ON "ShipmentTrackingLink" ("purchaseId");--> statement-breakpoint
ALTER TABLE "ShipmentTrackingLink" ADD CONSTRAINT "ShipmentTrackingLink_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES "Email"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ShipmentTrackingLink" ADD CONSTRAINT "ShipmentTrackingLink_shipmentId_Shipment_id_fk" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ShipmentTrackingLink" ADD CONSTRAINT "ShipmentTrackingLink_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "Shipment" DROP CONSTRAINT "Shipment_purpose_check", ADD CONSTRAINT "Shipment_purpose_check" CHECK ("purpose" IN ('incoming', 'outgoing', 'return', 'unknown'));
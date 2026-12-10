CREATE TABLE "ParcelSyncReceipt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid,
	"ledgerPartyId" uuid NOT NULL,
	"mode" text NOT NULL,
	"deliveriesSeen" integer NOT NULL,
	"registeredCount" integer NOT NULL,
	"updatedShipments" integer NOT NULL,
	"standaloneShipments" integer NOT NULL,
	"upstream429Count" integer NOT NULL,
	"localDeferralCount" integer NOT NULL,
	"capWarning" boolean DEFAULT false NOT NULL,
	"error" text,
	"warning" text,
	"completedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ShipmentTrackingRegistration" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shipmentId" uuid NOT NULL,
	"provider" text NOT NULL,
	"ledgerPartyId" uuid,
	"carrierCode" text,
	"trackingNumber" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"registeredAt" timestamp,
	"lastSyncedAt" timestamp,
	"lastParcelStatusCode" integer,
	"emptyDeliveredWarning" boolean DEFAULT false NOT NULL,
	"lastError" text,
	"attemptCount" integer DEFAULT 0 NOT NULL,
	"claimToken" uuid,
	"claimedAt" timestamp,
	"connectionGeneration" integer,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ShipmentTrackingRegistration_provider_check" CHECK ("provider" IN ('parcel')),
	CONSTRAINT "ShipmentTrackingRegistration_status_check" CHECK ("status" IN ('pending', 'uncertain', 'registered', 'synced_from_provider', 'unsupported', 'rejected', 'paused_cap', 'disconnected')),
	CONSTRAINT "ShipmentTrackingRegistration_attemptCount_check" CHECK ("attemptCount" >= 0),
	CONSTRAINT "ShipmentTrackingRegistration_lastParcelStatusCode_check" CHECK ("lastParcelStatusCode" IS NULL OR "lastParcelStatusCode" BETWEEN 0 AND 8)
);
--> statement-breakpoint
CREATE INDEX "ParcelSyncReceipt_completedAt_idx" ON "ParcelSyncReceipt" ("completedAt");--> statement-breakpoint
CREATE INDEX "ParcelSyncReceipt_runId_idx" ON "ParcelSyncReceipt" ("runId");--> statement-breakpoint
CREATE INDEX "ParcelSyncReceipt_ledgerPartyId_idx" ON "ParcelSyncReceipt" ("ledgerPartyId","completedAt");--> statement-breakpoint
CREATE UNIQUE INDEX "ShipmentTrackingRegistration_shipment_provider_key" ON "ShipmentTrackingRegistration" ("shipmentId","provider");--> statement-breakpoint
CREATE INDEX "ShipmentTrackingRegistration_provider_status_idx" ON "ShipmentTrackingRegistration" ("provider","status");--> statement-breakpoint
ALTER TABLE "ParcelSyncReceipt" ADD CONSTRAINT "ParcelSyncReceipt_runId_Run_id_fkey" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ShipmentTrackingRegistration" ADD CONSTRAINT "ShipmentTrackingRegistration_shipmentId_Shipment_id_fk" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id") ON DELETE CASCADE;
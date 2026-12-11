DROP INDEX "ShipmentSourceCapture_text_gin_idx";--> statement-breakpoint
ALTER TABLE "ShipmentSourceCapture" ADD COLUMN "contentObjectKey" text;--> statement-breakpoint
ALTER TABLE "ShipmentSourceCapture" ADD COLUMN "extractedEvidence" jsonb;--> statement-breakpoint
ALTER TABLE "ShipmentSourceCapture" ADD COLUMN "searchText" text;--> statement-breakpoint
CREATE INDEX "ShipmentSourceCapture_searchText_gin_idx" ON "ShipmentSourceCapture" USING gin ("searchText" gin_trgm_ops) WITH (fastupdate=off);--> statement-breakpoint
CREATE INDEX "ShipmentSourceCapture_pending_offload_idx" ON "ShipmentSourceCapture" ("createdAt","id") WHERE "originalContent" IS NOT NULL OR "searchText" IS NULL;
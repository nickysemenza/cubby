CREATE INDEX "Run_deleted_id_idx" ON "Run" ("id") WHERE "deletedAt" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "Run_vendorId_idx" ON "Run" ("vendorId") WHERE "vendorId" IS NOT NULL;
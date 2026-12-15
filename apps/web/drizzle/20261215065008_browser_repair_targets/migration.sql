ALTER TABLE "BrowserRepairProposal" ADD COLUMN "vendorAccountId" uuid;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD COLUMN "productId" uuid;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ALTER COLUMN "purchaseId" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "BrowserRepairProposal_vendorAccountId_idx" ON "BrowserRepairProposal" ("vendorAccountId");--> statement-breakpoint
CREATE INDEX "BrowserRepairProposal_productId_idx" ON "BrowserRepairProposal" ("productId");--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD CONSTRAINT "BrowserRepairProposal_vendorAccountId_VendorAccount_id_fk" FOREIGN KEY ("vendorAccountId") REFERENCES "VendorAccount"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD CONSTRAINT "BrowserRepairProposal_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD CONSTRAINT "BrowserRepairProposal_target_check" CHECK ("purchaseId" IS NOT NULL OR "vendorAccountId" IS NOT NULL OR "productId" IS NOT NULL);
CREATE TABLE "InventoryShelfWriteReceipt" (
	"userId" text,
	"requestId" uuid,
	"fingerprint" text NOT NULL,
	"result" jsonb NOT NULL,
	"inverse" jsonb,
	CONSTRAINT "InventoryShelfWriteReceipt_pkey" PRIMARY KEY("userId","requestId")
);
--> statement-breakpoint
CREATE TABLE "InventoryStockCare" (
	"inventoryEntryId" uuid PRIMARY KEY,
	"groups" jsonb DEFAULT '[]' NOT NULL,
	"notes" text,
	CONSTRAINT "InventoryStockCare_groups_check" CHECK (jsonb_typeof("groups") = 'array')
);
--> statement-breakpoint
CREATE TABLE "InventoryTagTask" (
	"inventoryEntryId" uuid,
	"tag" text,
	"taskId" uuid NOT NULL,
	CONSTRAINT "InventoryTagTask_pkey" PRIMARY KEY("inventoryEntryId","tag")
);
--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "colorFamily" text;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "secondaryColorFamily" text;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "garmentType" text;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "colorSwatchHex" text;--> statement-breakpoint
ALTER TABLE "ProductCategory" ADD COLUMN "inventoryTagPresets" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "ProductCategory" ADD COLUMN "hiddenInventoryTagPresets" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
CREATE INDEX "InventoryTagTask_taskId_idx" ON "InventoryTagTask" ("taskId");--> statement-breakpoint
ALTER TABLE "InventoryShelfWriteReceipt" ADD CONSTRAINT "InventoryShelfWriteReceipt_userId_user_id_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "InventoryStockCare" ADD CONSTRAINT "InventoryStockCare_inventoryEntryId_InventoryEntry_id_fkey" FOREIGN KEY ("inventoryEntryId") REFERENCES "InventoryEntry"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "InventoryTagTask" ADD CONSTRAINT "InventoryTagTask_inventoryEntryId_InventoryEntry_id_fkey" FOREIGN KEY ("inventoryEntryId") REFERENCES "InventoryEntry"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "InventoryTagTask" ADD CONSTRAINT "InventoryTagTask_taskId_Task_id_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE;
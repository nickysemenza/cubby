CREATE TABLE "WardrobeWriteReceipt" (
	"userId" text,
	"requestId" uuid,
	"fingerprint" text NOT NULL,
	"result" jsonb NOT NULL,
	"inverse" jsonb,
	CONSTRAINT "WardrobeWriteReceipt_pkey" PRIMARY KEY("userId","requestId")
);
--> statement-breakpoint
CREATE TABLE "InventoryWardrobeCare" (
	"inventoryEntryId" uuid PRIMARY KEY,
	"tailoringOnlyCount" bigint NOT NULL,
	"discardOnlyCount" bigint NOT NULL,
	"bothCount" bigint NOT NULL,
	"fitNotes" text,
	"reminderTaskId" uuid,
	CONSTRAINT "InventoryWardrobeCare_count_check" CHECK ("tailoringOnlyCount" >= 0 AND "discardOnlyCount" >= 0 AND "bothCount" >= 0),
	CONSTRAINT "InventoryWardrobeCare_reminder_check" CHECK ("reminderTaskId" IS NULL OR "tailoringOnlyCount" > 0 OR "bothCount" > 0)
);
--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "colorFamily" text;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "secondaryColorFamily" text;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "garmentType" text;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "colorSwatchHex" text;--> statement-breakpoint
ALTER TABLE "WardrobeWriteReceipt" ADD CONSTRAINT "WardrobeWriteReceipt_userId_user_id_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "InventoryWardrobeCare" ADD CONSTRAINT "InventoryWardrobeCare_inventoryEntryId_InventoryEntry_id_fkey" FOREIGN KEY ("inventoryEntryId") REFERENCES "InventoryEntry"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "InventoryWardrobeCare" ADD CONSTRAINT "InventoryWardrobeCare_reminderTaskId_Task_id_fkey" FOREIGN KEY ("reminderTaskId") REFERENCES "Task"("id") ON DELETE SET NULL;
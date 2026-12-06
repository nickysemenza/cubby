ALTER TABLE "InventoryEntry" ADD COLUMN "sourceExpenseId" uuid;--> statement-breakpoint
ALTER TABLE "InventoryEntry" ADD COLUMN "sourcePurchaseId" uuid;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "sizeSystem" text;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "size" text;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "color" text;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "fit" text;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "materialComposition" text;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "careInstructions" text;--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "season" text;--> statement-breakpoint
CREATE INDEX "InventoryEntry_source_expense_idx" ON "InventoryEntry" ("sourceExpenseId");--> statement-breakpoint
CREATE INDEX "InventoryEntry_source_purchase_idx" ON "InventoryEntry" ("sourcePurchaseId");--> statement-breakpoint
ALTER TABLE "InventoryEntry" ADD CONSTRAINT "InventoryEntry_sourceExpenseId_Expense_id_fk" FOREIGN KEY ("sourceExpenseId") REFERENCES "Expense"("id");--> statement-breakpoint
ALTER TABLE "InventoryEntry" ADD CONSTRAINT "InventoryEntry_sourcePurchaseId_Purchase_id_fk" FOREIGN KEY ("sourcePurchaseId") REFERENCES "Purchase"("id");
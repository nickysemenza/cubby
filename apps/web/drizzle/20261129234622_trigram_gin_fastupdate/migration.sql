LOCK TABLE "Cookbook", "Expense", "Ingredient", "Location", "Product", "Project", "Purchase", "SourceTransactionRecord" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
ALTER INDEX "Cookbook_name_gin_idx" SET (fastupdate = off);
--> statement-breakpoint
SELECT gin_clean_pending_list('"Cookbook_name_gin_idx"'::regclass);
--> statement-breakpoint
ALTER INDEX "Expense_name_gin_idx" SET (fastupdate = off);
--> statement-breakpoint
SELECT gin_clean_pending_list('"Expense_name_gin_idx"'::regclass);
--> statement-breakpoint
ALTER INDEX "Ingredient_name_gin_idx" SET (fastupdate = off);
--> statement-breakpoint
SELECT gin_clean_pending_list('"Ingredient_name_gin_idx"'::regclass);
--> statement-breakpoint
ALTER INDEX "Location_name_gin_idx" SET (fastupdate = off);
--> statement-breakpoint
SELECT gin_clean_pending_list('"Location_name_gin_idx"'::regclass);
--> statement-breakpoint
ALTER INDEX "Product_name_gin_idx" SET (fastupdate = off);
--> statement-breakpoint
SELECT gin_clean_pending_list('"Product_name_gin_idx"'::regclass);
--> statement-breakpoint
ALTER INDEX "Project_name_gin_idx" SET (fastupdate = off);
--> statement-breakpoint
SELECT gin_clean_pending_list('"Project_name_gin_idx"'::regclass);
--> statement-breakpoint
ALTER INDEX "Purchase_displayLabel_gin_idx" SET (fastupdate = off);
--> statement-breakpoint
SELECT gin_clean_pending_list('"Purchase_displayLabel_gin_idx"'::regclass);
--> statement-breakpoint
ALTER INDEX "Purchase_orderId_gin_idx" SET (fastupdate = off);
--> statement-breakpoint
SELECT gin_clean_pending_list('"Purchase_orderId_gin_idx"'::regclass);
--> statement-breakpoint
ALTER INDEX "SourceTransactionRecord_rawDescription_gin_idx" SET (fastupdate = off);
--> statement-breakpoint
SELECT gin_clean_pending_list('"SourceTransactionRecord_rawDescription_gin_idx"'::regclass);

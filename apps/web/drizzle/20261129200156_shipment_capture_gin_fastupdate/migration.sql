LOCK TABLE "ShipmentSourceCapture" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
ALTER INDEX "ShipmentSourceCapture_text_gin_idx" SET (fastupdate = off);
--> statement-breakpoint
SELECT gin_clean_pending_list('"ShipmentSourceCapture_text_gin_idx"'::regclass);

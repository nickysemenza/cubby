ALTER TABLE "ShipmentSourceCapture" ADD COLUMN "shopOrderId" uuid;--> statement-breakpoint
CREATE INDEX "ShipmentSourceCapture_shopOrder_idx" ON "ShipmentSourceCapture" ("shopOrderId");--> statement-breakpoint
ALTER TABLE "ShipmentSourceCapture" ADD CONSTRAINT "ShipmentSourceCapture_shopOrderId_ShopOrder_id_fk" FOREIGN KEY ("shopOrderId") REFERENCES "ShopOrder"("id");--> statement-breakpoint
UPDATE "ShipmentSourceCapture" AS capture
SET "shopOrderId" = shop_order.id
FROM "ShopOrder" AS shop_order
WHERE capture."shopOrderId" IS NULL
  AND capture.source->>'kind' = 'shop_order'
  AND shop_order.shortcode = capture.source->>'shopOrderId'
  AND shop_order."deletedAt" IS NULL;

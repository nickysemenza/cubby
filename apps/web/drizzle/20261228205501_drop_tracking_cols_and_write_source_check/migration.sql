UPDATE "AuditLog"
SET "writeSource" = CASE "writeSource"
  WHEN 'chrome_capture' THEN 'capture'
  WHEN 'native_capture' THEN 'capture'
  WHEN 'approved_repair' THEN 'pi_repair'
  ELSE NULL
END
WHERE "writeSource" IS NOT NULL
  AND "writeSource" NOT IN ('capture', 'pi_repair', 'repair_undo', 'bank_booking');--> statement-breakpoint
UPDATE "ShopOrder"
SET
  "status" = CASE lower(regexp_replace(btrim("status"), '[\s-]+', '_', 'g'))
    WHEN 'confirmed' THEN 'pending'
    WHEN 'unfulfilled' THEN 'pending'
    WHEN 'label_printed' THEN 'label_created'
    WHEN 'label_purchased' THEN 'label_created'
    WHEN 'fulfilled' THEN 'in_transit'
    WHEN 'partially_fulfilled' THEN 'in_transit'
    WHEN 'picked_up' THEN 'in_transit'
    WHEN 'carrier_picked_up' THEN 'in_transit'
    WHEN 'partially_delivered' THEN 'delivered_partially'
    WHEN 'attempted_delivery' THEN 'delayed'
    WHEN 'delivery_attempt' THEN 'delayed'
    WHEN 'on_hold' THEN 'delayed'
    WHEN 'failure' THEN 'exception'
    WHEN 'not_delivered' THEN 'exception'
    WHEN 'canceled' THEN 'cancelled'
    ELSE "status"
  END,
  "deliveryStatus" = CASE lower(regexp_replace(btrim("deliveryStatus"), '[\s-]+', '_', 'g'))
    WHEN 'confirmed' THEN 'pending'
    WHEN 'unfulfilled' THEN 'pending'
    WHEN 'label_printed' THEN 'label_created'
    WHEN 'label_purchased' THEN 'label_created'
    WHEN 'fulfilled' THEN 'in_transit'
    WHEN 'partially_fulfilled' THEN 'in_transit'
    WHEN 'picked_up' THEN 'in_transit'
    WHEN 'carrier_picked_up' THEN 'in_transit'
    WHEN 'partially_delivered' THEN 'delivered_partially'
    WHEN 'attempted_delivery' THEN 'delayed'
    WHEN 'delivery_attempt' THEN 'delayed'
    WHEN 'on_hold' THEN 'delayed'
    WHEN 'failure' THEN 'exception'
    WHEN 'not_delivered' THEN 'exception'
    WHEN 'canceled' THEN 'cancelled'
    ELSE "deliveryStatus"
  END
WHERE lower(regexp_replace(btrim(coalesce("status", '')), '[\s-]+', '_', 'g')) IN (
    'confirmed', 'unfulfilled', 'label_printed', 'label_purchased',
    'fulfilled', 'partially_fulfilled', 'picked_up', 'carrier_picked_up',
    'partially_delivered', 'attempted_delivery', 'delivery_attempt',
    'on_hold', 'failure', 'not_delivered', 'canceled'
  )
  OR lower(regexp_replace(btrim(coalesce("deliveryStatus", '')), '[\s-]+', '_', 'g')) IN (
    'confirmed', 'unfulfilled', 'label_printed', 'label_purchased',
    'fulfilled', 'partially_fulfilled', 'picked_up', 'carrier_picked_up',
    'partially_delivered', 'attempted_delivery', 'delivery_attempt',
    'on_hold', 'failure', 'not_delivered', 'canceled'
  );--> statement-breakpoint
ALTER TABLE "ShipmentTrackingKey" DROP COLUMN "carrierKey";--> statement-breakpoint
ALTER TABLE "ShipmentTrackingKey" DROP COLUMN "firstDay";--> statement-breakpoint
ALTER TABLE "ShipmentTrackingKey" DROP COLUMN "lastDay";--> statement-breakpoint
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_writeSource_check" CHECK ("writeSource" IS NULL OR "writeSource" IN ('capture', 'pi_repair', 'repair_undo', 'bank_booking'));

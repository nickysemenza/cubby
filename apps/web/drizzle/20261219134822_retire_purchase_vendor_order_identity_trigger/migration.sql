-- Wave C2e-2: retire Purchase_vendor_order_identity constraint trigger and helper functions
-- now that all production Purchase identity writes run through app-owned purchase-order-identity.ts
-- behind an AST write-boundary guard (live in 3a1169b496).
DROP TRIGGER IF EXISTS "Purchase_vendor_order_identity" ON "Purchase";
--> statement-breakpoint
DROP FUNCTION IF EXISTS cubby_guard_purchase_order_identity();
--> statement-breakpoint
DROP FUNCTION IF EXISTS cubby_normalized_order_id(text);

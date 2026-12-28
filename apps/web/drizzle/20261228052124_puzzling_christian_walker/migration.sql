-- cubby:contract FinancialAccount.inventoryOwnerDefaultEnabled is retired under the non-graceful deployment default; individual payment accounts now flow ownership automatically without a per-account toggle
ALTER TABLE "FinancialAccount" DROP COLUMN "inventoryOwnerDefaultEnabled";--> statement-breakpoint
ALTER TABLE "VendorAccount" ALTER COLUMN "inventoryOwnerDefaultEnabled" SET DEFAULT true;--> statement-breakpoint
UPDATE "VendorAccount" SET "inventoryOwnerDefaultEnabled" = true WHERE "inventoryOwnerDefaultEnabled" = false;

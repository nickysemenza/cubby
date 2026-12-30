ALTER TABLE "Price" DROP CONSTRAINT "Price_priceMinor_positive";--> statement-breakpoint
ALTER TABLE "Price" ADD CONSTRAINT "Price_priceMinor_nonnegative" CHECK ("priceMinor" >= 0);
-- Retire the Chrome extension's order-list and supporting-page crawler.
-- RetailerOrderSummary held list-card summaries and a refresh flag;
-- RetailerPageEvidence held product, tracking, return and gift card page reads
-- that never booked money; RetailerTenderEvidence held a copy of the gift card
-- tender and refunds each receipt carries. Receipts now keep their printed gift
-- card refunds on the immutable SourceOrderObservation
-- (`extraction.candidate.storedValueRefunds`), and money stays in the ledger.
-- Rows already captured are retained evidence: each table moves to the archive
-- schema without its foreign keys or secondary indexes.
CREATE SCHEMA IF NOT EXISTS archive;--> statement-breakpoint
ALTER TABLE "RetailerOrderSummary" DROP CONSTRAINT "RetailerOrderSummary_grantId_RetailerCaptureGrant_id_fkey";--> statement-breakpoint
DROP INDEX "RetailerOrderSummary_grantId_idx";--> statement-breakpoint
-- cubby:contract Non-graceful deploy: this release removes the history and order readback endpoints, the last writer and reader.
ALTER TABLE "RetailerOrderSummary" SET SCHEMA archive;--> statement-breakpoint
ALTER TABLE "RetailerTenderEvidence" DROP CONSTRAINT "RetailerTenderEvidence_grantId_RetailerCaptureGrant_id_fkey";--> statement-breakpoint
DROP INDEX "RetailerTenderEvidence_order";--> statement-breakpoint
-- cubby:contract Non-graceful deploy: this release removes the receipt tender copy's last reader and writer; refunds live on observations.
ALTER TABLE "RetailerTenderEvidence" SET SCHEMA archive;--> statement-breakpoint
ALTER TABLE "RetailerPageEvidence" DROP CONSTRAINT "RetailerPageEvidence_grantId_RetailerCaptureGrant_id_fkey";--> statement-breakpoint
DROP INDEX "RetailerPageEvidence_accepted_key";--> statement-breakpoint
DROP INDEX "RetailerPageEvidence_externalKey_idx";--> statement-breakpoint
DROP INDEX "RetailerPageEvidence_grantId_idx";--> statement-breakpoint
-- cubby:contract Non-graceful deploy: this release removes the supporting-page crawler and the order readback page, the last writer and reader.
ALTER TABLE "RetailerPageEvidence" SET SCHEMA archive;

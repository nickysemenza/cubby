ALTER TABLE "OrderMail" ADD COLUMN "contentObjectKey" text;--> statement-breakpoint
ALTER TABLE "OrderMail" ADD COLUMN "pendingDeleteKeys" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "OrderMail" ADD COLUMN "hasRetainedBody" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "OrderMail" ADD COLUMN "headers" jsonb;--> statement-breakpoint
ALTER TABLE "OrderMail" ALTER COLUMN "content" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "OrderMail" ALTER COLUMN "content" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "OrderMail" ALTER COLUMN "hasRetainedText" DROP EXPRESSION;--> statement-breakpoint
ALTER TABLE "OrderMail" ALTER COLUMN "hasRetainedText" SET DEFAULT false;--> statement-breakpoint
UPDATE "OrderMail" SET "hasRetainedBody" = true WHERE "hasRetainedText" AND COALESCE(NULLIF(BTRIM("content"->>'bodyText'), ''), NULLIF(BTRIM("content"->>'bodyHtml'), '')) IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "OrderMail_contentObjectKey_key" ON "OrderMail" ("contentObjectKey") WHERE "contentObjectKey" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "OrderMail_pendingDeleteKeys_idx" ON "OrderMail" ("createdAt","id") WHERE cardinality("pendingDeleteKeys") > 0;

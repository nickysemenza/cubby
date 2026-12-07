CREATE TABLE IF NOT EXISTS "PassEffectReceipt" (
	"key" text PRIMARY KEY,
	"createdAt" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
LOCK TABLE "KeyRev" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
INSERT INTO "PassEffectReceipt" ("key")
SELECT substr("key", length('pass-effect:') + 1) FROM "KeyRev"
WHERE "key" LIKE 'pass-effect:%'
ON CONFLICT ("key") DO NOTHING;--> statement-breakpoint
DELETE FROM "KeyRev" receipt
WHERE receipt."key" LIKE 'pass-effect:%'
  AND EXISTS (
    SELECT 1 FROM "PassEffectReceipt" moved
    WHERE moved."key" = substr(receipt."key", length('pass-effect:') + 1)
  );

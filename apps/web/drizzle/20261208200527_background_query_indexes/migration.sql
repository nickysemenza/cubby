-- cubby:outside-transaction
CREATE INDEX IF NOT EXISTS "Product_brand_basis_trgm_idx" ON "Product" USING gin ((lower(coalesce("name", '') || ' ' || coalesce("model", '') || ' ' || coalesce("notes", ''))) gin_trgm_ops) WITH (fastupdate=off) WHERE "deletedAt" IS NULL;--> statement-breakpoint
-- cubby:outside-transaction
CREATE INDEX IF NOT EXISTS "Answer_runId_askId_idx" ON "Answer" ("runId","askId") WHERE "runId" IS NOT NULL AND "askId" IS NOT NULL;--> statement-breakpoint
-- cubby:outside-transaction
CREATE INDEX IF NOT EXISTS "Decision_importReview_slot_idx" ON "Decision" ("slot","at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "channel" = 'assignment' AND "kind" = 'set' AND "field" = 'importReview';--> statement-breakpoint
-- cubby:outside-transaction
CREATE INDEX IF NOT EXISTS "Decision_importReview_party_idx" ON "Decision" (("value" #>> '{review,ledgerPartyId}')) WHERE "field" = 'importReview';
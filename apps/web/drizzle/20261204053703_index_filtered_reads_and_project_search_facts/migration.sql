ALTER TABLE "SearchDocument" ADD COLUMN "fieldFacts" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
CREATE INDEX "SourceOrderObservation_run_idx" ON "SourceOrderObservation" ("runId");--> statement-breakpoint
CREATE INDEX "EmailReadSnapshot_facts_gin_idx" ON "EmailReadSnapshot" USING gin (("relationshipFacts"->'facts') jsonb_path_ops);
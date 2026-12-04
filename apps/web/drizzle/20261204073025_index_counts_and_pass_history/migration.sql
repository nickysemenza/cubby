CREATE INDEX "Email_live_id_idx" ON "Email" ("id") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Run_live_id_idx" ON "Run" ("id") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Ask_answeredAt_idx" ON "Ask" ("answeredAt" DESC NULLS LAST) WHERE "answeredAt" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "Pass_doneAt_idx" ON "Pass" ("doneAt" DESC NULLS LAST) WHERE "doneAt" IS NOT NULL AND "name" <> 'mail.check';--> statement-breakpoint
CREATE INDEX "Pass_name_updatedAt_hist_idx" ON "Pass" ("name","updatedAt" DESC NULLS LAST) WHERE jsonb_array_length("durationHistory") > 0;--> statement-breakpoint
CREATE INDEX "ScopeState_reconciledAt_idx" ON "ScopeState" ("reconciledAt" DESC NULLS LAST) WHERE "reconciledAt" IS NOT NULL;
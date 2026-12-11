CREATE INDEX "Email_live_orderKeys_gin_idx" ON "Email" USING gin ("orderKeys") WHERE "deletedAt" IS NULL AND jsonb_typeof("orderKeys") = 'array';--> statement-breakpoint
CREATE INDEX "Run_live_party_purpose_endedAt_idx" ON "Run" ("ledgerPartyId","purpose","endedAt" DESC NULLS LAST) WHERE "deletedAt" IS NULL AND "endedAt" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "Decision_link_purchase_value_idx" ON "Decision" (("value" ->> 'purchaseId')) WHERE "channel" = 'assignment' AND "field" LIKE 'link:%';--> statement-breakpoint
CREATE INDEX "Decision_review_field_idx" ON "Decision" ("field" text_pattern_ops) WHERE "channel" = 'assignment' AND "kind" = 'set' AND "field" LIKE 'review:%';--> statement-breakpoint
CREATE INDEX "Entity_live_kind_id_idx" ON "Entity" ("kind","id") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "ShipmentObservation_sourceCapture_live_idx" ON "ShipmentObservation" ("sourceCaptureId") WHERE "supersededById" IS NULL;--> statement-breakpoint
CREATE INDEX "ShipmentSourceCapture_email_idx" ON "ShipmentSourceCapture" ("emailId") WHERE "emailId" IS NOT NULL;
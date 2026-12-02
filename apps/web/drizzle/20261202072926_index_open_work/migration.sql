CREATE INDEX "Ask_work_open_idx" ON "Ask" ("state","availableAt","id") WHERE
  "cancelledAt" IS NULL AND "state" IN ('queued', 'sent', 'unknown');--> statement-breakpoint
CREATE INDEX "ScopeState_work_open_idx" ON "ScopeState" ("scopeKind","scopeKey") WHERE "mergedIntoKey" IS NULL AND "gaps" <> '[]'::jsonb;--> statement-breakpoint
CREATE INDEX "EmailReadSnapshot_work_import_gap_idx" ON "EmailReadSnapshot" ("entityId") WHERE
  ("relationshipFacts" #>> '{outcome,outcome}') IN ('needs_research', 'needs_member');
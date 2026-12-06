DROP INDEX "ScopeDep_key_idx";--> statement-breakpoint
CREATE INDEX "ScopeDep_key_idx" ON "ScopeDep" ("key","scopeKind","scopeKey");
-- Production already has both: the step after the previous deploy builds them
-- beside live traffic. This gives every other database the same indexes.
CREATE INDEX IF NOT EXISTS "SearchDocument_name_tags_gin_idx" ON "SearchDocument" USING gin ("nameTags");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "SearchDocument_note_tags_gin_idx" ON "SearchDocument" USING gin ("noteTags");

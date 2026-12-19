ALTER TABLE "SearchDocument" ADD COLUMN "namePrefixVector" tsvector;--> statement-breakpoint
DROP FUNCTION IF EXISTS cubby_move_order_scope_keys(jsonb);

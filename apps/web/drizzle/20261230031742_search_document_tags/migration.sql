ALTER TABLE "SearchDocument" ADD COLUMN "nameTags" tsvector;--> statement-breakpoint
ALTER TABLE "SearchDocument" ADD COLUMN "noteTags" tsvector;--> statement-breakpoint
-- A ranked scan reads every row written since the last vacuum one by one, so
-- vacuum by count. Without vacuum_index_cleanup a vacuum that finds few dead
-- rows skips the indexes and leaves that backlog in place.
ALTER TABLE "SearchDocument" SET (
  vacuum_index_cleanup = on,
  autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 500,
  autovacuum_vacuum_insert_scale_factor = 0, autovacuum_vacuum_insert_threshold = 500
);

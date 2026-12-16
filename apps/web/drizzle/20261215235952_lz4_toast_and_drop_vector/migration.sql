DROP EXTENSION IF EXISTS vector;--> statement-breakpoint
DO $$
BEGIN
  EXECUTE format(
    'ALTER DATABASE %I SET default_toast_compression = ''lz4''',
    current_database()
  );
END
$$;

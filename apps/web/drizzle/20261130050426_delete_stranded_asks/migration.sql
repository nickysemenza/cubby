-- Stranded Asks: queued, never started (unclaimed or past their claim
-- deadline), with no AskScope link at all, and named by no Answer or image
-- job. No runner claims them and nothing waits on them. A cancelled Run's link
-- keeps an Ask for that Run's retry; unknown-outcome Asks are left alone. An
-- Ask younger than an hour may sit between its insert and its first link.
LOCK TABLE "Ask", "AskScope" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
  deleted record;
  total bigint := 0;
BEGIN
  FOR deleted IN
    WITH stranded AS (
      DELETE FROM "Ask" a
      WHERE a.state = 'queued'
        AND a."createdAt" < now() - interval '1 hour'
        AND (a."claimToken" IS NULL OR a."claimDeadline" <= now())
        AND NOT EXISTS (SELECT 1 FROM "AskScope" s WHERE s."askId" = a.id)
        AND NOT EXISTS (SELECT 1 FROM "Answer" x WHERE x."askId" = a.id)
        AND NOT EXISTS (SELECT 1 FROM "ImageProcessingJob" j WHERE j."askId" = a.id)
      RETURNING a.feature
    )
    SELECT feature, count(*) AS n FROM stranded GROUP BY feature ORDER BY feature
  LOOP
    RAISE NOTICE 'delete_stranded_asks: % deleted %', deleted.feature, deleted.n;
    total := total + deleted.n;
  END LOOP;
  RAISE NOTICE 'delete_stranded_asks: total deleted %', total;
END $$;

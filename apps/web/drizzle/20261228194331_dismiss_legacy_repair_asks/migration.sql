UPDATE "NeedsYouQuestion"
SET "status" = 'dismissed', "updatedAt" = now()
WHERE "status" = 'open' AND "metadata" ? 'repairAsks';

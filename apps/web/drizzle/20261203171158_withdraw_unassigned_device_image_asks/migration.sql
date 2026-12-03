LOCK TABLE "Ask", "ImageProcessingJob" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
LOCK TABLE "Image" IN SHARE MODE;
--> statement-breakpoint
UPDATE "Ask" a
SET "cancelledAt" = now(), "claimToken" = NULL, "claimDeadline" = NULL
FROM "ImageProcessingJob" j
WHERE a.id = j."askId"
  AND j.lane = 'device' AND j."deletedAt" IS NULL
  AND a."cancelledAt" IS NULL AND j."leaseUntil" IS NULL
  AND (
    (j.state = 'pending' AND a.state = 'queued' AND a."sentAt" IS NULL
      AND (a."claimToken" IS NULL OR a."claimDeadline" <= now()))
    OR (j.state = 'failed' AND j."lastError" = 'device_unavailable')
  );
--> statement-breakpoint
UPDATE "ImageProcessingJob" j
SET state = 'pending', "leaseUntil" = NULL, "lastError" = NULL,
    "completedAt" = NULL, "waitReason" = NULL, failures = 0, "runAt" = now()
FROM "Image" i
WHERE j."imageId" = i.id AND i."deletedAt" IS NULL
  AND i.status = 'UPLOADED' AND i.sha256 = j."sourceContentHash"
  AND j.lane = 'device' AND j.kind = 'subject_lift'
  AND j."deletedAt" IS NULL AND j."supersededAt" IS NULL
  AND j.state = 'failed' AND j."lastError" = 'device_unavailable';
--> statement-breakpoint
UPDATE "Ask" a
SET "availableAt" = now()
FROM "ImageProcessingJob" j
WHERE a.id = j."askId" AND a.feature = 'image.process.lift'
  AND j.state = 'pending' AND j."leaseUntil" IS NOT NULL
  AND a.state = 'queued' AND a."cancelledAt" IS NULL
  AND a."availableAt" > now();

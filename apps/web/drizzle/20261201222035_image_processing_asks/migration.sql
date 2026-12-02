LOCK TABLE "AiAnalysis", "Answer", "Ask", "AskScope", "Entity", "Image", "ImageDerivative", "ImageProcessingEvent", "ImageProcessingJob", "Pass", "Run" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DROP INDEX "ImageProcessingJob_identity_key";--> statement-breakpoint
ALTER TABLE "ImageProcessingJob" ADD COLUMN "supersededAt" timestamp;--> statement-breakpoint
ALTER TABLE "Ask" DROP CONSTRAINT "Ask_waitCause_check", ADD CONSTRAINT "Ask_waitCause_check" CHECK ("waitCause" IS NULL OR "waitCause" IN ('funding', 'provider_capacity', 'in_flight', 'stopped', 'rate_limit', 'device'));--> statement-breakpoint
ALTER TABLE "Pass" DROP CONSTRAINT "Pass_waitCause_check", ADD CONSTRAINT "Pass_waitCause_check" CHECK ("waitCause" IS NULL OR "waitCause" IN ('funding', 'provider_capacity', 'in_flight', 'stopped', 'rate_limit', 'device'));--> statement-breakpoint
ALTER TABLE "ScopeDirty" DROP CONSTRAINT "ScopeDirty_waitCause_check", ADD CONSTRAINT "ScopeDirty_waitCause_check" CHECK ("waitCause" IS NULL OR "waitCause" IN ('funding', 'provider_capacity', 'in_flight', 'stopped', 'rate_limit', 'device'));
--> statement-breakpoint
-- Retain the exact prior envelope, result, send time, and diagnostic.
INSERT INTO "ImageProcessingEvent" ("jobId", "eventKey", event, details)
SELECT j.id, a.id::text || ':superseded', 'dispatch.superseded',
  jsonb_build_object('askId', a.id, 'reason', 'superseded')
FROM "ImageProcessingJob" j JOIN "Ask" a ON a.id = j."askId"
WHERE a.feature IN ('image.cloud', 'image.device') AND a.state <> 'answered'
ON CONFLICT DO NOTHING;--> statement-breakpoint

UPDATE "Ask" SET "cancelledAt" = coalesce("cancelledAt", now()),
  "claimToken" = NULL, "claimDeadline" = NULL
WHERE feature IN ('image.cloud', 'image.device', 'image-description') AND state <> 'answered';--> statement-breakpoint

UPDATE "AskScope" s SET "cancelledAt" = coalesce(s."cancelledAt", now())
FROM "Ask" a WHERE a.id = s."askId"
  AND a.feature IN ('image.cloud', 'image.device', 'image-description') AND a."cancelledAt" IS NOT NULL;--> statement-breakpoint

UPDATE "Pass" SET "cancelledAt" = now(), "claimToken" = NULL, "claimDeadline" = NULL
WHERE name = 'image.cloud' AND "doneAt" IS NULL AND "cancelledAt" IS NULL;--> statement-breakpoint

-- Favor accepted current-source work, then the current processor and original receipt.
WITH eligible AS (
  SELECT j.id,
    row_number() OVER (PARTITION BY j."imageId", j.kind ORDER BY
      (j.state = 'ready' OR
        (j.kind = 'subject_lift' AND coalesce(j.result->>'reason' IN ('no_subject', 'not_suitable'), false))) DESC,
      (j."processorRevision" = CASE j.kind
        WHEN 'describe_image' THEN 1659279773
        WHEN 'identify_image' THEN 912080491
        ELSE 2 END) DESC,
      j."createdAt", j.id) AS rank
  FROM "ImageProcessingJob" j JOIN "Image" i ON i.id = j."imageId"
  WHERE i.status = 'UPLOADED' AND i."deletedAt" IS NULL AND i."contentType" LIKE 'image/%'
    AND j."deletedAt" IS NULL AND j."sourceContentHash" = i.sha256
    AND NOT (j.kind = 'describe_image' AND j."processorRevision" = 1985616673)
)
UPDATE "ImageProcessingJob" j SET "supersededAt" = now(), "leaseUntil" = NULL
WHERE NOT EXISTS (SELECT 1 FROM eligible e WHERE e.id = j.id AND e.rank = 1);--> statement-breakpoint

UPDATE "ImageProcessingJob" j SET
  state = CASE
    WHEN r."failureCode" IN ('user_cancelled', 'dispatch_aborted') THEN 'failed'
    WHEN j.state IN ('pending', 'waiting_for_device', 'leased') THEN 'pending'
    WHEN j.kind = 'identify_image' AND a.attempts >= a."maxAttempts" THEN 'pending'
    WHEN j.kind = 'describe_image' AND a.state = 'unknown' THEN 'pending'
    ELSE j.state END,
  "lastError" = CASE WHEN r."failureCode" IN ('user_cancelled', 'dispatch_aborted')
    THEN 'requester_cancelled' ELSE j."lastError" END,
  "leaseUntil" = NULL, "waitReason" = NULL,
  lane = CASE WHEN j.kind = 'subject_lift' THEN 'device' ELSE 'cloud' END
FROM "ImageProcessingJob" previous
LEFT JOIN "Ask" a ON a.id = previous."askId"
LEFT JOIN "Run" r ON r.id = previous."runId"
WHERE j.id = previous.id AND j."supersededAt" IS NULL AND j.state <> 'ready';--> statement-breakpoint

UPDATE "ImageProcessingJob" j SET state = 'skipped', "completedAt" = coalesce(j."completedAt", now())
WHERE j."supersededAt" IS NULL AND j.kind = 'subject_lift'
  AND j.result->>'reason' IN ('no_subject', 'not_suitable');--> statement-breakpoint

-- Accepted source-bound evidence may exist independently of the old execution receipt.
UPDATE "ImageProcessingJob" j SET state = 'ready', "completedAt" = coalesce(j."completedAt", now())
WHERE j."supersededAt" IS NULL AND j.kind IN ('describe_image', 'identify_image')
  AND j.state = 'pending' AND EXISTS (
    SELECT 1 FROM "AiAnalysis" a
    WHERE a."entityKind" = 'image' AND a."entityId" = j."imageId" AND a."deletedAt" IS NULL
      AND (
      (j.kind = 'describe_image' AND a.feature = 'image-description' AND a.provider <> 'apple'
        AND jsonb_typeof(a.result->'description') = 'string' AND length(a.result->>'description') > 0)
      OR (j.kind = 'identify_image' AND a.feature = 'image-identification'
        AND jsonb_typeof(a.result->'outcome') = 'string')
    )
      AND CASE WHEN pg_input_is_valid(a."inputFingerprint", 'jsonb')
        THEN a."inputFingerprint"::jsonb->>'sourceContentHash' = j."sourceContentHash" ELSE false END
  );--> statement-breakpoint

-- The upload census's remaining sources move directly into the generic queue.
DO $$
DECLARE
  candidate record;
  new_id uuid;
  public_code text;
  alphabet constant text := '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
BEGIN
  FOR candidate IN
    SELECT i.id, i.sha256, step.kind, step.revision, step.lane
    FROM "Image" i CROSS JOIN (VALUES
      ('describe_image', 1659279773, 'cloud'),
      ('identify_image', 912080491, 'cloud'),
      ('subject_lift', 2, 'device')) step(kind, revision, lane)
    WHERE i.status = 'UPLOADED' AND i."deletedAt" IS NULL AND i.sha256 IS NOT NULL AND i."contentType" LIKE 'image/%'
      AND NOT EXISTS (
        SELECT 1 FROM "ImageProcessingJob" j
        WHERE j."imageId" = i.id AND j.kind = step.kind AND j."supersededAt" IS NULL)
  LOOP
    new_id := gen_random_uuid();
    LOOP
      SELECT 'IPR-' || string_agg(substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1), '')
        INTO public_code FROM generate_series(1, 5);
      INSERT INTO "Entity" (id, kind, shortcode) VALUES (new_id, 'imageJob', public_code)
        ON CONFLICT DO NOTHING;
      EXIT WHEN FOUND;
    END LOOP;
    INSERT INTO "ImageProcessingJob" (id, shortcode, "imageId", kind, state, "sourceContentHash", "processorRevision", lane)
    VALUES (new_id, public_code, candidate.id, candidate.kind, 'pending', candidate.sha256, candidate.revision, candidate.lane);
  END LOOP;
END $$;--> statement-breakpoint

-- A new feature and generation keep these envelopes independent of all legacy sends.
WITH owed AS MATERIALIZED (
  SELECT j.id AS receipt, gen_random_uuid() AS id, j."imageId", j."runId", j.kind,
    j."sourceContentHash", j."processorRevision", j.attempts + 1 AS generation,
    CASE WHEN j.kind = 'subject_lift' THEN 'image.process.lift' ELSE 'image.process' END AS feature
  FROM "ImageProcessingJob" j
  WHERE j."supersededAt" IS NULL AND j.state = 'pending'
), envelopes AS (
  SELECT owed.*, format('{"feature":%s,"input":{"generation":%s,"imageId":%s,"kind":%s,"processorRevision":%s,"receiptId":%s,"sourceContentHash":%s},"model":null,"outputRevision":"1","parameters":null,"producer":"image","promptVersion":"1","tier":null}',
    to_json(feature), generation, to_json("imageId"), to_json(kind), "processorRevision",
    to_json(receipt), to_json("sourceContentHash")) AS canonical
  FROM owed
), filed AS (
  INSERT INTO "Ask" (id, "inputHash", feature, producer, "promptVersion", input, "maxAttempts", "availableAt", "waitCause")
  SELECT id, encode(sha256(convert_to(canonical, 'UTF8')), 'hex'), feature, 'image', '1', canonical::jsonb, 4,
    CASE WHEN kind = 'subject_lift' THEN now() + interval '24 hours' ELSE now() END,
    CASE WHEN kind = 'subject_lift' THEN 'device' END
  FROM envelopes RETURNING id
), linked AS (
  UPDATE "ImageProcessingJob" j SET "askId" = o.id, "runAt" = now(),
    "completedAt" = NULL, failures = 0, "waitReason" = NULL
  FROM owed o JOIN filed f ON f.id = o.id WHERE j.id = o.receipt
  RETURNING o.*
)
INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId")
SELECT id, 'record', 'image:' || "imageId", NULL::uuid FROM linked
UNION ALL SELECT id, 'record', 'imageJob:' || receipt, NULL FROM linked
UNION ALL SELECT id, 'run', "runId"::text, "runId" FROM linked WHERE "runId" IS NOT NULL;--> statement-breakpoint

CREATE UNIQUE INDEX "ImageProcessingJob_current_step_key" ON "ImageProcessingJob" ("imageId","kind") WHERE "supersededAt" IS NULL AND "deletedAt" IS NULL;--> statement-breakpoint

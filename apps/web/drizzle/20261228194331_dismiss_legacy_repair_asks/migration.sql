INSERT INTO "NeedsYouQuestion" (
  "id",
  "dedupeKey",
  "kind",
  "status",
  "urgency",
  "clusterKey",
  "prompt",
  "primaryEntity",
  "primaryEntityId",
  "primaryShortcode",
  "secondaryEntity",
  "secondaryEntityId",
  "secondaryShortcode",
  "memberPartyId",
  "actions",
  "metadata",
  "createdAt",
  "updatedAt"
)
SELECT
  gen_random_uuid(),
  q."clusterKey" || ':' || (ask->>'slot') || ':' || gen_random_uuid()::text,
  q."kind",
  'open',
  q."urgency",
  q."clusterKey",
  CASE
    WHEN ask ? 'item' THEN 'Which Product is “' || (ask->>'title') || '”?'
    ELSE 'Is this the order for this purchase?'
  END,
  q."primaryEntity",
  q."primaryEntityId",
  q."primaryShortcode",
  q."secondaryEntity",
  q."secondaryEntityId",
  q."secondaryShortcode",
  q."memberPartyId",
  COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'id',
        (ask->>'slot') || '.' || left(ask->>'shown', 12) || '.' || CASE
          WHEN jsonb_typeof(c->'choice') = 'string' THEN c->>'choice'
          WHEN (c->'choice') ? 'existing' THEN c->'choice'->>'existing'
          ELSE 'create'
        END,
        'label', c->>'label',
        'kind', 'repair_choice',
        'payload', CASE
          WHEN jsonb_typeof(c->'choice') = 'object' AND (c->'choice') ? 'existing' THEN
            jsonb_build_object(
              'choice', c->'choice',
              'product', jsonb_build_object('entity', 'product', 'id', c->'choice'->>'existing')
            )
          ELSE
            jsonb_build_object('choice', c->'choice')
        END
      )
      ORDER BY ord
    )
    FROM jsonb_array_elements(ask->'choices') WITH ORDINALITY AS choices(c, ord)
  ), '[]'::jsonb),
  jsonb_build_object(
    'repairAsk', ask,
    'reason', ask->>'reason',
    'unrankedActions', true
  ),
  q."createdAt",
  q."updatedAt"
FROM "NeedsYouQuestion" q
CROSS JOIN LATERAL jsonb_array_elements(q."metadata"->'repairAsks') AS ask
WHERE q."status" = 'open'
  AND jsonb_typeof(q."metadata"->'repairAsks') = 'array'
  AND CASE
    WHEN jsonb_typeof(ask->'choices') = 'array' THEN jsonb_array_length(ask->'choices') > 0
    ELSE false
  END;
--> statement-breakpoint
UPDATE "NeedsYouQuestion"
SET "status" = 'dismissed', "updatedAt" = now()
WHERE "status" = 'open' AND "metadata" ? 'repairAsks';

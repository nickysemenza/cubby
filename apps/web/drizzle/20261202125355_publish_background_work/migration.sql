WITH heads AS MATERIALIZED (
  SELECT d.at, d.value, o."currentObservationId", o.id, o."acceptedTransactionId",
    coalesce(p.cursor->'failed'->>o.id::text,
      CASE WHEN o.id::text > p.cursor->>'drained' THEN p.cursor->>'stoppedError' END) AS failure
  FROM "Decision" d JOIN "SourceOccurrence" o ON d.subject = 'bank:' || o.id
  LEFT JOIN "Pass" p ON p.name = 'statement.classify-history' AND p.key = d.value->>'selection'
  WHERE d.slot = 'accept' AND d.channel = 'assignment' AND d.value ? 'selection'
    AND o."deletedAt" IS NULL AND o."withdrawnAt" IS NULL AND o."supersededByOccurrenceId" IS NULL
    AND o.disposition = 'open'
    AND NOT EXISTS (
      SELECT 1 FROM "Decision" newer WHERE newer.subject = d.subject AND newer.slot = d.slot
        AND newer.channel = d.channel AND (newer.at, newer.id) > (d.at, d.id)
    )
    AND ((p.cursor->'failed') ? o.id::text OR (o."acceptedTransactionId" IS NULL AND NOT EXISTS (
      SELECT 1 FROM "RecordKey" k WHERE k."scopeKind" = 'bankEvent' AND k."scopeKey" = o.id::text
        AND k.entity = 'financialTransaction'
    )))
), failed AS (
  INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
  SELECT 'statementHistoryFailure', id::text, 1, 'work-publication', 'waiting', 'source:statement reconciliation', failure,
    jsonb_build_array(jsonb_build_object(
      'kind', 'evidence', 'actor', 'source:statement reconciliation', 'workClass', 'evidence_wait',
      'input', failure, 'since', to_char(at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'until', NULL, 'actions', '[]'::jsonb, 'inputHash', NULL
    )), at
  FROM heads WHERE failure IS NOT NULL
  ORDER BY id
  ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING
), stale AS (
  SELECT head.id, head.at, CASE
    WHEN head.value->>'observationId' IS DISTINCT FROM head."currentObservationId"::text
      THEN 'Waiting for fresh acceptance of the current statement observation'
    ELSE 'Waiting for fresh acceptance of the current statement account'
  END AS reason
  FROM heads head LEFT JOIN "ScopeState" state
    ON state."scopeKind" = 'bankEvent' AND state."scopeKey" = head.id::text
  WHERE head."acceptedTransactionId" IS NULL AND NOT EXISTS (
    SELECT 1 FROM "RecordKey" k WHERE k."scopeKind" = 'bankEvent' AND k."scopeKey" = head.id::text
      AND k.entity = 'financialTransaction'
  ) AND (head.value->>'observationId' IS DISTINCT FROM head."currentObservationId"::text
    OR state."firstGap" = 'Waiting for fresh acceptance of the current statement account')
)
INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
SELECT 'bankEvent', id::text, 11, 'work-publication', 'waiting', 'cubby', reason,
  jsonb_build_array(jsonb_build_object(
    'kind', 'evidence', 'actor', 'cubby', 'workClass', 'evidence_wait',
    'input', reason, 'since', to_char(at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'until', NULL, 'actions', '[]'::jsonb, 'inputHash', NULL, 'cohort', 'statement-history:stale-acceptance'
  )), at
FROM stale ORDER BY id
ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET
  gaps = CASE WHEN EXISTS (
    SELECT 1 FROM jsonb_array_elements("ScopeState".gaps) gap
    WHERE gap->>'input' = excluded."firstGap"
  ) THEN (
    SELECT jsonb_agg(CASE WHEN g.gap->>'input' = excluded."firstGap"
      THEN g.gap || '{"cohort":"statement-history:stale-acceptance"}'::jsonb ELSE g.gap END ORDER BY g.position)
    FROM jsonb_array_elements("ScopeState".gaps) WITH ORDINALITY g(gap, position)
  ) ELSE "ScopeState".gaps || excluded.gaps END,
  stage = CASE WHEN "ScopeState".gaps = '[]'::jsonb THEN excluded.stage ELSE "ScopeState".stage END,
  "nextActor" = CASE WHEN "ScopeState".gaps = '[]'::jsonb THEN excluded."nextActor" ELSE "ScopeState"."nextActor" END,
  "firstGap" = CASE WHEN "ScopeState".gaps = '[]'::jsonb THEN excluded."firstGap" ELSE "ScopeState"."firstGap" END
WHERE "ScopeState"."mergedIntoKey" IS NULL;
--> statement-breakpoint
WITH prepared AS (
  SELECT r.id, r."createdAt" AS at, coalesce(ready.all_resolved, false) AS ready
  FROM "Run" r
  JOIN LATERAL (
    SELECT o.result FROM "RunOperation" o
    WHERE o."runId" = r.id AND o.kind = 'prepare_purchase_import' AND o.state = 'completed'
    ORDER BY o."completedAt" DESC, o.id DESC LIMIT 1
  ) receipt ON true
  CROSS JOIN LATERAL (
    SELECT jsonb_array_length(receipt.result->'orders') > 0
      AND NOT jsonb_path_exists(receipt.result, '$.orders[*].lines[*] ? (@.requiresProductResolution == true)')
      AS all_resolved
  ) ready
  WHERE r.purpose = 'file_import' AND r.status = 'running' AND r."retiredAt" IS NULL AND r."deletedAt" IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM "RunOperation" o WHERE o."runId" = r.id AND o.kind = 'commit_purchase_import'
    )
), seed AS (
  SELECT *, CASE WHEN ready THEN 'agent' ELSE 'source:prepared Product evidence' END AS actor,
    CASE WHEN ready THEN 'Prepared, waiting to commit' ELSE 'Prepared import needs Product identities' END AS reason
  FROM prepared
)
INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
SELECT 'preparedImport', id::text, 1, 'work-publication', 'waiting', actor, reason,
  jsonb_build_array(jsonb_build_object(
    'kind', CASE WHEN ready THEN 'decision' ELSE 'evidence' END,
    'actor', actor, 'workClass', CASE WHEN ready THEN 'agent_work' ELSE 'evidence_wait' END,
    'input', reason, 'since', to_char(at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'until', NULL, 'actions', '[]'::jsonb, 'inputHash', NULL
  )), at
FROM seed ORDER BY id
ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING;
--> statement-breakpoint
INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
SELECT 'unknownAsk', a.id::text, 1, 'work-publication', 'waiting',
  'source:retry quote', 'Retry state is being published',
  jsonb_build_array(jsonb_build_object(
    'kind', 'answer', 'input', 'Retry state is being published', 'workClass', 'evidence_wait',
    'actor', 'source:retry quote', 'since', to_char(coalesce(a."sentAt", a."createdAt"), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'until', NULL, 'actions', '[]'::jsonb, 'inputHash', a."inputHash", 'askState', 'unknown'
  )), now()
FROM "Ask" a WHERE a.state = 'unknown' AND a."cancelledAt" IS NULL
ORDER BY a.id
ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING;

LOCK TABLE "Decision", "Email", "EmailReadSnapshot", "Entity", "QualitySnapshot",
  "RunOperation", "ScopeState", "VendorAccount" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
WITH definitions(check_key, label, position) AS (VALUES
  ('expense_product_resolution', 'This merchandise line needs its Product identity resolved.', 1),
  ('expense_spending_category', 'Expense has no spending category of its own or inherited from its Purchase.', 2)
), seed AS (
  SELECT 'expense:' || q."entityId"::text AS key,
    jsonb_agg(jsonb_build_object(
      'kind', 'decision', 'cohort', d.check_key, 'input', d.label, 'actor', 'agent',
      'workClass', 'agent_work', 'since', to_char(q."computedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'until', NULL, 'inputHash', NULL, 'actions', '[]'::jsonb
    ) ORDER BY d.position) AS gaps, q."computedAt" AS published
  FROM "QualitySnapshot" q
  JOIN "Entity" e ON e.id = q."entityId" AND e.kind = 'expense'
    AND e."deletedAt" IS NULL AND e."mergedIntoId" IS NULL
  JOIN definitions d ON q.checks->>d.check_key = 'gap'
  WHERE q.kind = 'expense'
  GROUP BY q."entityId", q."computedAt"
)
INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
SELECT 'quality', key, 1, 'derived-work', 'waiting', 'agent', gaps->0->>'input', gaps, published
FROM seed ORDER BY key
ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING;
--> statement-breakpoint
WITH open_import AS MATERIALIZED (
  SELECT "Email".id::text AS key,
    to_char(coalesce(snapshot."relationshipFactsComputedAt", "Email"."createdAt"), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS since,
    CASE
          WHEN EXISTS (
  SELECT 1 FROM "Decision" distinct_choice
  WHERE distinct_choice.subject = 'email:' || "Email".id::text
    AND distinct_choice.channel = 'assignment'
    AND distinct_choice.slot LIKE 'link:%'
    AND distinct_choice.kind = 'set'
    AND distinct_choice.value->>'decision'::text = 'distinct'
    AND distinct_choice."actorKind" = 'member'
    AND distinct_choice.value->>'evidenceChecksum' = "Email".checksum
    AND NOT EXISTS (
      SELECT 1 FROM "Decision" newer_choice
      WHERE newer_choice.subject = distinct_choice.subject
        AND newer_choice.channel = distinct_choice.channel
        AND newer_choice.slot = distinct_choice.slot
        AND (newer_choice.at, newer_choice.id) > (distinct_choice.at, distinct_choice.id)
    )
) AND NOT EXISTS (
  SELECT 1 FROM "Decision" purchaser
  WHERE purchaser.subject = 'email:' || "Email".id::text
    AND purchaser.channel = 'assignment'
    AND purchaser.slot = 'purchaser'
    AND purchaser.kind = 'set'
    AND purchaser.value->>'checksum' = "Email".checksum
)
            THEN 'Unresolved mail import'
          WHEN (
  EXISTS (
    SELECT 1 FROM "RunOperation" question
    WHERE question.kind = 'target_outcome'
      AND question.state = 'completed'
      AND question.result->'mailOutcome' IS NOT NULL
      AND question.result #>> '{target,entityId}' = "Email".id::text
      AND question.result #>> '{mailOutcome,checksum}' = "Email".checksum
      AND question.result #>> '{mailOutcome,judgment,question}' = 'purchase_link'
      AND NOT EXISTS (
        SELECT 1 FROM "Decision" purchaser
        WHERE purchaser.subject = 'email:' || "Email".id::text
          AND purchaser.channel = 'assignment'
          AND purchaser.slot = 'purchaser'
          AND purchaser.kind = 'set'
          AND purchaser.value->>'checksum' = "Email".checksum
          AND purchaser.at >= question."completedAt"
      )
      AND NOT EXISTS (
        SELECT 1 FROM "RunOperation" newer
        WHERE newer.kind = 'target_outcome' AND newer.state = 'completed'
          AND left(newer.result #>> '{target,entityId}',64) = "Email".id::text
          AND newer.result #>> '{target,entityId}' = "Email".id::text
          AND newer."completedAt" > question."completedAt"
      )
  ) OR EXISTS (
    SELECT 1 FROM "Decision" explicit_question
    WHERE explicit_question.subject = 'email:' || "Email".id::text
      AND explicit_question.channel = 'assignment'
      AND explicit_question.slot = 'outcome:' || "Email".checksum
      AND explicit_question.kind = 'set'
      AND explicit_question.value->>'question' = 'purchase_link'
      AND NOT EXISTS (
        SELECT 1 FROM "Decision" purchaser
        WHERE purchaser.subject = explicit_question.subject
          AND purchaser.channel = 'assignment'
          AND purchaser.slot = 'purchaser'
          AND purchaser.kind = 'set'
          AND purchaser.value->>'checksum' = "Email".checksum
          AND purchaser.at >= explicit_question.at
      )
      AND NOT EXISTS (
        SELECT 1 FROM "Decision" newer
        WHERE newer.subject = explicit_question.subject
          AND newer.channel = explicit_question.channel
          AND newer.slot = explicit_question.slot
          AND newer.kind = 'set'
          AND newer.at > explicit_question.at
      )
      AND NOT EXISTS (
        SELECT 1 FROM "RunOperation" newer
        WHERE newer.kind = 'target_outcome' AND newer.state = 'completed'
          AND left(newer.result #>> '{target,entityId}',64) = "Email".id::text
          AND newer.result #>> '{target,entityId}' = "Email".id::text
          AND newer."completedAt" > explicit_question.at
      )
  )
) THEN 'Which Purchase did this order confirm, or is it distinct?'
          WHEN EXISTS (
  SELECT 1 FROM "Decision" purchaser
  WHERE purchaser.subject = 'email:' || "Email".id::text
    AND purchaser.channel = 'assignment'
    AND purchaser.slot = 'purchaser'
    AND purchaser.kind = 'set'
    AND purchaser.value->>'checksum' = "Email".checksum
) OR EXISTS (
  SELECT 1 FROM "Decision" distinct_choice
  WHERE distinct_choice.subject = 'email:' || "Email".id::text
    AND distinct_choice.channel = 'assignment'
    AND distinct_choice.slot LIKE 'link:%'
    AND distinct_choice.kind = 'set'
    AND distinct_choice.value->>'decision'::text = 'distinct'
    AND distinct_choice."actorKind" = 'member'
    AND distinct_choice.value->>'evidenceChecksum' = "Email".checksum
    AND NOT EXISTS (
      SELECT 1 FROM "Decision" newer_choice
      WHERE newer_choice.subject = distinct_choice.subject
        AND newer_choice.channel = distinct_choice.channel
        AND newer_choice.slot = distinct_choice.slot
        AND (newer_choice.at, newer_choice.id) > (distinct_choice.at, distinct_choice.id)
    )
)
            THEN 'Unresolved mail import'
          WHEN EXISTS (
            SELECT 1 FROM "RunOperation" op
            WHERE op.kind = 'target_outcome' AND op.result->'mailOutcome' IS NOT NULL
              AND op.result #>> '{target,entityId}' = "Email".id::text
              AND op.result #>> '{mailOutcome,checksum}' = "Email".checksum
              AND op.result #>> '{mailOutcome,judgment,question}' = 'purchaser'
              AND NOT EXISTS (
                SELECT 1 FROM "VendorAccount" account
                WHERE account."ledgerPartyId" = "Email"."ledgerPartyId"
                  AND account."ledgerPartyId"::text = op.result #>> '{mailOutcome,purchaserGroup,partyId}'
                  AND account."vendorId"::text = op.result #>> '{mailOutcome,purchaserGroup,vendorId}'
                  AND account."updatedAt" > op."completedAt"
                  AND account."standingMailPurchaser" AND account."deletedAt" IS NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM "Decision" purchaser
                WHERE purchaser.subject = 'email:' || "Email".id::text
                  AND purchaser.channel = 'assignment'
                  AND purchaser.slot = 'purchaser'
                  AND purchaser.kind = 'set'
                  AND purchaser.value->>'checksum' = "Email".checksum
                  AND purchaser.at >= op."completedAt"
              )
              AND NOT EXISTS (SELECT 1 FROM "RunOperation" newer
                WHERE newer.kind = 'target_outcome' AND newer.state = 'completed'
                  AND left(newer.result #>> '{target,entityId}',64) = "Email".id::text
                  AND newer.result #>> '{target,entityId}' = "Email".id::text
                  AND newer."completedAt" > op."completedAt")
          ) THEN 'Which member bought this order from ' || coalesce(lower(substring("Email".sender from '@([^>[:space:]]+)')), 'an unknown sender')
          ELSE 'Unresolved mail import' END AS reason
  FROM "EmailReadSnapshot" snapshot
  JOIN "Email" ON "Email".id = snapshot."entityId"
    AND "Email".status = 'unsettled' AND "Email"."deletedAt" IS NULL
  WHERE (snapshot."relationshipFacts" #>> '{outcome,outcome}') IN ('needs_research', 'needs_member')
), research AS (
  UPDATE "ScopeState" state SET gaps = state.gaps || jsonb_build_array(jsonb_build_object(
    'kind', 'decision', 'input', question.reason, 'actor', 'agent', 'cohort', 'email:import-gap',
    'since', question.since, 'until', NULL, 'actions', '[]'::jsonb, 'inputHash', NULL)),
    stage = CASE WHEN state.gaps = '[]'::jsonb THEN 'waiting' ELSE state.stage END,
    "nextActor" = CASE WHEN state.gaps = '[]'::jsonb THEN 'agent' ELSE state."nextActor" END,
    "firstGap" = CASE WHEN state.gaps = '[]'::jsonb THEN question.reason ELSE state."firstGap" END
  FROM open_import question
  WHERE state."scopeKind" = 'emailState' AND state."scopeKey" = question.key
    AND state."mergedIntoKey" IS NULL AND question.reason = 'Unresolved mail import'
    AND NOT state.gaps @> '[{"cohort":"email:import-gap"}]'
  RETURNING 1
)
SELECT count(*) AS restored_email_research FROM research;

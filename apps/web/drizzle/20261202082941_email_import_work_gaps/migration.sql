LOCK TABLE "Decision", "Email", "EmailReadSnapshot", "RunOperation", "ScopeDirty", "ScopeState", "VendorAccount" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
-- Publish the action-free research gaps from retained outcomes. Identity
-- questions need the action proof of the Email reconciler.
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
), identity AS (
  INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, "availableAt", "admittedAt", "claimToken")
  SELECT 'emailState', question.key, 'money', 'Email import question handoff', now() + interval '15 minutes', now(),
    'ffffffff-ffff-4fff-bfff-ffffffffffff'::uuid
  FROM open_import question
  JOIN "ScopeState" state ON state."scopeKind" = 'emailState' AND state."scopeKey" = question.key AND state."mergedIntoKey" IS NULL
  WHERE question.reason <> 'Unresolved mail import'
  ORDER BY question.key
  ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET
    seq = "ScopeDirty".seq + 1, reason = excluded.reason,
    "admittedAt" = coalesce("ScopeDirty"."admittedAt", excluded."admittedAt"),
    "availableAt" = excluded."availableAt", "claimToken" = excluded."claimToken", "claimDeadline" = NULL,
    "claimedSeq" = NULL, attempts = 0, conflicts = 0, "waitCause" = NULL, "lastError" = NULL, "updatedAt" = now()
  RETURNING 1
)
SELECT (SELECT count(*) FROM research) AS research, (SELECT count(*) FROM identity) AS identity;
--> statement-breakpoint
DROP INDEX "EmailReadSnapshot_work_import_gap_idx";

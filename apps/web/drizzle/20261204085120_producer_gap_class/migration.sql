-- Producers own gap classification. Store the read-time classifier's verdict,
-- the roster basis and a cause code on every stored gap, hidden field gaps
-- included, then restate each row's stage, next actor and first gap.
LOCK TABLE "ScopeState" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE "Drift" IN SHARE MODE;

-- Prepared-import Work is derived from the prepare receipt.
DELETE FROM "ScopeState"
WHERE "scopeKind" = 'preparedImport' AND rules = 'work-publication';

WITH drift_field AS (
  SELECT p."scopeKind", p."scopeKey", changes.table_name, field FROM "Drift" p
  CROSS JOIN LATERAL (
    SELECT change->>'table' AS table_name, change->'to' AS "values"
    FROM jsonb_array_elements(p.difference->'updates') change
    UNION ALL
    SELECT change->>'table', change->'values'
    FROM jsonb_array_elements(p.difference->'inserts') change
  ) changes CROSS JOIN LATERAL jsonb_object_keys(changes."values") field
), classified AS (
  SELECT state."scopeKind", state."scopeKey",
    jsonb_agg(stored.gap || jsonb_build_object(
      'workClass', CASE WHEN classification.hold IS NOT NULL THEN 'member_hold'
        WHEN stored.gap->>'workClass' IS NOT NULL THEN stored.gap->>'workClass'
        WHEN stored.gap->>'kind' IN ('evidence', 'time') THEN 'evidence_wait'
        WHEN stored.gap->>'kind' = 'answer' AND stored.gap->>'actor' <> 'you' THEN 'evidence_wait'
        ELSE 'agent_work' END,
      'holdKind', classification.hold,
      'actor', CASE WHEN classification.hold IS NOT NULL THEN 'you'
        WHEN stored.gap->>'actor' = 'you' AND stored.gap->>'kind' = 'evidence' THEN 'cubby'
        WHEN stored.gap->>'actor' = 'you' THEN 'agent'
        ELSE stored.gap->>'actor' END,
      'roster', CASE
        WHEN state."scopeKind" = 'purchaseEvent'
          AND (stored.gap->>'holdKind' = 'duplicate'
            OR (stored.gap->>'kind' = 'decision'
              AND jsonb_array_length(classification.actions) > 0
              AND NOT EXISTS (SELECT FROM jsonb_array_elements(classification.actions) action
                WHERE action->>'channel' IS DISTINCT FROM 'identity'
                  OR NOT coalesce(starts_with(action->>'field', 'financialTransaction:'), false))))
          THEN 'candidates'
        WHEN classification.actions @> '[{"field":"groupAnswer"}]'::jsonb THEN 'standing'
        ELSE 'stable' END,
      'cause', CASE stored.gap->>'input'
        WHEN 'approval of the change to accepted records' THEN 'kernel.held-baseline'
        WHEN 'Cubby''s check that the change keeps recorded money' THEN 'kernel.drift-check'
        WHEN 'whether these two records are the same' THEN 'kernel.merge-refused'
        WHEN 'both records to exist before they can merge' THEN 'kernel.merge-refused'
        WHEN 'Retry state is being published' THEN 'ask.retry-publication'
        ELSE state."scopeKind" || '.' || (stored.gap->>'kind') END
    ) ORDER BY stored.ordinal) AS gaps
  FROM "ScopeState" state
  LEFT JOIN "Drift" p USING ("scopeKind", "scopeKey")
  CROSS JOIN LATERAL jsonb_array_elements(state.gaps) WITH ORDINALITY stored(gap, ordinal)
  CROSS JOIN LATERAL (
    SELECT actions, CASE
      WHEN stored.gap->>'actor' <> 'you' THEN NULL
      WHEN state."scopeKind" = 'preparedImport'
        AND stored.gap->>'workClass' = 'member_hold'
        AND stored.gap->>'holdKind' = 'identity_ambiguity'
        THEN 'identity_ambiguity'
      WHEN jsonb_array_length(actions) = 0 THEN NULL
      WHEN stored.gap->>'input' = 'approval of the change to accepted records' THEN CASE
        WHEN EXISTS (SELECT FROM drift_field f
                     WHERE f."scopeKind" = state."scopeKind" AND f."scopeKey" = state."scopeKey"
                       AND (field ~* '(amount|currency|price|cost|total|tax|discount|shipping|allocation|settlement|refund|payment)'
                        OR (table_name = 'FinancialTransaction' AND field IN ('kind', 'status', 'transactionDate', 'postedDate'))
                        OR (table_name = 'Expense' AND field IN ('economicRole', 'lineKind', 'lineBasis'))))
          OR EXISTS (SELECT FROM jsonb_array_elements(p.difference->'removals') change
                     WHERE change->>'table' IN ('FinancialTransaction', 'FinancialTransactionAllocation', 'Expense', 'Purchase'))
          THEN 'settlement_conflict'
        WHEN EXISTS (SELECT FROM drift_field f
                     WHERE f."scopeKind" = state."scopeKind" AND f."scopeKey" = state."scopeKey"
                       AND (field ~ '^(account|owner|identity|purchaser|vendor|ledgerParty|binding|orderId|transactionId|purchaseId|productId|brandId|expenseId|sourceId|targetId)'))
          OR coalesce(jsonb_array_length(p.difference #> '{ownership,add}'), 0)
           + coalesce(jsonb_array_length(p.difference #> '{ownership,remove}'), 0)
           + coalesce(jsonb_array_length(p.difference #> '{bindings,add}'), 0)
           + coalesce(jsonb_array_length(p.difference #> '{bindings,remove}'), 0)
           + coalesce(jsonb_array_length(p.difference->'rejections'), 0)
           + coalesce(jsonb_array_length(p.difference->'merges'), 0) > 0
          THEN CASE WHEN NOT coalesce(p.difference @> '{"memberSweep":true}'::jsonb, false)
            THEN 'settlement_conflict' ELSE 'identity_ambiguity' END
        END
      WHEN stored.gap->>'workClass' = 'member_hold'
        AND stored.gap->>'holdKind' = 'settlement_conflict'
        AND ((state."scopeKind" = 'transferPair' AND stored.gap->>'input' = 'which opposite bank event is the same transfer')
          OR (state."scopeKind" = 'purchaseEvent' AND state."scopeKey" LIKE 'payment:%'
            AND stored.gap->>'input' = 'which bank charge pays this order'))
        THEN 'identity_ambiguity'
      WHEN stored.gap->>'workClass' = 'member_hold' THEN stored.gap->>'holdKind'
      WHEN stored.gap->>'workClass' IS NOT NULL OR stored.gap->>'kind' <> 'decision' OR state."scopeKind" = 'fields' THEN NULL
      WHEN actions @> '[{"channel":"identity"}]'::jsonb
        THEN CASE WHEN state."scopeKind" = 'transferPair' OR (state."scopeKind" = 'purchaseEvent' AND state."scopeKey" LIKE 'payment:%')
          THEN 'identity_ambiguity' ELSE 'duplicate' END
      WHEN EXISTS (SELECT FROM jsonb_array_elements(actions) action
        WHERE action->>'field' IN ('accountId', 'vendorId', 'purchaseId', 'link') OR action->>'field' LIKE 'link:%')
        THEN 'identity_ambiguity'
      END AS hold
    FROM (SELECT coalesce(stored.gap->'actions', '[]'::jsonb) AS actions) gap_actions
    OFFSET 0
  ) classification
  WHERE state.gaps <> '[]'::jsonb
  GROUP BY state."scopeKind", state."scopeKey"
)
UPDATE "ScopeState" s SET
  gaps = classified.gaps,
  stage = CASE WHEN s.stage IN ('needs_you', 'waiting')
    THEN CASE WHEN classified.gaps->0->>'workClass' = 'member_hold' THEN 'needs_you' ELSE 'waiting' END
    ELSE s.stage END,
  "nextActor" = classified.gaps->0->>'actor',
  "firstGap" = classified.gaps->0->>'input'
FROM classified
WHERE s."scopeKind" = classified."scopeKind" AND s."scopeKey" = classified."scopeKey";

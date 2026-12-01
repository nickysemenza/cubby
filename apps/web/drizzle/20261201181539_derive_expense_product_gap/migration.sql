-- A dismissal waives only the proven Expense. Existing waivers, member line
-- assignments and source-scoped judgments keep their original authority.
LOCK TABLE "DataException", "Decision", "EvidenceBinding", "Expense", "FactKey",
  "Purchase", "RecordKey", "RunFinding", "SourceOrderObservation" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
WITH dismissed AS MATERIALIZED (
  SELECT f.* FROM "RunFinding" f
  WHERE f.kind = 'product_unresolved' AND f.status = 'rejected' AND f.active
    AND f."proposedFix" IS NULL AND f.resolutions @> '[{"authority":"member","verdict":"dismissed"}]'
), accepted_lines AS MATERIALIZED (
  SELECT line.*, o."sourceKind", o."sourceExternalKey", o.checksum, o."ledgerPartyId",
    (SELECT count(*) FROM jsonb_array_elements(o.extraction#>'{candidate,lines}') item
     WHERE item->>'lineKind' = 'principal') AS principals
  FROM (
 SELECT accepted.id AS "sourceOrderId", accepted."boundPurchaseId"::uuid AS "purchaseId",
   (binding->>'lineIndex')::int AS "lineIndex",
   CASE WHEN choice.kind='none' THEN owned."entityId"::uuid
     WHEN choice.kind='set' AND jsonb_typeof(choice.value)='string' THEN (choice.value#>>'{}')::uuid
     ELSE coalesce((binding->>'legacyExpenseId')::uuid,owned."entityId"::uuid) END AS "expenseId",
   accepted.extraction
 FROM (
  SELECT bound_order.* FROM (
  SELECT observation.*, owner."entityId" AS "acceptedPurchaseId",
    CASE WHEN owner."rejectedAt" IS NULL THEN live_owner.id END AS "boundPurchaseId"
  FROM "SourceOrderObservation" observation
  LEFT JOIN LATERAL (
    SELECT * FROM "EvidenceBinding" binding WHERE binding."factKind"='orderObservation'
      AND binding."factId"=observation.id::text

    ORDER BY CASE binding.basis WHEN 'decision' THEN 0 WHEN 'baseline' THEN 1 ELSE 2 END LIMIT 1
  ) binding ON true
  LEFT JOIN "RecordKey" owner ON owner.entity='purchase' AND owner."scopeKind"='purchaseEvent'
    AND owner."scopeKey"=CASE WHEN binding.basis='baseline' AND binding."scopeKind"='purchaseEvent'
      THEN binding."scopeKey" ELSE binding."eventKey" END
    AND (owner."mergedAt" IS NULL OR (
      binding.basis='baseline'
      AND NOT EXISTS (SELECT 1 FROM "RecordKey" active_owner
        WHERE active_owner.entity=owner.entity AND active_owner."scopeKind"=owner."scopeKind"
          AND active_owner."scopeKey"=owner."scopeKey" AND active_owner."mergedAt" IS NULL)
    ))
  LEFT JOIN "Purchase" live_owner ON live_owner.id=owner."entityId" AND ("live_owner"."deletedAt" is null)
  WHERE observation.id IN (
    SELECT CASE WHEN pg_input_is_valid(candidate."factId", 'uuid') THEN candidate."factId"::uuid END
    FROM "RecordKey" candidate_owner
    JOIN "EvidenceBinding" candidate ON candidate."factKind"='orderObservation'
      AND (candidate."eventKey"=candidate_owner."scopeKey"
        OR (candidate."scopeKind"='purchaseEvent' AND candidate."scopeKey"=candidate_owner."scopeKey"))
    WHERE candidate_owner.entity='purchase' AND candidate_owner."scopeKind"='purchaseEvent'
      AND (candidate_owner."mergedAt" IS NULL OR (
        candidate.basis='baseline'
        AND candidate."scopeKind"='purchaseEvent' AND candidate."scopeKey"=candidate_owner."scopeKey"
      ))
      AND candidate_owner."rejectedAt" IS NULL
      AND candidate_owner."entityId" IN (SELECT "entityId" FROM dismissed WHERE "entityKind" = 'purchase')
  )
) bound_order
  WHERE bound_order."boundPurchaseId" IN (SELECT "entityId" FROM dismissed WHERE "entityKind" = 'purchase')
) accepted
 LEFT JOIN LATERAL (
   SELECT p."scopeKey" FROM "RecordKey" p WHERE p.entity='purchase' AND p."entityId"=accepted."boundPurchaseId"
     AND p."scopeKind"='purchaseEvent' AND p."mergedAt" IS NULL AND p."rejectedAt" IS NULL
   ORDER BY p."scopeKey" LIMIT 1
 ) owner ON true
 LEFT JOIN LATERAL (
   SELECT f.key FROM "FactKey" f WHERE f."factKind"='orderObservation' AND f."factId"=accepted.id::text
     AND f.key LIKE 'order:'||accepted."ledgerPartyId"::text||':%' LIMIT 1
 ) event ON true
 CROSS JOIN LATERAL jsonb_array_elements(accepted."productBindings") binding
 LEFT JOIN LATERAL (
   SELECT d.kind,d.value FROM "Decision" d WHERE d.channel='assignment'
     AND d.subject IN ('purchaseEvent:'||owner."scopeKey",'purchaseEvent:'||event.key)
     AND d.field='line-record:'||coalesce(binding->>'stableLineId',binding->>'lineIndex')
   ORDER BY d.at DESC,d.id DESC LIMIT 1
 ) choice ON true
 LEFT JOIN "RecordKey" owned ON owned.entity='expense' AND owned."scopeKind"='purchaseEvent'
   AND owned."scopeKey"=owner."scopeKey" AND owned."mergedAt" IS NULL AND owned."rejectedAt" IS NULL
   AND owned."naturalKey"=CASE WHEN accepted.extraction#>>'{candidate,sourceEvent}'='refunded' THEN 'refund:'||accepted.id::text||':' ELSE '' END
      || 'line:' || coalesce(binding->>'stableLineId',binding->>'lineIndex')
) line
  JOIN "SourceOrderObservation" o ON o.id = line."sourceOrderId"
  WHERE line.extraction->'candidate'->'lines'->line."lineIndex"->>'lineKind' = 'principal'
), proven AS (
  SELECT f.id, e.id AS expense_id FROM dismissed f JOIN "Expense" e
    ON (f."entityKind" = 'expense' AND f."entityId" = e.id)
    OR (f."entityKind" = 'purchase' AND f."entityId" = e."purchaseId"
      AND f."evidenceFingerprint" = 'replacement:' || e.id)
  UNION
  SELECT f.id, l."expenseId" FROM dismissed f JOIN accepted_lines l
    ON f."entityKind" = 'purchase' AND f."entityId" = l."purchaseId"
      AND f."ledgerPartyId" = l."ledgerPartyId"
  JOIN "Expense" e ON e.id = l."expenseId" AND e."purchaseId" = l."purchaseId"
  WHERE (l.principals = 1 AND f."evidenceFingerprint" = encode(sha256(convert_to(
    format('{"source":{"kind":%s,"externalKey":%s,"checksum":%s},"kind":"product_unresolved","purchaseId":%s,"proposedFix":null}',
      to_json(l."sourceKind"), to_json(l."sourceExternalKey"), to_json(l.checksum), to_json(l."purchaseId")), 'UTF8')), 'hex'))
    OR EXISTS (
      -- Verify the original producer's line hash against retained reasons. A title
      -- or a position in a multi-item Purchase is never proof of correspondence.
      SELECT 1 FROM "Decision" d
      WHERE d.channel = 'assignment' AND d.kind = 'set' AND d.value->>'kind' = 'unresolved'
        AND d.subject IN (
          SELECT 'purchaseEvent:' || rk."scopeKey" FROM "RecordKey" rk
          WHERE rk."scopeKind" = 'purchaseEvent' AND rk.entity = 'purchase' AND rk."entityId" = l."purchaseId"
          UNION ALL SELECT 'purchaseEvent:' || fk.key FROM "FactKey" fk
          WHERE fk."factKind" = 'orderObservation' AND fk."factId" = l."sourceOrderId"::text
        )
        AND f."evidenceFingerprint" IN (
          encode(sha256(convert_to(format('{"observationId":%s,"lineIndex":%s,"reason":%s}',
            to_json(l."sourceOrderId"), l."lineIndex", d.value->'reason'), 'UTF8')), 'hex'),
          encode(sha256(convert_to(format('{"expenseId":%s,"lineIndex":%s,"observationId":%s,"reason":%s}',
            to_json(e.id), l."lineIndex", to_json(l."sourceOrderId"), d.value->'reason'), 'UTF8')), 'hex')
        )
    )
), unique_line AS (
  SELECT id, min(expense_id::text)::uuid AS expense_id FROM proven GROUP BY id HAVING count(*) = 1
)
INSERT INTO "DataException" ("entityKind", "entityId", "check", reason, note)
SELECT DISTINCT ON (e.id) 'expense', e.id, 'expense_product_resolution', 'insufficient_detail',
  'Member dismissed the Product identity question for this line.'
FROM unique_line u JOIN "Expense" e ON e.id = u.expense_id
WHERE e."deletedAt" IS NULL AND e."productId" IS NULL
ON CONFLICT ("entityId", "check") DO NOTHING;
--> statement-breakpoint
-- The stored judgment, proposed fix, fingerprint, dates and ordered resolutions
-- remain the source-scoped history, including for unbound or ambiguous lines.
UPDATE "RunFinding" SET active = false, status = 'superseded'
WHERE kind = 'product_unresolved' AND active AND status = 'pending';

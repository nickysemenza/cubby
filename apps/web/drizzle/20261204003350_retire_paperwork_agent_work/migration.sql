WITH affected AS MATERIALIZED (
  SELECT s."scopeKey", s.gaps, split_part(s."scopeKey", ':', 3)::uuid AS purchase_id
  FROM "ScopeState" s
  WHERE s."scopeKind" = 'purchaseEvent' AND starts_with(s."scopeKey", 'work:purchase:')
    AND s.gaps @> '[{"cohort":"purchasesNotReconciling"}]' AND s."mergedIntoKey" IS NULL
  ORDER BY s."scopeKey" FOR UPDATE
), projected AS (
  SELECT old."scopeKey", coalesce(jsonb_agg(
    CASE WHEN gap->>'cohort' = 'purchasesNotReconciling'
      THEN (gap - 'cohort' - 'workClass' - 'holdKind') || jsonb_build_object(
        'kind', 'evidence', 'actor', 'source:order paperwork',
        'input', 'priced paperwork lines that explain the recorded Purchase total',
        'relatedSubjects', jsonb_build_array('purchase:' || old.purchase_id::text))
      ELSE gap END ORDER BY ordinal
  ) FILTER (WHERE gap->>'cohort' IS DISTINCT FROM 'purchasesNotReconciling' OR
    (p.id IS NOT NULL AND NOT EXISTS (
      SELECT FROM "RecordKey" owner WHERE owner."scopeKind" = 'purchaseEvent' AND owner.entity = 'purchase'
        AND owner."entityId" = p.id AND owner."mergedAt" IS NULL AND owner."rejectedAt" IS NULL
        AND (starts_with(owner."scopeKey", 'order:') OR EXISTS (
          SELECT FROM "EvidenceBinding" b WHERE b."factKind" = 'orderObservation'
            AND (b."eventKey" = owner."scopeKey" OR
              (b.basis = 'baseline' AND b."scopeKind" = 'purchaseEvent' AND b."scopeKey" = owner."scopeKey"))
        ))
    ))), '[]'::jsonb) AS gaps
  FROM affected old
  CROSS JOIN LATERAL jsonb_array_elements(old.gaps) WITH ORDINALITY AS entries(gap, ordinal)
  LEFT JOIN "Purchase" p ON p.id = old.purchase_id AND p."deletedAt" IS NULL
  GROUP BY old."scopeKey"
)
UPDATE "ScopeState" s SET gaps = projected.gaps,
  stage = CASE WHEN s.stage NOT IN ('waiting', 'needs_you', 'done') THEN s.stage
    WHEN projected.gaps = '[]'::jsonb THEN 'done'
    WHEN projected.gaps @> '[{"actor":"you"}]' THEN 'needs_you' ELSE 'waiting' END,
  "nextActor" = projected.gaps->0->>'actor',
  "firstGap" = projected.gaps->0->>'input'
FROM projected WHERE s."scopeKind" = 'purchaseEvent' AND s."scopeKey" = projected."scopeKey";

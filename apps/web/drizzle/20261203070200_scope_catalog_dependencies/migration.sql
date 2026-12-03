LOCK TABLE "Ask", "AskScope", "ScopeDep", "ScopeDirty" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- Refresh only previously accepted work. An ordinary evidence wake may
-- replace this queue reason and file a new question.
WITH converted AS (
  UPDATE "ScopeDirty" q
  SET reason = 'stored-answer-follow-up', seq = q.seq + 1
  FROM "ScopeState" s
  WHERE (s."scopeKind", s."scopeKey") = (q."scopeKind", q."scopeKey")
    AND q."scopeKind" = 'fields' AND s."reconciledAt" IS NOT NULL
    AND s."reconciliationBasis" ? 'facts'
    AND q.reason <> 'stored-answer-follow-up'
  RETURNING q."scopeKind", q."scopeKey"
), unlinked AS (
  UPDATE "AskScope" l SET "cancelledAt" = now()
  FROM converted c, "Ask" a
  WHERE (l."scopeKind", l."scopeKey") = (c."scopeKind", c."scopeKey")
    AND a.id = l."askId" AND a.attempts = 0 AND a."sentAt" IS NULL
    AND l."cancelledAt" IS NULL AND l."runId" IS NULL
  RETURNING l."askId", l."scopeKind", l."scopeKey"
)
UPDATE "Ask" a SET "cancelledAt" = now(), "claimToken" = NULL, "claimDeadline" = NULL
WHERE a.id IN (SELECT "askId" FROM unlinked)
  AND a.attempts = 0 AND a."sentAt" IS NULL
  AND NOT EXISTS (
    SELECT FROM "AskScope" l WHERE l."askId" = a.id AND l."cancelledAt" IS NULL
      AND NOT EXISTS (
        SELECT FROM unlinked u
        WHERE (u."askId", u."scopeKind", u."scopeKey") = (l."askId", l."scopeKind", l."scopeKey")
      )
  );
--> statement-breakpoint
-- The last published scope identifies the record; live foreign keys identify
-- its selected references. Keep exact preceding record and Answer dependencies.
DO $backfill$
DECLARE ref record;
BEGIN
  FOR ref IN
    SELECT DISTINCT c.conrelid::regclass AS source, dst.relname AS target,
      lower(left(src.relname, 1)) || substr(src.relname, 2) AS entity,
      from_col.attname AS field
    FROM pg_constraint c
    JOIN pg_class src ON src.oid = c.conrelid
    JOIN pg_class dst ON dst.oid = c.confrelid
    JOIN pg_attribute from_col ON from_col.attrelid = c.conrelid AND from_col.attnum = c.conkey[1]
    JOIN pg_attribute to_col ON to_col.attrelid = c.confrelid AND to_col.attnum = c.confkey[1]
    WHERE c.contype = 'f' AND cardinality(c.conkey) = 1 AND to_col.attname = 'id'
      AND EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = src.oid AND a.attname = 'id')
      AND EXISTS (
        SELECT FROM "ScopeState" s WHERE s."scopeKind" = 'fields'
          AND starts_with(s."scopeKey", lower(left(src.relname, 1)) || substr(src.relname, 2) || ':')
      )
  LOOP
    EXECUTE format(
      'INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
       SELECT s."scopeKind", s."scopeKey", %L || r.%I::text
       FROM "ScopeState" s JOIN %s r ON r.id::text = split_part(s."scopeKey", '':'', 2)
       WHERE s."scopeKind" = ''fields'' AND starts_with(s."scopeKey", %L) AND r.%I IS NOT NULL
       ON CONFLICT DO NOTHING',
      'index:fields.label.' || ref.target || ':', ref.field, ref.source, ref.entity || ':', ref.field
    );
  END LOOP;
END
$backfill$;
--> statement-breakpoint
-- Restore shown precedent labels and value-specific veto keys retained
-- with field questions. Existing exact row and decision keys remain.
WITH questions AS MATERIALIZED (
  SELECT s."scopeKey", a.input->'input' AS question
  FROM "ScopeState" s
  CROSS JOIN LATERAL jsonb_array_elements(s.inputs) input
  JOIN "Ask" a ON a."inputHash" = input->>'inputHash'
  WHERE s."scopeKind" = 'fields' AND a.feature IN ('field-suggestion', 'field-research')
), keys AS (
  SELECT q."scopeKey", 'index:fields.label.' || upper(left(e.kind::text, 1))
    || substr(e.kind::text, 2) || ':' || e.id::text AS key
  FROM questions q
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(q.question->'precedents') = 'array' THEN q.question->'precedents' ELSE '[]'::jsonb END) shown
  JOIN "Entity" e ON e.id = CASE WHEN pg_input_is_valid(shown->>'value', 'uuid')
    THEN (shown->>'value')::uuid END
  UNION
  SELECT q."scopeKey", 'index:decision.fieldVeto:['
    || to_json(q.question->>'entity')::text || ',' || to_json(q.question->>'field')::text || ','
    || to_json(q.question->'row'->>(q.question->>'field'))::text || ']'
  FROM questions q WHERE jsonb_typeof(q.question->'row'->(q.question->>'field')) = 'string'
)
INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
SELECT 'fields', "scopeKey", key FROM keys
ON CONFLICT DO NOTHING;
--> statement-breakpoint
WITH RECURSIVE ancestors(kind, scope, label, id) AS (
  SELECT "scopeKind", "scopeKey", split_part(key, ':', 2),
    split_part(key, ':', 3)::uuid
  FROM "ScopeDep"
  WHERE "scopeKind" = 'fields'
    AND (key LIKE 'index:fields.label.ProductCategory:%' OR key LIKE 'index:fields.label.SpendingCategory:%'
      OR key LIKE 'index:fields.label.Project:%' OR key LIKE 'index:fields.label.Task:%')
  UNION
  SELECT a.kind, a.scope, a.label, coalesce(p."parentId", s."parentId", project."parentProjectId", task."parentTaskId")
  FROM ancestors a
  LEFT JOIN "ProductCategory" p ON a.label = 'fields.label.ProductCategory' AND p.id = a.id
  LEFT JOIN "SpendingCategory" s ON a.label = 'fields.label.SpendingCategory' AND s.id = a.id
  LEFT JOIN "Project" project ON a.label = 'fields.label.Project' AND project.id = a.id
  LEFT JOIN "Task" task ON a.label = 'fields.label.Task' AND task.id = a.id
  WHERE coalesce(p."parentId", s."parentId", project."parentProjectId", task."parentTaskId") IS NOT NULL
)
INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
SELECT kind, scope, 'index:' || label || ':' || id::text FROM ancestors
ON CONFLICT DO NOTHING;
--> statement-breakpoint
DELETE FROM "ScopeDep"
WHERE key ~ '^(column|table):' AND (
  "scopeKind" = 'fields'
  OR ("scopeKind" = 'emailState' AND split_part(key, ':', 2) IN ('Vendor', 'LedgerParty'))
);

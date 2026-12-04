WITH live_aliases AS MATERIALIZED (
  SELECT 'index:financialAccount.statementAlias:[' ||
    CASE WHEN nullif(a->>'externalAccountId', '') IS NOT NULL THEN '"external",'
      ELSE '"descriptor",' END || to_json(a->>'source')::text || ',' ||
    to_json(CASE WHEN nullif(a->>'externalAccountId', '') IS NOT NULL
      THEN a->>'externalAccountId' ELSE lower(btrim(regexp_replace(normalize(a->>'alias', NFKC), '[[:space:]]+', ' ', 'g'))) END)::text || ']' AS key
  FROM "FinancialAccount" fa
  CROSS JOIN LATERAL jsonb_array_elements(fa."sourceAliases") a
  WHERE fa."deletedAt" IS NULL
), candidates AS MATERIALIZED (
  SELECT s."scopeKind", s."scopeKey"
  FROM "ScopeState" s
  JOIN "ScopeDep" d USING ("scopeKind", "scopeKey")
  JOIN "SourceOccurrence" o ON o.id = CASE WHEN pg_input_is_valid(s."scopeKey", 'uuid') THEN s."scopeKey"::uuid END
  WHERE s."scopeKind" = 'bankEvent' AND s."mergedIntoKey" IS NULL
    AND s.gaps @> '[{"input":"the financial account","actor":"you"}]'::jsonb
    AND o."acceptedTransactionId" IS NULL AND o."deletedAt" IS NULL
    AND o."supersededByOccurrenceId" IS NULL AND o."withdrawnAt" IS NULL
    AND o."reviewState" = 'ready' AND o.disposition <> 'ignored'
    AND NOT EXISTS (
      SELECT FROM "RecordKey" r
      WHERE (r."scopeKind", r."scopeKey") = (s."scopeKind", s."scopeKey")
        AND r.entity = 'financialTransaction' AND r."mergedAt" IS NULL AND r."rejectedAt" IS NULL
    )
    AND starts_with(d.key, 'index:financialAccount.statementAlias:')
    AND EXISTS (SELECT FROM live_aliases a WHERE a.key = d.key)
)
INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason)
SELECT DISTINCT "scopeKind", "scopeKey", 'money', 'recheck-answered-account-alias'
FROM candidates
ORDER BY "scopeKind", "scopeKey"
ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING;

LOCK TABLE "FinancialAccount", "FinancialTransaction", "RecordKey", "SourceOccurrence" IN SHARE MODE;
--> statement-breakpoint
LOCK TABLE "ScopeDirty", "ScopeState" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
-- Accepted statements use their stored Account. Retire routing dependencies
-- without waking scopes, rewriting their bases or consuming pending work.
DELETE FROM "ScopeDep" dep
WHERE (dep."scopeKind" = 'purchaseEvent'
    AND starts_with(dep.key, 'index:financialAccount.statementAlias:'))
  OR (dep."scopeKind" = 'bankEvent'
    AND (starts_with(dep.key, 'index:financialAccount.statementAlias:')
      OR starts_with(dep.key, 'index:financialAccount.transferName:'))
    AND (EXISTS (SELECT 1 FROM "SourceOccurrence" o
      WHERE o.id = CASE WHEN pg_input_is_valid(dep."scopeKey", 'uuid') THEN dep."scopeKey"::uuid END
        AND o."acceptedTransactionId" IS NOT NULL)
      OR EXISTS (SELECT 1 FROM "RecordKey" r
        WHERE r."scopeKind" = 'bankEvent' AND r."scopeKey" = dep."scopeKey"
          AND r.entity = 'financialTransaction' AND r."mergedAt" IS NULL AND r."rejectedAt" IS NULL)));
--> statement-breakpoint
-- Seed the exact group and offer before the old diagnostic stops reading it.
WITH claimants AS MATERIALIZED (
  SELECT a.id, a.shortcode, alias->>'source' AS source,
    alias->>'externalAccountId' AS value, jsonb_agg(alias ORDER BY alias::text) AS claims
  FROM "FinancialAccount" a
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(a."sourceAliases") = 'array'
    THEN a."sourceAliases" ELSE '[]'::jsonb END) alias
  WHERE a."deletedAt" IS NULL AND alias->>'source' <> '' AND alias->>'externalAccountId' <> ''
  GROUP BY a.id, a.shortcode, alias->>'source', alias->>'externalAccountId'
), duplicate_keys AS (
  SELECT source, value FROM claimants GROUP BY source, value HAVING count(*) > 1
), groups AS (
  SELECT c.source, c.value,
    'work:account-alias:[' || '"external",' || to_json(c.source)::text || ',' ||
      to_json(c.value)::text || ']' AS key,
    jsonb_agg(jsonb_build_object('id', c.id, 'claims', c.claims) ORDER BY c.id) AS claimants,
    jsonb_agg('financialAccount:' || c.id::text ORDER BY c.id) AS subjects
  FROM duplicate_keys k JOIN claimants c USING (source, value)
  GROUP BY c.source, c.value
), offers AS (
  SELECT g.key, g.source, g.subjects, jsonb_agg(jsonb_build_object(
    'channel', 'assignment', 'kind', 'set', 'subject', 'financialAccount:' || c.id::text,
    'field', 'accountAliasKeeper', 'label', 'Keep on ' || c.shortcode || ' (' || accepted.count || ' accepted)',
    'value', jsonb_build_object('source', g.source, 'value', g.value, 'claimants', g.claimants, 'keeperId', c.id)
  ) ORDER BY c.id) AS actions
  FROM groups g JOIN claimants c USING (source, value)
  CROSS JOIN LATERAL (
    SELECT count(*) AS count FROM "FinancialTransaction" ft
    WHERE ft."accountId" = c.id AND ft."deletedAt" IS NULL
      AND (EXISTS (
        SELECT 1 FROM "SourceOccurrence" o
        WHERE o."acceptedTransactionId" = ft.id AND o."deletedAt" IS NULL
      ) OR EXISTS (
        SELECT 1 FROM "RecordKey" r WHERE r.entity = 'financialTransaction'
          AND r."scopeKind" = 'bankEvent' AND r."entityId" = ft.id
          AND r."scopeKey" NOT LIKE 'manual:%' AND r."mergedAt" IS NULL AND r."rejectedAt" IS NULL
      ))
  ) accepted
  GROUP BY g.key, g.source, g.subjects
), gap_rows AS (
  SELECT key, 'Which Account should keep this ' || source || ' alias?' AS input,
    subjects, actions FROM offers
), seeded AS (
  INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
  SELECT 'bankEvent', key, 11, 'work-cutover', 'waiting', 'you', input,
    jsonb_build_array(jsonb_build_object(
      'kind', 'decision', 'actor', 'you', 'input', input, 'cohort', 'accountAliasClaim:' || key,
      'workClass', 'member_hold', 'holdKind', 'identity_ambiguity',
      'relatedSubjects', subjects, 'actions', actions, 'inputHash', NULL, 'until', NULL, 'since', NULL
    )), now()
  FROM gap_rows ORDER BY key
  ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING
  RETURNING "scopeKind", "scopeKey"
)
INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, "availableAt", "admittedAt", "claimToken")
SELECT "scopeKind", "scopeKey", 'money', 'Account alias question handoff',
  now() + interval '15 minutes', now(), 'ffffffff-ffff-4fff-bfff-ffffffffffff'::uuid
FROM seeded ORDER BY "scopeKind", "scopeKey"
ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING;

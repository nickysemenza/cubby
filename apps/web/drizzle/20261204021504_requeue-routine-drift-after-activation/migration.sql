-- Preserve any existing claim or queued follow-up. The ordinary runner owns
-- the accepted-input check and the fenced retirement of a stale proposal.
INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason)
SELECT d."scopeKind", d."scopeKey",
  CASE WHEN d."scopeKind" IN ('bankEvent', 'purchaseEvent', 'transferPair', 'emailState', 'shipment')
    THEN 'money' ELSE 'catalog' END,
  'recheck-routine-drift'
FROM "Drift" d JOIN "ScopeState" s USING ("scopeKind", "scopeKey")
WHERE s."mergedIntoKey" IS NULL
  AND s.gaps @> '[{"input":"approval of the change to accepted records"}]'::jsonb
  AND NOT d.difference @> '{"memberSweep":true}'::jsonb
  AND NOT EXISTS (
    SELECT FROM "EvidenceBinding" b
    WHERE (b."scopeKind", b."scopeKey") = (d."scopeKind", d."scopeKey")
      AND b.basis = 'baseline' AND starts_with(b."eventKey", 'baseline:empty:')
  )
  AND (d.difference ? 'memberSweep' OR NOT EXISTS (
    SELECT FROM "RunStep" step JOIN "Run" r ON r.id = step."runId"
    WHERE r."deletedAt" IS NULL AND r.purpose = 'sweep' AND r.trigger = 'manual'
      AND step.key = 'reconcile_records'
      AND (
        EXISTS (
          SELECT FROM jsonb_array_elements_text(coalesce(step.cursor->'seen', '[]')) seen
          WHERE CASE WHEN pg_input_is_valid(seen, 'jsonb') THEN seen::jsonb END =
            jsonb_build_array(d."scopeKind", d."scopeKey")
        )
        OR EXISTS (
          SELECT FROM jsonb_array_elements(r.input->'families') family
          CROSS JOIN LATERAL jsonb_array_elements(family#>'{scope,scopes}')
            WITH ORDINALITY AS items(item, position)
          WHERE items.position <= CASE WHEN pg_input_is_valid(step.cursor::text, 'integer') THEN step.cursor::text::int END
            AND family->>'family' = 'reconciliation'
            AND item->>'kind' = d."scopeKind" AND item->>'key' = d."scopeKey"
        )
      )
  ))
ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING;

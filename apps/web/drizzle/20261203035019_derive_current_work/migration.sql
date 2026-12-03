LOCK TABLE "Email", "EmailClassificationObservation", "Entity", "Expense", "ImportSourceOrder", "InventoryEntry", "LedgerParty", "RunOperation", "SourceOrderObservation" IN SHARE MODE;
--> statement-breakpoint
LOCK TABLE "Decision", "Run", "ScopeState", "Suggestion" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE "RunFinding" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
-- The judgment, feedback, and replay receipts have Email-domain owners. Keep
-- every legacy projection byte, including any original review attachments.
CREATE TABLE archive."MailSuggestion_preimage" AS SELECT * FROM "Suggestion" WITH NO DATA;
--> statement-breakpoint
WITH moved AS (
  DELETE FROM "Suggestion"
  WHERE family IN ('email_relevance', 'email_link', 'mail_import_outcome')
  RETURNING *
)
INSERT INTO archive."MailSuggestion_preimage" SELECT * FROM moved;
--> statement-breakpoint
DO $verify$
BEGIN
  IF EXISTS (
    SELECT 1 FROM archive."MailSuggestion_preimage" s
    WHERE s.active AND s.status='pending' AND NOT (
      (s.family='email_relevance' AND EXISTS (
        SELECT 1 FROM "EmailClassificationObservation" o WHERE o.id=s.id AND o."emailId"=s."recordId"
      )) OR (s.family='email_link' AND EXISTS (
        SELECT 1 FROM "Decision" d WHERE d.id=s.id AND d.field LIKE 'link:%'
      )) OR (s.family='mail_import_outcome' AND EXISTS (
        SELECT 1 FROM "RunOperation" r WHERE r.kind='target_outcome' AND r.result#>>'{mailOutcome,id}'=s.id::text
      ))
    )
  ) OR EXISTS (
    SELECT 1 FROM archive."MailSuggestion_preimage" s
    CROSS JOIN LATERAL jsonb_array_elements(s.decisions) answer
    WHERE answer->>'authority'='member' AND NOT EXISTS (
      SELECT 1 FROM "Decision" d WHERE d.id=CASE WHEN pg_input_is_valid(answer->>'id','uuid') THEN (answer->>'id')::uuid END
        AND d."actorKind"='member' AND d.field LIKE 'review:%'
    )
  ) THEN RAISE EXCEPTION 'A retired Mail projection still has unmatched live work or a member decision'; END IF;
END $verify$;
--> statement-breakpoint
ALTER TABLE "Suggestion" ADD CONSTRAINT "Suggestion_domain_owned_family_check" CHECK ("family" NOT IN ('email_relevance', 'email_link', 'mail_import_outcome'));
--> statement-breakpoint
-- Re-reporting these exact machine-generated alerts cannot be the sole reason
-- an accepted Email or Purchase is recalculated. Carry a still-current gap
-- directly onto its existing Email scope with the original observation clock.
CREATE TEMP TABLE email_relevance_findings ON COMMIT DROP AS
SELECT f.id, o."emailId", o."createdAt",
  f.active AND f.status = 'pending'
  AND (f."expiresAt" IS NULL OR f."expiresAt" > (transaction_timestamp() AT TIME ZONE 'UTC'))
  AND e."deletedAt" IS NULL
  AND e.checksum = o.checksum
  AND latest.id = o.id AS current
FROM "RunFinding" f
JOIN "EmailClassificationObservation" o ON o."emailId" = f."entityId"
  AND o.conflict->>'kind' = 'accepted_unrelated'
  AND f."evidenceFingerprint" = 'email-classification:' || o.id || ':' || coalesce(o.checksum, 'unknown')
JOIN "Email" e ON e.id = o."emailId"
LEFT JOIN (
  SELECT DISTINCT ON ("emailId", checksum) id, "emailId", checksum
  FROM "EmailClassificationObservation" ORDER BY "emailId", checksum, "createdAt" DESC, id DESC
) latest ON latest."emailId" = o."emailId" AND latest.checksum = o.checksum
WHERE f."entityKind" = 'email' AND f.kind = 'other' AND f."proposedFix" IS NULL;
--> statement-breakpoint
DO $verify$
BEGIN
  IF EXISTS (
    SELECT 1 FROM email_relevance_findings f
    WHERE f.current AND NOT EXISTS (
      SELECT 1 FROM "ScopeState" s WHERE s."scopeKind" = 'emailState'
        AND s."scopeKey" = f."emailId"::text AND s."mergedIntoKey" IS NULL
    )
  ) THEN RAISE EXCEPTION 'A current Email relevance investigation has no Email scope'; END IF;
END $verify$;
--> statement-breakpoint
WITH current_gap AS (
  SELECT DISTINCT ON ("emailId") "emailId", "createdAt",
    'Investigate an unrelated classification on an Email with accepted Purchase evidence' AS input
  FROM email_relevance_findings WHERE current ORDER BY "emailId", "createdAt", id
)
UPDATE "ScopeState" s SET
  gaps = s.gaps || jsonb_build_array(jsonb_build_object(
    'kind', 'decision', 'input', g.input, 'actor', 'agent', 'actions', '[]'::jsonb,
    'since', to_char(g."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'until', NULL, 'inputHash', NULL
  )),
  stage = CASE WHEN s.gaps = '[]'::jsonb THEN 'waiting' ELSE s.stage END,
  "nextActor" = CASE WHEN s.gaps = '[]'::jsonb THEN 'agent' ELSE s."nextActor" END,
  "firstGap" = coalesce(s."firstGap", g.input)
FROM current_gap g
WHERE s."scopeKind" = 'emailState' AND s."scopeKey" = g."emailId"::text
  AND NOT s.gaps @> jsonb_build_array(jsonb_build_object('input', g.input));
--> statement-breakpoint
-- Execution is already recorded by the Run. Keep each original report with
-- every resolution and carry the latest live stop detail onto its Run.
CREATE TEMP TABLE execution_findings ON COMMIT DROP AS
SELECT f.id, f."runId", f."createdAt", f.summary,
  f.active AND f.status = 'pending'
    AND (f."expiresAt" IS NULL OR f."expiresAt" > (transaction_timestamp() AT TIME ZONE 'UTC')) AS current
FROM "RunFinding" f JOIN "Run" r ON r.id = f."runId"
WHERE f."entityKind" = 'run' AND f."entityId" = r.id AND f."proposedFix" IS NULL
  AND (
    (f.kind = 'other' AND r.purpose = 'mail_import'
      AND f."evidenceFingerprint" = encode(sha256(convert_to('coordinator-failure:' || r.id || ':' || r."failureCode", 'UTF8')), 'hex'))
    OR f.kind = 'unclassified_vendor'
    OR (f.kind IN ('auth_required', 'expected_order_not_found', 'unclassified_vendor', 'unresolved_targets', 'other')
      AND f."evidenceFingerprint" = encode(sha256(convert_to(f.kind || ':' || f.summary, 'UTF8')), 'hex'))
  );
--> statement-breakpoint
WITH stops AS (
  SELECT DISTINCT ON ("runId") "runId", summary
  FROM execution_findings WHERE current ORDER BY "runId", "createdAt" DESC, id DESC
)
UPDATE "Run" r SET "dispatchError" = stops.summary FROM stops
WHERE r.id = stops."runId" AND r.status IN ('needs_review', 'failed')
  AND r."dispatchError" IS NULL;
--> statement-breakpoint
-- The preimage keeps every original. Only unresolved obligations enter ScopeState.
-- An exact approval references its existing original instead of copying the extraction.
CREATE TEMP TABLE import_review_transfer ON COMMIT DROP AS
WITH resolved AS (
  SELECT f.id FROM "RunFinding" f
  JOIN "ImportSourceOrder" accepted ON accepted."purchaseId"=f."entityId"
    AND accepted."acceptedObservationId"=CASE WHEN pg_input_is_valid(f."proposedFix"->>'observationId','uuid')
      THEN (f."proposedFix"->>'observationId')::uuid END
  WHERE f."proposedFix"->>'kind'='reconcile_source_order'
  UNION
  SELECT f.id FROM "RunFinding" f
  WHERE f.kind='arrived' AND f."entityKind"='purchase'
    AND EXISTS (
      SELECT 1 FROM "Expense" e WHERE e."purchaseId"=f."entityId" AND e."productId" IS NOT NULL AND e."deletedAt" IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM "Expense" e WHERE e."purchaseId"=f."entityId" AND e."productId" IS NOT NULL AND e."deletedAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "InventoryEntry" i WHERE i."productId"=e."productId" AND i."deletedAt" IS NULL)
    )
), classified AS (
  SELECT f.*, coalesce(target."mergedIntoId", target.id) AS "ownerId",
    f.resolutions @> '[{"authority":"member"}]' AS authored,
    f.active AND f.status = 'pending'
      AND (f."expiresAt" IS NULL OR f."expiresAt" > transaction_timestamp() AT TIME ZONE 'UTC')
      AND (target."deletedAt" IS NULL OR target."mergedIntoId" IS NOT NULL)
      AND x.id IS NULL AND m.id IS NULL AND done.id IS NULL AS "openReview",
    original.id AS "retainedOriginal",
    encode(sha256(convert_to(f."publicationKey", 'UTF8')), 'hex') AS digest
  FROM "RunFinding" f
  LEFT JOIN "Entity" target ON target.id=f."entityId" AND target.kind=f."entityKind"
  LEFT JOIN execution_findings x ON x.id=f.id
  LEFT JOIN email_relevance_findings m ON m.id=f.id
  LEFT JOIN resolved done ON done.id=f.id
  LEFT JOIN "SourceOrderObservation" original
    ON original.id = CASE WHEN pg_input_is_valid(f."proposedFix"->>'observationId', 'uuid')
      THEN (f."proposedFix"->>'observationId')::uuid END
    AND original.checksum = f."proposedFix"#>>'{source,checksum}'
    AND original.extraction = f."proposedFix"->'proposedExtraction'
)
SELECT id, "ownerId", "entityKind", "createdAt", "updatedAt", status, summary, resolutions, authored,
  "openReview" AND NOT authored AS "openReview",
  'work:import-review:' || substr(digest,1,8) || '-' || substr(digest,9,4) || '-8' ||
    substr(digest,14,3) || '-8' || substr(digest,18,3) || '-' || substr(digest,21,12) AS "scopeKey",
  jsonb_build_object('runId', "runId", 'ledgerPartyId', "ledgerPartyId", 'entityKind', "entityKind",
    'entityId', coalesce("ownerId", "entityId"), 'kind', kind, 'evidenceFingerprint', "evidenceFingerprint",
    'proposedFix', CASE WHEN "retainedOriginal" IS NULL THEN "proposedFix" ELSE
      "proposedFix" - 'proposedExtraction' END,
    'probability', probability, 'expiresAt', CASE WHEN "expiresAt" IS NOT NULL
      THEN to_char("expiresAt", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END) AS review,
  CASE WHEN kind = 'arrived' THEN 'evidence' ELSE 'decision' END AS "gapKind"
FROM classified WHERE authored OR "openReview";
--> statement-breakpoint
DO $verify$
BEGIN
  IF EXISTS (
    SELECT 1 FROM import_review_transfer WHERE "ownerId" IS NULL
  ) THEN RAISE EXCEPTION 'An active review or member decision has no owning record'; END IF;
END $verify$;
--> statement-breakpoint
INSERT INTO "ScopeState" ("scopeKind","scopeKey",version,rules,stage,"nextActor","firstGap",gaps,"reconciledAt")
SELECT 'importReview', "scopeKey", 1, 'work-publication', 'waiting', definition.actor, coalesce(definition.prompt, summary),
  jsonb_build_array(jsonb_build_object('kind', "gapKind", 'input', coalesce(definition.prompt, summary), 'actor', definition.actor,
    'workClass', definition.work, 'actions', '[]'::jsonb, 'inputHash', NULL, 'review', review,
    'since', to_char("createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'until', review->'expiresAt')),
  "createdAt"
FROM import_review_transfer
CROSS JOIN (VALUES
  ('arrival', 'source:receiving', 'evidence_wait', 'Wait for receipt of remaining product lines'),
  ('research', 'agent', 'agent_work', NULL)
) definition(route, actor, work, prompt)
WHERE "openReview" AND definition.route = CASE WHEN review->>'kind'='arrived' THEN 'arrival' ELSE 'research' END;
--> statement-breakpoint
-- Only member authority transfers to the owning record's Decision ledger.
-- Each decision preserves the original id, review basis, and its author.
CREATE TEMP TABLE import_review_member_answers ON COMMIT DROP AS
WITH authored AS MATERIALIZED (
  SELECT * FROM import_review_transfer WHERE authored
)
SELECT t.*, answer.value AS answer, answer.ordinal
FROM authored t
CROSS JOIN LATERAL jsonb_array_elements(t.resolutions) WITH ORDINALITY answer(value, ordinal)
WHERE answer.value->>'authority' = 'member';
--> statement-breakpoint
INSERT INTO "Decision" (id,channel,kind,field,slot,subject,"actorKind","actorId",value,at)
SELECT (answer->>'id')::uuid,'assignment','set','importReview',"scopeKey",
  "entityKind"||':'||"ownerId",'member',answer->>'actorUserId',
  jsonb_build_object('review', review, 'summary', summary, 'status', status, 'legacyReportId', id,
    'createdAt', "createdAt", 'answers', jsonb_build_array(answer), 'legacyOrdinal', ordinal),
  (answer->>'createdAt')::timestamptz AT TIME ZONE 'UTC'
FROM import_review_member_answers;
--> statement-breakpoint
DO $verify$
BEGIN
  IF EXISTS (
    SELECT 1 FROM import_review_transfer t WHERE t."openReview" AND NOT EXISTS (
      SELECT 1 FROM "ScopeState" s WHERE s."scopeKind"='importReview' AND s."scopeKey"=t."scopeKey"
        AND s.gaps->0->'review'=t.review
    )
  ) OR EXISTS (
    SELECT 1 FROM import_review_member_answers t
    WHERE NOT EXISTS (
      SELECT 1 FROM "Decision" d WHERE d.id=(t.answer->>'id')::uuid
        AND d.slot=t."scopeKey" AND d.value->'answers'->0=t.answer
    )
  ) THEN RAISE EXCEPTION 'An open review or ordered member decision lost its owning successor'; END IF;
END $verify$;
--> statement-breakpoint
ALTER TABLE "RunFinding" DROP CONSTRAINT "RunFinding_runId_Run_id_fk", DROP CONSTRAINT "RunFinding_ledgerPartyId_LedgerParty_id_fk";
ALTER TABLE "RunFinding" SET SCHEMA archive;

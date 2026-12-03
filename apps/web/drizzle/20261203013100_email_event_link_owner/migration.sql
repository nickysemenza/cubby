LOCK TABLE "Email", "OrderMailEvent", "Purchase", "Entity", "RunOperation" IN SHARE MODE;
--> statement-breakpoint
LOCK TABLE "Decision", "ScopeState", "ScopeDirty", "ScopeDep", "KeyRev", "FactKey",
  "EvidenceBinding", "Pass", "ConnectionCandidateEvidence", "EmailPurchaseDecision", "Suggestion"
  IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TEMP TABLE email_link_live_holds ON COMMIT DROP AS
SELECT DISTINCT ON (state."scopeKey") state."scopeKey" AS connection, evidence."sourceId" AS email_id
FROM "ScopeState" state
LEFT JOIN "ConnectionCandidateEvidence" evidence ON evidence."scopeKey"=state."scopeKey"
  AND evidence."sourceEntity"='email' AND evidence."targetEntity"='purchase'
  AND evidence.candidate->>'relation'='email-purchase'
WHERE state."scopeKind"='connections'
  AND state.gaps @> '[{"holdKind":"identity_ambiguity"}]'
ORDER BY state."scopeKey", evidence."createdAt" DESC, evidence.id DESC;
--> statement-breakpoint
CREATE TEMP TABLE email_link_enrollment ON COMMIT DROP AS
WITH latest_receipt AS MATERIALIZED (
  SELECT DISTINCT ON (operation.result#>>'{target,entityId}')
    operation.result#>>'{target,entityId}' AS email_id,
    operation.result#>>'{mailOutcome,checksum}' AS checksum,
    operation.result#>>'{mailOutcome,judgment,question}' AS question,
    operation."completedAt"
  FROM "RunOperation" operation
  WHERE operation.kind='target_outcome' AND operation.state='completed'
    AND operation.result->'mailOutcome' IS NOT NULL
  ORDER BY operation.result#>>'{target,entityId}', operation."completedAt" DESC, operation.id DESC
)
SELECT email.id AS id FROM email_link_live_holds hold
JOIN "Email" email ON email.id=hold.email_id AND email."deletedAt" IS NULL
UNION
SELECT email.id FROM "Email" email
JOIN "ScopeState" state ON state."scopeKind"='emailState' AND state."scopeKey"=email.id::text
WHERE email."deletedAt" IS NULL AND EXISTS (
  SELECT 1 FROM jsonb_array_elements(state.gaps) gap
  WHERE gap->>'input' IN ('Which Purchase did this order confirm, or is it distinct?',
    'Find the order evidence needed to offer a Purchase-link choice')
)
UNION
SELECT email.id FROM "Email" email
JOIN latest_receipt receipt ON receipt.email_id=email.id::text AND receipt.checksum=email.checksum
  AND receipt.question='purchase_link'
WHERE email."deletedAt" IS NULL AND NOT EXISTS (
  SELECT 1 FROM "Decision" choice WHERE choice.subject='email:'||email.id
    AND choice.channel='assignment' AND choice.field IN ('outcome:'||email.checksum, 'purchaser')
    AND choice.at>receipt."completedAt"
);
--> statement-breakpoint
-- Keep the retained preimage and the original receipt IDs. The formerly
-- effective pair may have had more than one event pointer to the same target.
CREATE TABLE archive."EmailLinkDecision_preimage" AS
SELECT * FROM "Decision"
WHERE (subject LIKE 'email:%' OR subject LIKE 'mailOriginal:%' OR subject LIKE 'emailEvent:%')
  AND channel='assignment' AND (field LIKE 'link:%' OR field='purchaseId');
--> statement-breakpoint
CREATE TEMP TABLE email_link_legacy_effects ON COMMIT DROP AS
WITH latest AS MATERIALIZED (
  SELECT DISTINCT ON (subject,slot) *
  FROM archive."EmailLinkDecision_preimage"
  ORDER BY subject,slot,at DESC,id DESC
), pointers AS MATERIALIZED (
  SELECT ptr.subject, coalesce(target."mergedIntoId",target.id) AS purchase_id, ptr.kind
  FROM latest ptr
  LEFT JOIN "Entity" target ON target.kind='purchase'
    AND (target.id::text=lower(ptr.value#>>'{}') OR target.shortcode=upper(ptr.value#>>'{}'))
  WHERE ptr.field='purchaseId'
)
SELECT DISTINCT link.id, event.id AS event_id
FROM latest link
JOIN "Email" email ON 'email:'||email.id=link.subject AND email."deletedAt" IS NULL
JOIN "Entity" target ON target.id::text=split_part(link.field,':',2)
JOIN "OrderMailEvent" event ON event."orderMailId"=email."orderMailId"
LEFT JOIN pointers specific ON specific.subject='emailEvent:'||event.id
LEFT JOIN pointers root ON root.subject=link.subject
WHERE link.kind='set' AND link.field LIKE 'link:%'
  AND link.value->>'decision'='linked' AND link.value->>'active' IS DISTINCT FROM 'false'
  AND (link."actorKind"='member' OR event."supersededAt" IS NULL)
  AND (
    (specific.kind='set' AND specific.purchase_id=coalesce(target."mergedIntoId",target.id))
    OR (specific.subject IS NULL AND root.kind='set'
      AND root.purchase_id=coalesce(target."mergedIntoId",target.id)
      AND event.id::text=link.value->>'eventId')
  );
--> statement-breakpoint
-- The former index casts the entire suffix. Drop it before rewriting slots.
DROP INDEX "Decision_email_link_purchase_idx";
--> statement-breakpoint
UPDATE "Decision" stored
SET field=stored.field||':'||coalesce(stored.value->>'eventId','retained'),
    slot=stored.slot||':'||coalesce(stored.value->>'eventId','retained'),
    value=CASE WHEN stored.kind='set' THEN stored.value || jsonb_strip_nulls(jsonb_build_object(
      'emailId', CASE WHEN stored.subject LIKE 'email:%' THEN substr(stored.subject,7) END,
      'purchaseId', split_part(stored.field,':',2),
      'originalId', coalesce(stored.value->>'originalId', (
        SELECT event."orderMailId"::text FROM "OrderMailEvent" event
        WHERE event.id::text=stored.value->>'eventId'
      ), (
        SELECT email."orderMailId"::text FROM "Email" email WHERE 'email:'||email.id=stored.subject
      )),
      'active', CASE WHEN stored.value->>'decision'='linked' THEN
        EXISTS (SELECT 1 FROM email_link_legacy_effects live WHERE live.id=stored.id
          AND live.event_id::text=stored.value->>'eventId')
        ELSE stored.value->>'active' IS DISTINCT FROM 'false' AND NOT EXISTS (
          SELECT 1 FROM archive."EmailLinkDecision_preimage" newer
          WHERE newer.subject=stored.subject AND newer.slot=stored.slot
            AND (newer.at,newer.id)>(stored.at,stored.id))
      END)) ELSE stored.value END
WHERE stored.channel='assignment' AND stored.field LIKE 'link:%'
  AND split_part(stored.field, ':', 3)=''
  AND (stored.subject LIKE 'email:%' OR stored.subject LIKE 'mailOriginal:%');
--> statement-breakpoint
INSERT INTO "Decision" (id,channel,subject,slot,field,kind,value,"actorKind","actorId","proposalHash",at)
SELECT md5('email-event-link:'||old.id||':'||live.event_id)::uuid,old.channel,old.subject,
  old.field||':'||live.event_id,old.field||':'||live.event_id,old.kind,
  old.value||jsonb_build_object('emailId',substr(old.subject,7),'purchaseId',split_part(old.field,':',2),
    'originalId',(SELECT event."orderMailId" FROM "OrderMailEvent" event WHERE event.id=live.event_id),
    'eventId',live.event_id,'active',true,'legacyDecisionId',old.id),
  old."actorKind",old."actorId",NULL,old.at
FROM email_link_legacy_effects live
JOIN archive."EmailLinkDecision_preimage" old ON old.id=live.id
WHERE live.event_id::text IS DISTINCT FROM old.value->>'eventId';
--> statement-breakpoint
-- Accepted connections already wrote an Email decision in the same transaction.
-- Carry all member acts, including refusals and releases, with their original
-- timestamps. A positive connection receipt by itself confers no new authority.
WITH connection_intent AS (
  SELECT d.*, coalesce(evidence."sourceId"::text, split_part(d.subject, ':', 2)) AS email_id,
    coalesce(evidence."targetId"::text, split_part(d.subject, ':', 3)) AS purchase_id,
    evidence.basis#>>'{dependencies,eventId}' AS event_id,
    coalesce(evidence.basis#>>'{dependencies,originalId}', subject_email."orderMailId"::text) AS original_id,
    evidence.basis#>>'{dependencies,expectedChecksum}' AS checksum,
    NOT EXISTS (SELECT 1 FROM "Decision" newer WHERE newer.subject=d.subject
      AND newer.channel=d.channel AND newer.slot=d.slot AND (newer.at,newer.id)>(d.at,d.id)) AS effective
  FROM "Decision" d
  LEFT JOIN "Email" subject_email ON subject_email.id::text=split_part(d.subject, ':', 2)
  LEFT JOIN LATERAL (
    SELECT evidence.* FROM "ConnectionCandidateEvidence" evidence
    WHERE evidence."scopeKey"=substr(d.subject,length('connection/')+1)
      AND evidence."sourceEntity"='email' AND evidence."targetEntity"='purchase'
      AND evidence."createdAt"<=d.at
      AND evidence.basis#>>'{dependencies,eventId}' IS NOT NULL
    ORDER BY evidence."createdAt" DESC,evidence.id DESC LIMIT 1
  ) evidence ON true
  WHERE d.subject LIKE 'connection/email-purchase:%' AND d.channel='assignment'
    AND d.field='link' AND d."actorKind"='member'
), retained_intent AS (
  SELECT intent.*, effective AND kind='set' AND value='false'::jsonb
    AND NOT EXISTS (
      SELECT 1 FROM (
        SELECT d.kind,d.value FROM "Decision" d
        WHERE d.subject='email:'||intent.email_id AND d.channel='assignment'
          AND d.slot='link:'||intent.purchase_id||':'||coalesce(intent.event_id,'retained')
        ORDER BY d.at DESC,d.id DESC LIMIT 1
      ) existing WHERE existing.kind='set' AND existing.value->>'active'='true'
    ) AS suppresses
  FROM connection_intent intent
)
INSERT INTO "Decision" (id,channel,subject,slot,field,kind,value,"actorKind","actorId","proposalHash",at)
SELECT md5('email-connection-intent:'||id)::uuid,channel,'email:'||email_id,
  CASE WHEN suppresses THEN 'link:'||purchase_id||':'||coalesce(event_id,'retained')
    ELSE 'link-receipt:'||id END,
  CASE WHEN suppresses THEN 'link:'||purchase_id||':'||coalesce(event_id,'retained')
    ELSE 'link-receipt:'||id END,
  CASE WHEN kind='release' THEN 'none' ELSE 'set' END,
  jsonb_build_object('emailId',email_id,'purchaseId',purchase_id,'eventId',event_id,
     'originalId',original_id,'evidenceChecksum',checksum,'decision','dismissed',
    'active',coalesce(suppresses,false),'legacyDecisionId',id),
  "actorKind","actorId",NULL,at
FROM retained_intent;
--> statement-breakpoint
-- Publish a visible investigation until the Email owner proves the current
-- candidates. The migration never copies candidate options or triggers a link.
INSERT INTO "ScopeState" ("scopeKind","scopeKey",version,rules,stage,"nextActor","firstGap",gaps)
SELECT 'emailState',id::text,6,'','waiting','agent','Check the current Purchase link',
  jsonb_build_array(jsonb_build_object('kind','decision','input','Check the current Purchase link',
    'actor','agent','workClass','agent_work','cohort','email:import-gap','actions','[]'::jsonb,
    'since',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'until',NULL,'inputHash',NULL))
FROM email_link_enrollment
ON CONFLICT ("scopeKind","scopeKey") DO UPDATE
SET gaps="ScopeState".gaps||excluded.gaps,
    stage=CASE WHEN "ScopeState".gaps='[]'::jsonb THEN excluded.stage ELSE "ScopeState".stage END,
    "nextActor"=coalesce("ScopeState"."nextActor",excluded."nextActor"),
    "firstGap"=coalesce("ScopeState"."firstGap",excluded."firstGap")
WHERE "ScopeState"."mergedIntoKey" IS NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM email_link_live_holds hold
    WHERE NOT EXISTS (
      SELECT 1 FROM "ScopeState" state
      WHERE state."scopeKind"='emailState' AND state."scopeKey"=hold.email_id::text
        AND state."mergedIntoKey" IS NULL
        AND state.gaps @> '[{"input":"Check the current Purchase link"}]'
    )
  ) THEN RAISE EXCEPTION 'An Email connection hold has no live Email successor'; END IF;
  IF EXISTS (
    SELECT 1 FROM "Decision" old
    WHERE old.subject LIKE 'connection/email-purchase:%' AND old."actorKind"='member'
      AND old.channel='assignment' AND old.field='link'
      AND NOT EXISTS (SELECT 1 FROM "Decision" moved WHERE moved.id=md5('email-connection-intent:'||old.id)::uuid)
  ) THEN RAISE EXCEPTION 'An Email connection decision has no retained event basis'; END IF;
  IF EXISTS (
    SELECT 1 FROM email_link_legacy_effects effect
    WHERE NOT EXISTS (
      SELECT 1 FROM "Decision" d WHERE (d.id=effect.id OR d.value->>'legacyDecisionId'=effect.id::text)
        AND d.value->>'eventId'=effect.event_id::text AND d.value->>'active'='true'
    )
  ) THEN RAISE EXCEPTION 'An accepted Email link has no event-scoped successor'; END IF;
  RAISE NOTICE 'Email link owner enrolls % distinct Email records', (SELECT count(*) FROM email_link_enrollment);
END $$;
--> statement-breakpoint
-- Force only the enrolled keys past the unchanged-input stamp.
UPDATE "ScopeState" state SET "reconciliationBasis"=jsonb_set(
  state."reconciliationBasis", '{revisions}', coalesce(state."reconciliationBasis"->'revisions','[]'::jsonb)
  || jsonb_build_array(jsonb_build_array('scope-decision:emailState:'||key.id, coalesce(rev.rev,0))))
FROM email_link_enrollment key
LEFT JOIN "KeyRev" rev ON rev.key='scope-decision:emailState:'||key.id
WHERE state."scopeKind"='emailState' AND state."scopeKey"=key.id::text
  AND state."reconciliationBasis" IS NOT NULL;
--> statement-breakpoint
INSERT INTO "KeyRev" (key,rev) SELECT 'scope-decision:emailState:'||id,1 FROM email_link_enrollment
ON CONFLICT (key) DO UPDATE SET rev="KeyRev".rev+1;
--> statement-breakpoint
WITH deploy AS (SELECT clock_timestamp() + interval '10 minutes' AS until)
INSERT INTO "ScopeDirty" ("scopeKind","scopeKey",lane,reason,"availableAt","claimToken","claimDeadline")
SELECT 'emailState',id::text,'money','Email link owner',deploy.until,gen_random_uuid(),deploy.until
FROM email_link_enrollment CROSS JOIN deploy
ON CONFLICT ("scopeKind","scopeKey") DO UPDATE SET
  seq="ScopeDirty".seq+1,reason=excluded.reason,
  "availableAt"=greatest("ScopeDirty"."availableAt",excluded."availableAt"),
  "claimToken"=excluded."claimToken","claimDeadline"=excluded."claimDeadline","claimedSeq"=NULL;
--> statement-breakpoint
DELETE FROM "EvidenceBinding" WHERE "scopeKind"='connections' AND "factKind"='connection-candidate';
DELETE FROM "FactKey" WHERE "factKind"='connection-candidate';
DELETE FROM "ScopeDep" WHERE "scopeKind"='connections';
DELETE FROM "ScopeDirty" WHERE "scopeKind"='connections';
DELETE FROM "ScopeState" WHERE "scopeKind"='connections';
DELETE FROM "Pass" WHERE name='email.purchase-discovery';
--> statement-breakpoint
-- The earlier cutover retained decisions from legacy Suggestions in Decision.
-- Preserve their original review/source payload alongside the link preimage.
CREATE TABLE archive."EmailLinkSuggestion_reviewed" AS
SELECT * FROM "Suggestion" WHERE family='recommendation' AND subject->>'scope'='connection.email-purchase'
  AND (decisions<>'[]'::jsonb OR suppression IS NOT NULL OR "acceptanceReceipt" IS NOT NULL
    OR "confirmedValue" IS NOT NULL);
DELETE FROM "Suggestion" WHERE family='recommendation' AND subject->>'scope'='connection.email-purchase';
--> statement-breakpoint
DROP TRIGGER IF EXISTS "EmailPurchaseDecision_derived_mark" ON "EmailPurchaseDecision";
ALTER TABLE "EmailPurchaseDecision" SET SCHEMA archive;
ALTER TABLE "ConnectionCandidateEvidence" SET SCHEMA archive;
--> statement-breakpoint
CREATE INDEX "Decision_email_link_purchase_idx" ON "Decision" ((CASE WHEN "field" LIKE 'link:%' THEN split_part("field", ':', 2)::uuid END)) WHERE "channel" = 'assignment' AND "subject" LIKE 'email:%' AND "field" LIKE 'link:%';--> statement-breakpoint
ALTER TABLE "Decision" ADD CONSTRAINT "Decision_retired_link_shape_check" CHECK ("subject" NOT LIKE 'connection/%'
        AND NOT ("subject" LIKE 'emailEvent:%' AND "field" = 'purchaseId')
        AND NOT ("subject" LIKE 'email:%' AND "field" = 'purchaseId')
        AND ("field" NOT LIKE 'link:%' OR split_part("field", ':', 3) <> '')) NOT VALID;--> statement-breakpoint
ALTER TABLE "Pass" DROP CONSTRAINT "Pass_retired_name_check", ADD CONSTRAINT "Pass_retired_name_check" CHECK ("name" NOT IN ('version.sweep', 'drift.reclassify', 'purchase.dispatch', 'email.purchase-discovery'));

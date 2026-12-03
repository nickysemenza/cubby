LOCK TABLE "AuditLog", "Drift", "KeyRev", "RecordKey", "ScopeDep", "ScopeState" IN SHARE MODE;
LOCK TABLE "ScopeDirty" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- Revisit proposals triggered only by an unchanged Vendor projection or
-- an unchanged descriptor membership raised by the same alias-only write.
WITH candidates AS MATERIALIZED (
 SELECT s."scopeKind",s."scopeKey",p."proposalHash",p."createdAt" AS proposed_at,s."reconciliationBasis"
 FROM "ScopeState" s JOIN "Drift" p USING ("scopeKind","scopeKey")
 WHERE s."scopeKind"='purchaseEvent' AND s."mergedIntoKey" IS NULL
   AND s.gaps @> '[{"input":"approval of the change to accepted records"}]'
   AND pg_input_is_valid(s."scopeKey",'uuid')
   AND EXISTS (SELECT FROM "RecordKey" k WHERE k."scopeKind"=s."scopeKind" AND k."scopeKey"=s."scopeKey"
     AND k.entity='expense' AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL)
), revisions AS MATERIALIZED (
 SELECT c."scopeKey", k.key,k.xmin::text AS writer,k.rev-(e->>1)::bigint AS advance
 FROM candidates c CROSS JOIN LATERAL jsonb_array_elements(c."reconciliationBasis"->'revisions') e
 JOIN "KeyRev" k ON k.key=e->>0 AND k.rev<>(e->>1)::bigint
), writers AS MATERIALIZED (
 SELECT DISTINCT r.writer,
   CASE WHEN pg_input_is_valid(split_part(r.key,':',3),'uuid')
     THEN split_part(r.key,':',3)::uuid END AS vendor
 FROM revisions r WHERE starts_with(r.key,'index:vendor.identityRow:')
), alias_writes AS MATERIALIZED (
 SELECT w.writer,w.vendor,a."createdAt" AS written_at,a.changes->'aliases' AS delta,
   count(*) OVER (PARTITION BY w.writer,w.vendor) AS writes
 FROM "AuditLog" a JOIN writers w ON a."entityId"=w.vendor AND a.xmin::text=w.writer
 WHERE a."entityKind"='vendor' AND a.action='update'
 AND a.provenance#>>'{scope,kind}'='purchaseEvent'
 AND a.changes ? 'aliases' AND (a.changes - 'aliases')='{}'::jsonb
 AND octet_length(a.changes->>'aliases')=char_length(a.changes->>'aliases')
), memberships AS MATERIALIZED (
 SELECT w.writer, w.vendor, lower(btrim(regexp_replace(alias,'[[:space:]]+',' ','g'))) AS name, side
 FROM alias_writes w CROSS JOIN LATERAL (
  SELECT 'before' AS side, jsonb_array_elements_text(w.delta->'from') AS alias
  UNION ALL SELECT 'after', jsonb_array_elements_text(w.delta->'to')
 ) a
), changed_aliases AS MATERIALIZED (
 SELECT writer,vendor,name FROM memberships
 GROUP BY writer,vendor,name HAVING count(DISTINCT side)=1
), eligible AS MATERIALIZED (
 SELECT DISTINCT c."scopeKind",c."scopeKey",c."proposalHash"
 FROM candidates c
 JOIN revisions r ON r."scopeKey"=c."scopeKey"
 JOIN alias_writes a ON a.writer=r.writer AND r.key='index:vendor.identityRow:'||a.vendor
   AND a.writes=1 AND a.written_at<=c.proposed_at
 WHERE NOT EXISTS (
  SELECT FROM revisions other WHERE other."scopeKey"=c."scopeKey"
  AND (other.advance<>1 OR other.writer<>a.writer OR (
    other.key<>'index:vendor.identityRow:'||a.vendor
    AND NOT starts_with(other.key,'index:vendor.merchant:')
  ))
 )
 AND NOT EXISTS (
  SELECT FROM changed_aliases alias WHERE alias.writer=a.writer AND alias.vendor=a.vendor
  AND (EXISTS (
    SELECT FROM "ScopeDep" d WHERE d."scopeKind"=c."scopeKind" AND d."scopeKey"=c."scopeKey"
      AND d.key='index:vendor.merchant:'||alias.name
  ) OR EXISTS (
    SELECT FROM jsonb_array_elements(c."reconciliationBasis"->'revisions') basis
    WHERE basis->>0='index:vendor.merchant:'||alias.name
  ))
 )
)

, ready AS (SELECT clock_timestamp() + interval '15 minutes' AS at)
INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, "availableAt", "claimToken", "claimDeadline")
SELECT e."scopeKind", e."scopeKey", 'money', 'accepted-history-refresh:'||e."proposalHash", ready.at, gen_random_uuid(), ready.at
FROM eligible e CROSS JOIN ready
ON CONFLICT ("scopeKind", "scopeKey") DO NOTHING;

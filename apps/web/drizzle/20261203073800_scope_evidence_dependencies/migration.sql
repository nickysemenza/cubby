LOCK TABLE "Decision", "Email", "EvidenceBinding", "OrderMail", "OrderMailEvent", "Product",
  "ProductCategory", "Purchase", "RecordKey", "RunOperation", "SpendingCategory", "Task" IN SHARE MODE;
--> statement-breakpoint
LOCK TABLE "ScopeDep" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- Retain dependency memberships without publishing revisions or scheduling work.
-- These parent columns are the reference-valued bases of precedence questions.
DO $backfill$
DECLARE entry record;
BEGIN
  FOR entry IN
    SELECT * FROM (VALUES
      ('Product', 'product', 'categoryId', 'brandId'),
      ('Product', 'product', 'ingredientId', 'brandId'),
      ('Product', 'product', 'ingredientId', 'categoryId'),
      ('Product', 'product', 'growsPlantId', 'brandId'),
      ('Product', 'product', 'growsPlantId', 'categoryId'),
      ('Task', 'task', 'trade', 'projectId'),
      ('ProductCategory', 'productCategory', 'emoji', 'parentId'),
      ('ProductCategory', 'productCategory', 'feature', 'parentId'),
      ('SpendingCategory', 'spendingCategory', 'emoji', 'parentId'),
      ('SpendingCategory', 'spendingCategory', 'itemizationExpectation', 'parentId'),
      ('SpendingCategory', 'spendingCategory', 'productExpectation', 'parentId')
    ) AS fields(table_name, entity, field, parent)
  LOOP
    EXECUTE format(
      'INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
       SELECT d."scopeKind", d."scopeKey", %L || to_json(r.%I::text)::text || '']''
       FROM "ScopeDep" d
       JOIN %I r ON r.id = CASE WHEN pg_input_is_valid(split_part(d."scopeKey", '':'', 2), ''uuid'')
         THEN split_part(d."scopeKey", '':'', 2)::uuid END
       WHERE d."scopeKind" = ''fields'' AND d.key = %L AND r.%I IS NOT NULL
       ON CONFLICT DO NOTHING',
      'index:decision.fieldAssignment:[' || to_json(entry.entity)::text || ','
        || to_json(entry.field)::text || ',' || to_json(entry.parent)::text || ',',
      entry.parent, entry.table_name, 'index:decision.fieldAssignment:' || entry.entity || '.' || entry.field, entry.parent
    );
  END LOOP;
END
$backfill$;
--> statement-breakpoint
-- Include candidates hidden by current ownership, so a change in account
-- ownership can make the candidate eligible again.
WITH originals AS MATERIALIZED (
  SELECT e.id, e."receivedAt", original.id AS "originalId", original."vendorId"
  FROM "Email" e
  JOIN "OrderMail" original ON original.id = e."orderMailId"
    AND original."ledgerPartyId" = e."ledgerPartyId"
  JOIN "ScopeDep" d ON d."scopeKind" = 'emailState' AND d."scopeKey" = e.id::text
    AND d.key = 'column:VendorAccount:ledgerPartyId'
  WHERE e."deletedAt" IS NULL
), candidates AS (
  SELECT original.id, candidate."vendorAccountId"
  FROM originals original
  JOIN "OrderMailEvent" event ON event."orderMailId" = original."originalId"
    AND event."supersededAt" IS NULL
  JOIN LATERAL (
    SELECT p."vendorAccountId" FROM "Purchase" p
    WHERE p."orderId" = event."orderId" AND btrim(event."orderId") <> ''
      AND (original."vendorId" IS NULL OR p."vendorId" = original."vendorId")
      AND p."deletedAt" IS NULL
    UNION ALL
    SELECT p."vendorAccountId" FROM "Purchase" p
    WHERE p."vendorId" = original."vendorId"
      AND (event."orderId" IS NULL OR p."orderId" IS NULL)
      AND abs(event.amount - p."statedTotalMinor"::numeric / 100) < 0.01
      AND p.date BETWEEN ((original."receivedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Los_Angeles')::date - 45
        AND ((original."receivedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Los_Angeles')::date + 45
      AND p."deletedAt" IS NULL
  ) candidate ON candidate."vendorAccountId" IS NOT NULL
)
INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
SELECT DISTINCT 'emailState', id::text, 'row:VendorAccount:' || "vendorAccountId"
FROM candidates
ON CONFLICT DO NOTHING;
--> statement-breakpoint
WITH choices AS MATERIALIZED (
  SELECT d.subject, d.field, d.value FROM "Decision" d
  WHERE d.channel = 'assignment' AND (starts_with(d.subject, 'email:') OR starts_with(d.subject, 'emailEvent:'))
), references_by_email AS (
  SELECT e.id, c.field, c.value FROM choices c
  JOIN "Email" e ON c.subject = 'email:' || e.id
  UNION
  SELECT e.id, c.field, c.value FROM choices c
  JOIN "OrderMailEvent" event ON c.subject = 'emailEvent:' || event.id
  JOIN "Email" e ON e."orderMailId" = event."orderMailId"
  UNION
  SELECT e.id, c.field, c.value FROM choices c
  JOIN "Email" e ON e."orderMailId" = CASE WHEN pg_input_is_valid(c.value->>'originalId', 'uuid')
    THEN (c.value->>'originalId')::uuid END
), tokens AS (
  SELECT decision.id, reference.token
  FROM references_by_email decision
  CROSS JOIN LATERAL (VALUES
    (CASE WHEN jsonb_typeof(decision.value) = 'string' THEN decision.value #>> '{}' END),
    (decision.value->>'purchaseId'),
    (CASE WHEN starts_with(decision.field, 'link:') THEN split_part(decision.field, ':', 2) END)) reference(token)
  WHERE (reference.token ~ '^PUR-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4,5}$'
    OR reference.token ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') AND EXISTS (
    SELECT FROM "ScopeDep" d WHERE d."scopeKind" = 'emailState' AND d."scopeKey" = decision.id::text
      AND d.key = 'column:Entity:kind'
  )
)
INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
SELECT DISTINCT 'emailState', id::text,
  CASE WHEN token ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN 'row:Entity:' ELSE 'index:entity.shortcode:' END || token
FROM tokens
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
SELECT DISTINCT 'emailState', d."scopeKey", 'index:vendorAccount.standingPurchaser:'
  || (op.result #>> '{mailOutcome,purchaserGroup,partyId}') || ':' || (op.result #>> '{mailOutcome,purchaserGroup,vendorId}')
FROM "ScopeDep" d
JOIN "RunOperation" op ON (op.result #>> '{target,entityId}') = d."scopeKey"
WHERE d."scopeKind" = 'emailState' AND d.key = 'column:VendorAccount:standingMailPurchaser'
  AND (op.result #>> '{mailOutcome,purchaserGroup,partyId}') IS NOT NULL
  AND (op.result #>> '{mailOutcome,purchaserGroup,vendorId}') IS NOT NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
SELECT DISTINCT read."scopeKind", read."scopeKey", 'row:SourceOrderObservation:' || binding."factId"
FROM "ScopeDep" old
JOIN "ScopeDep" read USING ("scopeKind", "scopeKey")
JOIN "RecordKey" owner ON owner.entity = 'purchase' AND owner."scopeKind" = 'purchaseEvent'
  AND owner."entityId" = CASE WHEN pg_input_is_valid(split_part(read.key, ':', 3), 'uuid')
    THEN split_part(read.key, ':', 3)::uuid END
JOIN "EvidenceBinding" binding ON binding."factKind" = 'orderObservation'
  AND (binding."eventKey" = owner."scopeKey" OR (binding."scopeKind", binding."scopeKey") = (owner."scopeKind", owner."scopeKey"))
WHERE old."scopeKind" = 'purchaseEvent' AND old.key = 'column:SourceOrderObservation:extraction'
  AND read.key LIKE 'record:purchase:%'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
SELECT "scopeKind", "scopeKey", 'index:ledgerParty.purchaserMembers:member'
FROM "ScopeDep" WHERE "scopeKind" = 'purchaseEvent' AND key = 'column:LedgerParty:kind'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Store the possible registrable suffixes of a retained notice's sender host.
-- Vendor changes only publish the sender address and real registrable domain.
WITH senders AS (
  SELECT d."scopeKind", d."scopeKey", lower(trim(coalesce(substring(e.sender FROM '<([^>]+)>'), e.sender))) AS address
  FROM "ScopeDep" d
  JOIN "Email" e ON e.id::text = split_part(d."scopeKey", ':', 3)
  WHERE d."scopeKind" = 'bankEvent' AND d.key = 'column:Vendor:website'
    AND d."scopeKey" LIKE 'work:payment-notice:%' AND e.sender LIKE '%@%'
), domains AS (
  SELECT *, string_to_array(regexp_replace(address, '^.*@', ''), '.') AS labels FROM senders
)
INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
SELECT domains."scopeKind", domains."scopeKey", 'index:vendor.purchaserSender:' || value.key
FROM domains CROSS JOIN LATERAL (
  SELECT address AS key
  UNION ALL
  SELECT array_to_string(labels[i:], '.') FROM generate_series(1, cardinality(labels) - 1) AS i
) value
ON CONFLICT DO NOTHING;
--> statement-breakpoint
DELETE FROM "ScopeDep"
WHERE ("scopeKind" = 'fields' AND starts_with(key, 'index:decision.fieldAssignment:') AND key NOT LIKE 'index:decision.fieldAssignment:[%')
   OR ("scopeKind" = 'emailState' AND key ~ '^column:(VendorAccount|Entity):')
   OR ("scopeKind" = 'purchaseEvent' AND key ~ '^column:(SourceOrderObservation|LedgerParty):')
   OR ("scopeKind" = 'bankEvent' AND key ~ '^column:Vendor:(website|orderEmailSenders|orderEmailSenderPolicies|deletedAt)$');

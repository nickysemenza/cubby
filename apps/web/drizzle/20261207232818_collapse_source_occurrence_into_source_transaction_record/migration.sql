ALTER TABLE "SourceTransactionRecord" ADD COLUMN "eventId" uuid;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "identityKind" text;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "identityScope" text;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "providerIdentity" text;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "physicalImportId" uuid;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "physicalPosition" integer;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "currentObservationId" uuid;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "accountId" uuid;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "disposition" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "dispositionReason" text;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "dispositionNote" text;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "supersededByEventId" uuid;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "replacementObservationId" uuid;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "withdrawnAt" timestamp;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "withdrawalImportId" uuid;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "lastObservedAt" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "acceptedTransactionId" uuid;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "reviewState" text DEFAULT 'ready' NOT NULL;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "identityProof" jsonb;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "updatedAt" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD COLUMN "retiredAt" timestamp;--> statement-breakpoint
ALTER TABLE "FinancialEvidenceAlias" ADD COLUMN "eventId" uuid;--> statement-breakpoint
CREATE TEMP TABLE "_occ_anchor_map" (
  "occurrenceId" uuid PRIMARY KEY,
  "anchorId" uuid NOT NULL,
  "anchorShortcode" text NOT NULL
) ON COMMIT DROP;--> statement-breakpoint
INSERT INTO "_occ_anchor_map" ("occurrenceId", "anchorId", "anchorShortcode")
SELECT o.id, anchor.id, anchor.shortcode
FROM "SourceOccurrence" o
JOIN LATERAL (
  SELECT r.id, r.shortcode
  FROM "SourceTransactionRecord" r
  WHERE r."occurrenceId" = o.id
  ORDER BY
    (r.id = o."currentObservationId") DESC,
    (r."deletedAt" IS NOT NULL) ASC,
    r."createdAt" ASC,
    r.id ASC
  LIMIT 1
) anchor ON true;--> statement-breakpoint
UPDATE "SourceTransactionRecord" r
SET "eventId" = m."anchorId"
FROM "_occ_anchor_map" m
WHERE r."occurrenceId" = m."occurrenceId";--> statement-breakpoint
UPDATE "SourceTransactionRecord" r
SET
  "eventId" = m."anchorId",
  "identityKind" = o."identityKind",
  "identityScope" = o."identityScope",
  "providerIdentity" = o."providerIdentity",
  "physicalImportId" = o."physicalImportId",
  "physicalPosition" = o."physicalPosition",
  "currentObservationId" = o."currentObservationId",
  "accountId" = o."accountId",
  "disposition" = o."disposition",
  "dispositionReason" = o."dispositionReason",
  "dispositionNote" = o."dispositionNote",
  "supersededByEventId" = sup."anchorId",
  "replacementObservationId" = CASE WHEN sup."anchorId" IS NOT NULL THEN o."replacementObservationId" ELSE NULL END,
  "withdrawnAt" = o."withdrawnAt",
  "withdrawalImportId" = o."withdrawalImportId",
  "lastObservedAt" = o."lastObservedAt",
  "acceptedTransactionId" = o."acceptedTransactionId",
  "reviewState" = o."reviewState",
  "version" = o."version",
  "identityProof" = o."identityProof",
  "updatedAt" = o."updatedAt",
  "retiredAt" = o."deletedAt"
FROM "_occ_anchor_map" m
JOIN "SourceOccurrence" o ON o.id = m."occurrenceId"
LEFT JOIN "_occ_anchor_map" sup ON sup."occurrenceId" = o."supersededByOccurrenceId"
WHERE r.id = m."anchorId";--> statement-breakpoint
UPDATE "SourceTransactionRecord" r
SET
  "identityKind" = o."identityKind",
  "identityScope" = o."identityScope",
  "providerIdentity" = o."providerIdentity",
  "physicalImportId" = o."physicalImportId",
  "physicalPosition" = o."physicalPosition",
  "supersededByEventId" = sup."anchorId",
  "identityProof" = o."identityProof",
  "retiredAt" = o."deletedAt",
  "version" = o."version",
  "updatedAt" = o."updatedAt"
FROM "SourceOccurrence" o
JOIN "_occ_anchor_map" sup ON sup."occurrenceId" = o."supersededByOccurrenceId"
WHERE NOT EXISTS (SELECT 1 FROM "_occ_anchor_map" m WHERE m."occurrenceId" = o.id)
  AND o."deletedAt" IS NOT NULL
  AND o."physicalImportId" IS NOT NULL
  AND o."physicalPosition" IS NOT NULL
  AND r."batchId" = o."physicalImportId"
  AND r."rowPosition" = o."physicalPosition"
  AND r.id <> r."eventId"
  AND r."retiredAt" IS NULL;--> statement-breakpoint
UPDATE "SourceTransactionRecord"
SET
  "eventId" = id,
  "identityKind" = 'legacy',
  "identityScope" = 'legacy:' || source
WHERE "eventId" IS NULL;--> statement-breakpoint
UPDATE "FinancialEvidenceAlias" a
SET "eventId" = m."anchorId"
FROM "_occ_anchor_map" m
WHERE a."occurrenceId" = m."occurrenceId";--> statement-breakpoint
UPDATE "Decision" d
SET subject = 'bank:' || m."anchorId"::text
FROM "_occ_anchor_map" m
WHERE d.subject = 'bank:' || m."occurrenceId"::text;--> statement-breakpoint
UPDATE "Decision" d
SET subject = 'sourceTransactionRecord:' || m."anchorId"::text
FROM "_occ_anchor_map" m
WHERE d.subject = 'sourceOccurrence:' || m."occurrenceId"::text;--> statement-breakpoint
UPDATE "Decision" d
SET other = 'bank:' || m."anchorId"::text
FROM "_occ_anchor_map" m
WHERE d.other = 'bank:' || m."occurrenceId"::text;--> statement-breakpoint
UPDATE "Decision" d
SET other = 'sourceTransactionRecord:' || m."anchorId"::text
FROM "_occ_anchor_map" m
WHERE d.other = 'sourceOccurrence:' || m."occurrenceId"::text;--> statement-breakpoint
UPDATE "RecordKey" rk
SET "scopeKey" = m."anchorId"::text
FROM "_occ_anchor_map" m
WHERE rk."scopeKind" = 'bankEvent' AND rk."scopeKey" = m."occurrenceId"::text;--> statement-breakpoint
UPDATE "EvidenceBinding" eb
SET
  "scopeKey" = m."anchorId"::text,
  "eventKey" = CASE
    WHEN eb."eventKey" = 'baseline:empty:bankEvent:' || m."occurrenceId"::text
      THEN 'baseline:empty:bankEvent:' || m."anchorId"::text
    ELSE eb."eventKey"
  END
FROM "_occ_anchor_map" m
WHERE eb."scopeKind" = 'bankEvent' AND eb."scopeKey" = m."occurrenceId"::text;--> statement-breakpoint
UPDATE "EvidenceBinding" eb
SET "factKind" = 'sourceEvent', "factId" = m."anchorId"::text
FROM "_occ_anchor_map" m
WHERE eb."scopeKind" = 'bankEvent'
  AND eb."factKind" = 'sourceOccurrence'
  AND eb."factId" = m."occurrenceId"::text;--> statement-breakpoint
UPDATE "EvidenceBinding" eb
SET "factKind" = 'statementObservation', "factId" = m."anchorId"::text
FROM "_occ_anchor_map" m
WHERE eb."factKind" = 'sourceOccurrence'
  AND eb."factId" = m."occurrenceId"::text
  AND NOT EXISTS (
    SELECT 1 FROM "EvidenceBinding" dup
    WHERE dup."factKind" = 'statementObservation'
      AND dup."factId" = m."anchorId"::text
      AND dup.basis = eb.basis
  );--> statement-breakpoint
DELETE FROM "EvidenceBinding" WHERE "factKind" = 'sourceOccurrence';--> statement-breakpoint
UPDATE "ScopeState" s
SET "scopeKey" = m."anchorId"::text
FROM "_occ_anchor_map" m
WHERE s."scopeKind" = 'bankEvent' AND s."scopeKey" = m."occurrenceId"::text;--> statement-breakpoint
UPDATE "ScopeDirty" s
SET "scopeKey" = m."anchorId"::text
FROM "_occ_anchor_map" m
WHERE s."scopeKind" = 'bankEvent' AND s."scopeKey" = m."occurrenceId"::text;--> statement-breakpoint
UPDATE "AskScope" s
SET "scopeKey" = m."anchorId"::text
FROM "_occ_anchor_map" m
WHERE s."scopeKind" = 'bankEvent' AND s."scopeKey" = m."occurrenceId"::text;--> statement-breakpoint
UPDATE "Drift" s
SET "scopeKey" = m."anchorId"::text
FROM "_occ_anchor_map" m
WHERE s."scopeKind" = 'bankEvent' AND s."scopeKey" = m."occurrenceId"::text;--> statement-breakpoint
UPDATE "WorkItem" w
SET
  "scopeKey" = m."anchorId"::text,
  entity = CASE WHEN w.entity = 'sourceOccurrence' THEN 'sourceTransactionRecord' ELSE w.entity END,
  "entityId" = CASE WHEN w.entity = 'sourceOccurrence' THEN m."anchorId" ELSE w."entityId" END,
  shortcode = CASE WHEN w.entity = 'sourceOccurrence' THEN m."anchorShortcode" ELSE w.shortcode END
FROM "_occ_anchor_map" m
WHERE w."scopeKind" = 'bankEvent' AND w."scopeKey" = m."occurrenceId"::text;--> statement-breakpoint
DELETE FROM "WorkItem" WHERE entity = 'sourceOccurrence';--> statement-breakpoint
UPDATE "Answer" a
SET "recordKey" = 'sourceTransactionRecord:' || m."anchorId"::text
FROM "_occ_anchor_map" m
WHERE a."recordKey" = 'sourceOccurrence:' || m."occurrenceId"::text;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ALTER COLUMN "eventId" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" DROP CONSTRAINT "SourceTransactionRecord_occurrenceId_SourceOccurrence_id_fk";--> statement-breakpoint
ALTER TABLE "FinancialEvidenceAlias" DROP CONSTRAINT "FinancialEvidenceAlias_occurrenceId_SourceOccurrence_id_fk";--> statement-breakpoint
CREATE TEMP TABLE "_occ_event_map" (
  "occurrenceId" uuid PRIMARY KEY,
  "anchorId" uuid NOT NULL
) ON COMMIT DROP;--> statement-breakpoint
INSERT INTO "_occ_event_map" ("occurrenceId", "anchorId")
WITH RECURSIVE chain ("occurrenceId", "stepId", depth) AS (
  SELECT o.id, o.id, 0 FROM "SourceOccurrence" o
  UNION ALL
  SELECT c."occurrenceId", o."supersededByOccurrenceId", c.depth + 1
  FROM chain c
  JOIN "SourceOccurrence" o ON o.id = c."stepId"
  WHERE o."supersededByOccurrenceId" IS NOT NULL AND c.depth < 20
)
SELECT DISTINCT ON (c."occurrenceId") c."occurrenceId", m."anchorId"
FROM chain c
JOIN "_occ_anchor_map" m ON m."occurrenceId" = c."stepId"
ORDER BY c."occurrenceId", c.depth;--> statement-breakpoint
UPDATE "AuditLog" a
SET "entityKind" = 'sourceTransactionRecord', "entityId" = m."anchorId"
FROM "_occ_event_map" m
WHERE a."entityKind" = 'sourceOccurrence'
  AND a."entityId" = m."occurrenceId";--> statement-breakpoint
DELETE FROM "AuditLog" WHERE "entityKind" = 'sourceOccurrence';--> statement-breakpoint
UPDATE "AiUsage" u
SET "entityKind" = 'sourceTransactionRecord', "entityId" = m."anchorId"
FROM "_occ_event_map" m
WHERE u."entityKind" = 'sourceOccurrence'
  AND u."entityId" = m."occurrenceId";--> statement-breakpoint
DELETE FROM "SearchDocument" WHERE "entityKind" = 'sourceOccurrence';--> statement-breakpoint
DELETE FROM "DataException" WHERE "entityKind" = 'sourceOccurrence';--> statement-breakpoint
CREATE INDEX "EntityLink_from_fk_idx" ON "EntityLink" ("fromEntityId","fromKind");--> statement-breakpoint
CREATE INDEX "EntityLink_to_fk_idx" ON "EntityLink" ("toEntityId","toKind");--> statement-breakpoint
CREATE INDEX "ImageEvidence_entity_fk_idx" ON "ImageEvidence" ("entityId","entityKind");--> statement-breakpoint
CREATE INDEX "SearchDocument_entity_fk_idx" ON "SearchDocument" ("entityId","entityKind");--> statement-breakpoint
DROP TABLE "SourceOccurrence";--> statement-breakpoint
DELETE FROM "Entity" WHERE kind = 'sourceOccurrence';--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" DROP CONSTRAINT "SourceTransactionRecord_id_occurrence_key";--> statement-breakpoint
DROP INDEX "SourceTransactionRecord_occurrence_facts_idx";--> statement-breakpoint
DROP INDEX "FinancialEvidenceAlias_occurrence_idx";--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" DROP COLUMN "occurrenceId";--> statement-breakpoint
ALTER TABLE "FinancialEvidenceAlias" DROP COLUMN "occurrenceId";--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_id_event_key" UNIQUE("id","eventId");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_event_facts_idx" ON "SourceTransactionRecord" ("eventId","factFingerprint");--> statement-breakpoint
CREATE UNIQUE INDEX "SourceTransactionRecord_provider_key" ON "SourceTransactionRecord" ("source","identityScope","providerIdentity") WHERE "identityKind" = 'provider';--> statement-breakpoint
CREATE UNIQUE INDEX "SourceTransactionRecord_position_key" ON "SourceTransactionRecord" ("physicalImportId","physicalPosition") WHERE "identityKind" = 'positioned';--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_account_review_idx" ON "SourceTransactionRecord" ("accountId","reviewState","lastObservedAt") WHERE "id" = "eventId";--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_source_review_idx" ON "SourceTransactionRecord" ("source","reviewState") WHERE "id" = "eventId";--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_acceptedTransactionId_idx" ON "SourceTransactionRecord" ("acceptedTransactionId") WHERE "acceptedTransactionId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_physicalImportId_idx" ON "SourceTransactionRecord" ("physicalImportId");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_currentObservationId_idx" ON "SourceTransactionRecord" ("currentObservationId");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_accountId_idx" ON "SourceTransactionRecord" ("accountId");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_supersededByEventId_idx" ON "SourceTransactionRecord" ("supersededByEventId");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_replacementObservationId_idx" ON "SourceTransactionRecord" ("replacementObservationId");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_withdrawalImportId_idx" ON "SourceTransactionRecord" ("withdrawalImportId");--> statement-breakpoint
CREATE INDEX "FinancialEvidenceAlias_event_idx" ON "FinancialEvidenceAlias" ("eventId");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_eventId_SourceTransactionRecord_id_fk" FOREIGN KEY ("eventId") REFERENCES "SourceTransactionRecord"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_physicalImportId_TransactionImport_id_f" FOREIGN KEY ("physicalImportId") REFERENCES "TransactionImport"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_currentObservationId_SourceTransactionR" FOREIGN KEY ("currentObservationId") REFERENCES "SourceTransactionRecord"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_accountId_FinancialAccount_id_fk" FOREIGN KEY ("accountId") REFERENCES "FinancialAccount"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_supersededByEventId_SourceTransactionRe" FOREIGN KEY ("supersededByEventId") REFERENCES "SourceTransactionRecord"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_replacementObservationId_SourceTransact" FOREIGN KEY ("replacementObservationId") REFERENCES "SourceTransactionRecord"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_withdrawalImportId_TransactionImport_id" FOREIGN KEY ("withdrawalImportId") REFERENCES "TransactionImport"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_acceptedTransactionId_FinancialTransact" FOREIGN KEY ("acceptedTransactionId") REFERENCES "FinancialTransaction"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_head_membership_fk" FOREIGN KEY ("currentObservationId","id") REFERENCES "SourceTransactionRecord"("id","eventId");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_replacement_membership_fk" FOREIGN KEY ("replacementObservationId","supersededByEventId") REFERENCES "SourceTransactionRecord"("id","eventId");--> statement-breakpoint
ALTER TABLE "FinancialEvidenceAlias" ADD CONSTRAINT "FinancialEvidenceAlias_eventId_SourceTransactionRecord_id_fk" FOREIGN KEY ("eventId") REFERENCES "SourceTransactionRecord"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_identityKind_check" CHECK ("identityKind" IS NULL OR "identityKind" IN ('legacy', 'provider', 'positioned', 'reviewed'));--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_reviewState_check" CHECK ("reviewState" IN ('ready', 'identity_conflict', 'judgment_conflict', 'ownership_conflict', 'revision_order_unknown', 'reappeared'));--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_disposition_check" CHECK ("disposition" IN ('open', 'ignored'));--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_dispositionReason_check" CHECK ("dispositionReason" IS NULL OR "dispositionReason" IN ('not_modeled', 'not_a_purchase', 'duplicate_of_other_source', 'pre_cubby', 'other'));--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_identity_check" CHECK ((("id" = "eventId" OR "retiredAt" IS NOT NULL) AND "identityScope" IS NOT NULL AND (("identityKind" = 'provider' AND "providerIdentity" IS NOT NULL AND "physicalImportId" IS NULL AND "physicalPosition" IS NULL) OR ("identityKind" = 'positioned' AND "providerIdentity" IS NULL AND "physicalImportId" IS NOT NULL AND "physicalPosition" > 0) OR ("identityKind" IN ('reviewed', 'legacy') AND "providerIdentity" IS NULL AND "physicalImportId" IS NULL AND "physicalPosition" IS NULL))) OR ("id" <> "eventId" AND "retiredAt" IS NULL AND "identityKind" IS NULL AND "identityScope" IS NULL AND "providerIdentity" IS NULL AND "physicalImportId" IS NULL AND "physicalPosition" IS NULL AND "currentObservationId" IS NULL AND "accountId" IS NULL AND "acceptedTransactionId" IS NULL AND "supersededByEventId" IS NULL AND "replacementObservationId" IS NULL AND "withdrawnAt" IS NULL AND "withdrawalImportId" IS NULL));--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_version_check" CHECK ("version" > 0);--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_supersession_check" CHECK ("supersededByEventId" IS NULL OR "supersededByEventId" <> "id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_disposition_state_check" CHECK (("disposition" = 'open' AND "dispositionReason" IS NULL AND "dispositionNote" IS NULL) OR ("disposition" = 'ignored' AND "dispositionReason" IS NOT NULL AND "dispositionNote" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "Entity" DROP CONSTRAINT "Entity_kind_check", ADD CONSTRAINT "Entity_kind_check" CHECK ("kind" IN ('product', 'recipe', 'ingredient', 'cookbook', 'location', 'inventory', 'meal', 'ledgerParty', 'ledgerTransfer', 'project', 'task', 'vendor', 'purchase', 'financialAccount', 'financialTransaction', 'expense', 'image', 'planting', 'gardenEntry', 'vendorAccount', 'productCategory', 'run', 'device', 'deviceInstall', 'plant', 'spendingCategory', 'email', 'imageJob', 'sourceTransactionRecord', 'transactionImport', 'shipment', 'shopOrder'));--> statement-breakpoint
ALTER TABLE "Entity" DROP CONSTRAINT "Entity_shortcode_prefix_check", ADD CONSTRAINT "Entity_shortcode_prefix_check" CHECK ("shortcode" IS NULL OR CASE "kind" WHEN 'product' THEN "shortcode" LIKE 'PRD-%' WHEN 'recipe' THEN "shortcode" LIKE 'RCP-%' WHEN 'ingredient' THEN "shortcode" LIKE 'ING-%' WHEN 'cookbook' THEN "shortcode" LIKE 'CKB-%' WHEN 'location' THEN "shortcode" LIKE 'LOC-%' WHEN 'inventory' THEN "shortcode" LIKE 'INV-%' WHEN 'meal' THEN "shortcode" LIKE 'MEL-%' WHEN 'ledgerParty' THEN "shortcode" LIKE 'LPY-%' WHEN 'ledgerTransfer' THEN "shortcode" LIKE 'LTR-%' WHEN 'project' THEN "shortcode" LIKE 'PRJ-%' WHEN 'task' THEN "shortcode" LIKE 'TSK-%' WHEN 'vendor' THEN "shortcode" LIKE 'VEN-%' WHEN 'purchase' THEN "shortcode" LIKE 'PUR-%' WHEN 'financialAccount' THEN "shortcode" LIKE 'FAC-%' WHEN 'financialTransaction' THEN "shortcode" LIKE 'FTX-%' WHEN 'expense' THEN "shortcode" LIKE 'EXP-%' WHEN 'image' THEN "shortcode" LIKE 'IMG-%' WHEN 'planting' THEN "shortcode" LIKE 'PLT-%' WHEN 'gardenEntry' THEN "shortcode" LIKE 'GDE-%' WHEN 'vendorAccount' THEN "shortcode" LIKE 'VACCT-%' WHEN 'productCategory' THEN "shortcode" LIKE 'CAT-%' WHEN 'run' THEN "shortcode" LIKE 'RUN-%' WHEN 'device' THEN "shortcode" LIKE 'DEV-%' WHEN 'deviceInstall' THEN "shortcode" LIKE 'DVI-%' WHEN 'plant' THEN "shortcode" LIKE 'PLANT-%' WHEN 'spendingCategory' THEN "shortcode" LIKE 'SPC-%' WHEN 'email' THEN "shortcode" LIKE 'EML-%' WHEN 'imageJob' THEN "shortcode" LIKE 'IPR-%' WHEN 'sourceTransactionRecord' THEN "shortcode" LIKE 'STR-%' WHEN 'transactionImport' THEN "shortcode" LIKE 'TIM-%' WHEN 'shipment' THEN "shortcode" LIKE 'SHIP-%' WHEN 'shopOrder' THEN "shortcode" LIKE 'SHO-%' ELSE false END);

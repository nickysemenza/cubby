LOCK TABLE "OrderMail" IN SHARE MODE;--> statement-breakpoint
LOCK TABLE "EmailCandidateObservation" IN SHARE MODE;--> statement-breakpoint
LOCK TABLE "Purchase" IN SHARE MODE;--> statement-breakpoint
LOCK TABLE "VendorAccount" IN SHARE MODE;--> statement-breakpoint
SELECT set_config('cubby.derived_capture', 'off', true);--> statement-breakpoint
CREATE TABLE "DecisionCurrentState" (
	"subject" text,
	"channel" text,
	"slot" text,
	"subjectType" text NOT NULL,
	"subjectKey" text NOT NULL,
	"decisionId" uuid NOT NULL,
	"field" text,
	"kind" text NOT NULL,
	"value" jsonb,
	"other" text,
	"actorKind" text NOT NULL,
	"actorId" text,
	"proposalHash" text,
	"at" timestamp NOT NULL,
	CONSTRAINT "DecisionCurrentState_pkey" PRIMARY KEY("subject","channel","slot")
);
--> statement-breakpoint
CREATE TABLE "DerivedDirtyTarget" (
	"compute" text,
	"entityId" uuid,
	"version" bigint GENERATED ALWAYS AS IDENTITY (sequence name "DerivedDirtyTarget_version_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"op" text NOT NULL,
	"columns" text[],
	"previous" jsonb,
	"dirtyAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "DerivedDirtyTarget_pkey" PRIMARY KEY("compute","entityId"),
	CONSTRAINT "DerivedDirtyTarget_op_check" CHECK ("op" IN ('insert', 'update', 'delete', 'sweep'))
);
--> statement-breakpoint
CREATE TABLE "EmailPurchaseLink" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"emailId" uuid NOT NULL,
	"purchaseId" uuid NOT NULL,
	"kind" text NOT NULL,
	"sourceOrderId" uuid,
	"eventId" uuid,
	"decisionId" uuid,
	"source" text,
	"acceptedAt" timestamp,
	"changed" boolean DEFAULT false NOT NULL,
	"ownerEligible" boolean DEFAULT true NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "EmailTrackingRef" (
	"emailId" uuid,
	"normalizedNumber" text,
	"carrier" text,
	CONSTRAINT "EmailTrackingRef_pkey" PRIMARY KEY("emailId","normalizedNumber")
);
--> statement-breakpoint
CREATE TABLE "ExpenseContribution" (
	"expenseId" uuid,
	"role" text,
	"allocationKey" text,
	"purchaseId" uuid,
	"projectId" uuid,
	"ledgerPartyId" uuid,
	"partyDeleted" boolean DEFAULT false NOT NULL,
	"basis" text NOT NULL,
	"weight" bigint NOT NULL,
	"amountCents" bigint NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ExpenseContribution_pkey" PRIMARY KEY("expenseId","role","allocationKey")
);
--> statement-breakpoint
CREATE TABLE "ExpenseShare" (
	"expenseId" uuid,
	"rowKey" text,
	"purchaseId" uuid,
	"principalExpenseId" uuid,
	"projectId" uuid,
	"spendingCategoryId" uuid,
	"productCategoryId" uuid,
	"productCategoryRemainder" text,
	"trade" text,
	"costType" text NOT NULL,
	"basis" text NOT NULL,
	"incomplete" boolean DEFAULT false NOT NULL,
	"categoryIncomplete" boolean DEFAULT false NOT NULL,
	"sourceCents" bigint,
	"attributedCents" bigint,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ExpenseShare_pkey" PRIMARY KEY("expenseId","rowKey")
);
--> statement-breakpoint
CREATE TABLE "ObservabilitySnapshot" (
	"key" text PRIMARY KEY,
	"version" integer DEFAULT 1 NOT NULL,
	"payload" jsonb NOT NULL,
	"computedAt" timestamp with time zone DEFAULT now() NOT NULL,
	"dirty" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "PurchaseReadSnapshot" (
	"purchaseId" uuid PRIMARY KEY,
	"hasPrimaryDocument" boolean DEFAULT false NOT NULL,
	"listsItems" boolean DEFAULT false NOT NULL,
	"itemizationExpectation" text NOT NULL,
	"vendorAmountMinor" bigint DEFAULT 0 NOT NULL,
	"pricedExpenseTotalCents" bigint DEFAULT 0 NOT NULL,
	"expenseCount" integer DEFAULT 0 NOT NULL,
	"unpricedExpenseCount" integer DEFAULT 0 NOT NULL,
	"reconciliationStatus" text NOT NULL,
	"reconciliationGapCents" bigint,
	"latestObservationId" uuid,
	"latestObservationStatus" text,
	"latestObservationAt" timestamp,
	"accountProofConfirmed" boolean DEFAULT false NOT NULL,
	"accountProofConflicting" boolean DEFAULT false NOT NULL,
	"effectivePurchaserId" uuid,
	"needsCaptureReason" text,
	"hasEmail" boolean DEFAULT false NOT NULL,
	"hasShop" boolean DEFAULT false NOT NULL,
	"shopOriginIndependent" boolean DEFAULT false NOT NULL,
	"hasBank" boolean DEFAULT false NOT NULL,
	"hasShipment" boolean DEFAULT false NOT NULL,
	"hasFreight" boolean DEFAULT false NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "Email" ADD COLUMN "attributedVendorId" uuid;--> statement-breakpoint
ALTER TABLE "Email" ADD COLUMN "linkState" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "Email" ADD COLUMN "funnelAccepted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "Email" ADD COLUMN "funnelLinked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "Email" ADD COLUMN "funnelFailed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "Email" ADD COLUMN "funnelPreviewState" text;--> statement-breakpoint
ALTER TABLE "Email" ADD COLUMN "latestOutcome" text;--> statement-breakpoint
ALTER TABLE "Email" ADD COLUMN "latestOutcomeDetail" jsonb;--> statement-breakpoint
ALTER TABLE "Email" ADD COLUMN "projectionComputedAt" timestamp;--> statement-breakpoint
ALTER TABLE "RunOperation" ADD COLUMN "targetEntityId" uuid;--> statement-breakpoint
ALTER TABLE "RunOperation" ADD COLUMN "targetEntityKind" text;--> statement-breakpoint
ALTER TABLE "RunOperation" ADD COLUMN "hasMailOutcome" boolean DEFAULT false NOT NULL;--> statement-breakpoint
INSERT INTO "DecisionCurrentState" (
	subject, channel, slot, "subjectType", "subjectKey", "decisionId",
	field, kind, value, other, "actorKind", "actorId", "proposalHash", at
)
SELECT DISTINCT ON (d.subject, d.channel, d.slot)
	d.subject,
	d.channel,
	d.slot,
	CASE WHEN position(':' IN d.subject) > 0 THEN left(d.subject, position(':' IN d.subject) - 1) ELSE d.subject END,
	CASE WHEN position(':' IN d.subject) > 0 THEN substring(d.subject FROM position(':' IN d.subject) + 1) ELSE '' END,
	d.id,
	d.field,
	d.kind,
	d.value,
	d.other,
	d."actorKind",
	d."actorId",
	d."proposalHash",
	d.at
FROM "Decision" d
ORDER BY d.subject, d.channel, d.slot, d.at DESC, d.id DESC
ON CONFLICT (subject, channel, slot) DO NOTHING;--> statement-breakpoint
UPDATE "RunOperation"
SET
	"targetEntityId" = CASE
		WHEN (result #>> '{target,entityId}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		THEN (result #>> '{target,entityId}')::uuid
		ELSE NULL
	END,
	"targetEntityKind" = NULLIF(result #>> '{target,entityKind}', ''),
	"hasMailOutcome" = (result ? 'mailOutcome') AND jsonb_typeof(result -> 'mailOutcome') <> 'null'
WHERE result IS NOT NULL AND jsonb_typeof(result) = 'object';--> statement-breakpoint
INSERT INTO "EmailTrackingRef" ("emailId", "normalizedNumber", carrier)
SELECT
	e.id,
	norm.normalized_number,
	min(norm.carrier)
FROM "Email" e
CROSS JOIN LATERAL (
	SELECT
		upper(regexp_replace(coalesce(entry->>'number', ''), '[^A-Za-z0-9]', '', 'g')) AS normalized_number,
		NULLIF(btrim(entry->>'carrier'), '') AS carrier
	FROM jsonb_array_elements(e."trackingKeys") AS entry
) norm
WHERE e."trackingKeys" IS NOT NULL
	AND jsonb_typeof(e."trackingKeys") = 'array'
	AND length(norm.normalized_number) >= 8
GROUP BY e.id, norm.normalized_number
ON CONFLICT ("emailId", "normalizedNumber") DO NOTHING;--> statement-breakpoint
WITH latest_preview AS MATERIALIZED (
	SELECT DISTINCT ON (eco."emailId", eco.preview->>'checksum')
		eco."emailId",
		eco.preview->>'checksum' AS checksum,
		eco.preview->>'status' AS status
	FROM "EmailCandidateObservation" eco
	WHERE eco.preview IS NOT NULL
		AND jsonb_typeof(eco.preview) = 'object'
		AND eco.preview->>'checksum' IS NOT NULL
		AND eco.preview->>'status' IS NOT NULL
	ORDER BY eco."emailId", eco.preview->>'checksum', eco."createdAt" DESC, eco.id DESC
)
UPDATE "Email" e
SET
	"attributedVendorId" = om."vendorId",
	"funnelPreviewState" = lp.status,
	"linkState" = COALESCE(NULLIF(ers."relationshipFacts"->>'linkState', ''), 'none'),
	"funnelLinked" = COALESCE((ers."relationshipFacts"->>'linked')::boolean, false),
	"funnelAccepted" = COALESCE((
		SELECT bool_or((pl->>'accepted')::boolean)
		FROM jsonb_array_elements(COALESCE(ers."relationshipFacts"->'purchaseLinks', '[]'::jsonb)) AS pl
	), false),
	"funnelFailed" = COALESCE((ers."relationshipFacts"->'outcome'->>'outcome') = 'failed', false),
	"latestOutcome" = NULLIF(ers."relationshipFacts"->'outcome'->>'outcome', ''),
	"latestOutcomeDetail" = CASE
		WHEN jsonb_typeof(ers."relationshipFacts"->'outcome') = 'object'
		THEN ers."relationshipFacts"->'outcome'
		ELSE NULL
	END,
	"projectionComputedAt" = CASE
		WHEN ers."relationshipFactsDecision" #>> '{outcome,kind}' = 'value'
		THEN ers."relationshipFactsComputedAt"
		ELSE NULL
	END
FROM "Email" base
LEFT JOIN "OrderMail" om ON om.id = base."orderMailId" AND om."ledgerPartyId" = base."ledgerPartyId"
LEFT JOIN latest_preview lp ON lp."emailId" = base.id AND lp.checksum = base.checksum
LEFT JOIN "EmailReadSnapshot" ers ON ers."entityId" = base.id
WHERE e.id = base.id
	AND (om."vendorId" IS NOT NULL OR lp.status IS NOT NULL OR ers."entityId" IS NOT NULL);--> statement-breakpoint
INSERT INTO "EmailPurchaseLink" (
	"emailId", "purchaseId", kind, "eventId", "decisionId", source, changed, "ownerEligible", "updatedAt"
)
SELECT
	ers."entityId" AS "emailId",
	(f->>'purchaseId')::uuid AS "purchaseId",
	f->>'kind' AS kind,
	CASE
		WHEN (f->>'eventId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		THEN (f->>'eventId')::uuid
		ELSE NULL
	END AS "eventId",
	CASE
		WHEN (f->>'decisionId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
		THEN (f->>'decisionId')::uuid
		ELSE NULL
	END AS "decisionId",
	NULLIF(f->>'proposedBy', '') AS source,
	COALESCE((f->>'changed')::boolean, false) AS changed,
	(
		p."deletedAt" IS NULL
		AND (
			COALESCE(p."purchaserOverrideId", va."ledgerPartyId") IS NULL
			OR COALESCE(p."purchaserOverrideId", va."ledgerPartyId") = e."ledgerPartyId"
		)
	) AS "ownerEligible",
	COALESCE(ers."relationshipFactsComputedAt", now()) AS "updatedAt"
FROM "EmailReadSnapshot" ers
JOIN "Email" e ON e.id = ers."entityId"
CROSS JOIN LATERAL jsonb_array_elements(COALESCE(ers."relationshipFacts"->'facts', '[]'::jsonb)) AS f
JOIN "Entity" pe ON pe.id = (f->>'purchaseId')::uuid
LEFT JOIN "Purchase" p ON p.id = pe.id
LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND va."deletedAt" IS NULL
WHERE jsonb_typeof(ers."relationshipFacts"->'facts') = 'array'
	AND (f->>'purchaseId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
	AND f->>'kind' IN ('accepted', 'linked', 'suggested', 'distinct', 'dismissed');--> statement-breakpoint
CREATE OR REPLACE FUNCTION derived_merge_previous(a jsonb, b jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN a IS NULL THEN b
    WHEN b IS NULL THEN a
    ELSE (
      SELECT jsonb_object_agg(k, merged_vals)
      FROM (
        SELECT k, jsonb_agg(DISTINCT elem) AS merged_vals
        FROM (
          SELECT j.key AS k, arr.elem AS elem
          FROM jsonb_each(a) AS j(key, val) CROSS JOIN LATERAL jsonb_array_elements(j.val) AS arr(elem)
          UNION ALL
          SELECT j.key AS k, arr.elem AS elem
          FROM jsonb_each(b) AS j(key, val) CROSS JOIN LATERAL jsonb_array_elements(j.val) AS arr(elem)
        ) combined
        GROUP BY k
      ) grouped
    )
  END;
$$;--> statement-breakpoint
WITH expanded AS MATERIALIZED (
	SELECT
		CASE WHEN dw.op = 'sweep' THEN dw."table" ELSE 'table:' || dw."table" END AS compute,
		'00000000-0000-0000-0000-000000000000'::uuid AS "entityId",
		dw.op,
		dw.columns,
		dw.previous,
		dw."createdAt" AS "dirtyAt"
	FROM "DerivedWrite" dw
	WHERE dw.op = 'sweep' OR dw.ids IS NULL
	UNION ALL
	SELECT
		'table:' || dw."table" AS compute,
		id AS "entityId",
		dw.op,
		dw.columns,
		dw.previous,
		dw."createdAt" AS "dirtyAt"
	FROM "DerivedWrite" dw
	CROSS JOIN LATERAL unnest(dw.ids) AS id
	WHERE dw.op <> 'sweep' AND dw.ids IS NOT NULL
), merged_base AS (
	SELECT
		compute,
		"entityId",
		CASE
			WHEN bool_or(op = 'sweep') THEN 'sweep'
			WHEN bool_or(op = 'insert') THEN 'insert'
			WHEN bool_or(op = 'delete') THEN 'delete'
			ELSE 'update'
		END AS op,
		bool_or(columns IS NULL) AS all_columns,
		max("dirtyAt") AS "dirtyAt"
	FROM expanded
	GROUP BY compute, "entityId"
), merged_cols AS (
	SELECT
		e.compute,
		e."entityId",
		array_agg(DISTINCT col) AS columns
	FROM expanded e
	CROSS JOIN LATERAL unnest(e.columns) AS col
	WHERE e.columns IS NOT NULL
	GROUP BY e.compute, e."entityId"
), merged_prev_keys AS (
	SELECT
		e.compute,
		e."entityId",
		prev.key AS k,
		jsonb_agg(DISTINCT arr.elem) AS vals
	FROM expanded e
	CROSS JOIN LATERAL jsonb_each(e.previous) AS prev(key, value)
	CROSS JOIN LATERAL jsonb_array_elements(prev.value) AS arr(elem)
	WHERE e.previous IS NOT NULL
	GROUP BY e.compute, e."entityId", prev.key
), merged_prev AS (
	SELECT
		compute,
		"entityId",
		jsonb_object_agg(k, vals) AS previous
	FROM merged_prev_keys
	GROUP BY compute, "entityId"
)
INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, columns, previous, "dirtyAt")
SELECT
	b.compute,
	b."entityId",
	b.op,
	CASE WHEN b.all_columns THEN NULL ELSE c.columns END AS columns,
	p.previous,
	b."dirtyAt"
FROM merged_base b
LEFT JOIN merged_cols c ON c.compute = b.compute AND c."entityId" = b."entityId"
LEFT JOIN merged_prev p ON p.compute = b.compute AND p."entityId" = b."entityId"
ON CONFLICT (compute, "entityId") DO NOTHING;--> statement-breakpoint
INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, columns, "dirtyAt")
SELECT 'table:Email', e.id, 'update', ARRAY['checksum']::text[], clock_timestamp()
FROM "Email" e
WHERE e."deletedAt" IS NULL AND e."projectionComputedAt" IS NULL
ON CONFLICT (compute, "entityId") DO NOTHING;--> statement-breakpoint
INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
VALUES
	('sweep:expense.shares', '00000000-0000-0000-0000-000000000000'::uuid, 'sweep', clock_timestamp()),
	('sweep:expense.contributions', '00000000-0000-0000-0000-000000000000'::uuid, 'sweep', clock_timestamp()),
	('sweep:purchase.readSnapshot', '00000000-0000-0000-0000-000000000000'::uuid, 'sweep', clock_timestamp())
ON CONFLICT (compute, "entityId") DO NOTHING;--> statement-breakpoint
-- cubby:contract Non-graceful default: DerivedWrite is replaced by coalesced DerivedDirtyTarget after migrating pending rows in this migration.
DROP TABLE "DerivedWrite";--> statement-breakpoint
-- cubby:contract Non-graceful default: EmailReadSnapshot holds only derived JSONB projections replaced by Email columns and EmailPurchaseLink after migrating all rows in this migration.
DROP TABLE "EmailReadSnapshot";--> statement-breakpoint
DROP INDEX "RunOperation_mail_outcome_email_idx";--> statement-breakpoint
DROP INDEX "RunOperation_completed_target_idx";--> statement-breakpoint
DROP INDEX "Decision_email_link_original_idx";--> statement-breakpoint
DROP INDEX "Decision_email_link_purchase_idx";--> statement-breakpoint
DROP INDEX "RunOperation_mail_purchaser_outcome_idx";--> statement-breakpoint
CREATE INDEX "RunOperation_mail_purchaser_outcome_idx" ON "RunOperation" ("targetEntityId") WHERE "kind" = 'target_outcome' AND "targetEntityId" IS NOT NULL AND ("result" #> '{mailOutcome,purchaserGroup}' IS NOT NULL OR "result" #>> '{mailOutcome,judgment,question}' = 'purchaser');--> statement-breakpoint
DROP INDEX "RunOperation_mail_outcome_id_key";--> statement-breakpoint
CREATE UNIQUE INDEX "RunOperation_mail_outcome_id_key" ON "RunOperation" (("result" #>> '{mailOutcome,id}')) WHERE "kind" = 'target_outcome' AND "hasMailOutcome" = true;--> statement-breakpoint
CREATE INDEX "Email_attributedVendor_live_idx" ON "Email" ("attributedVendorId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Email_linkState_receivedAt_live_idx" ON "Email" ("linkState","receivedAt" DESC NULLS LAST) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "DecisionCurrentState_type_channel_slot_key_idx" ON "DecisionCurrentState" ("subjectType","channel","slot","subjectKey");--> statement-breakpoint
CREATE INDEX "DecisionCurrentState_channel_field_subject_idx" ON "DecisionCurrentState" ("channel","field","subject");--> statement-breakpoint
CREATE INDEX "DecisionCurrentState_other_idx" ON "DecisionCurrentState" ("other") WHERE "other" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "DecisionCurrentState_email_link_original_idx" ON "DecisionCurrentState" (("value"->>'originalId')) WHERE "channel" = 'assignment' AND "subjectType" = 'email' AND "field" LIKE 'link:%';--> statement-breakpoint
CREATE INDEX "DecisionCurrentState_email_link_purchase_idx" ON "DecisionCurrentState" ((CASE WHEN "field" LIKE 'link:%' THEN split_part("field", ':', 2)::uuid END)) WHERE "channel" = 'assignment' AND "subjectType" = 'email' AND "field" LIKE 'link:%';--> statement-breakpoint
CREATE INDEX "DerivedDirtyTarget_compute_dirtyAt_idx" ON "DerivedDirtyTarget" ("compute","dirtyAt");--> statement-breakpoint
CREATE INDEX "DerivedDirtyTarget_version_idx" ON "DerivedDirtyTarget" ("version");--> statement-breakpoint
CREATE INDEX "EmailPurchaseLink_email_kind_idx" ON "EmailPurchaseLink" ("emailId","kind");--> statement-breakpoint
CREATE INDEX "EmailPurchaseLink_purchase_kind_email_idx" ON "EmailPurchaseLink" ("purchaseId","kind","emailId");--> statement-breakpoint
CREATE INDEX "EmailTrackingRef_number_email_idx" ON "EmailTrackingRef" ("normalizedNumber","emailId");--> statement-breakpoint
CREATE INDEX "ExpenseContribution_purchase_idx" ON "ExpenseContribution" ("purchaseId");--> statement-breakpoint
CREATE INDEX "ExpenseContribution_party_role_idx" ON "ExpenseContribution" ("ledgerPartyId","role","expenseId");--> statement-breakpoint
CREATE INDEX "ExpenseContribution_project_role_idx" ON "ExpenseContribution" ("projectId","role","expenseId");--> statement-breakpoint
CREATE INDEX "ExpenseShare_purchase_idx" ON "ExpenseShare" ("purchaseId");--> statement-breakpoint
CREATE INDEX "ExpenseShare_project_expense_idx" ON "ExpenseShare" ("projectId","expenseId");--> statement-breakpoint
CREATE INDEX "ExpenseShare_spending_category_expense_idx" ON "ExpenseShare" ("spendingCategoryId","expenseId");--> statement-breakpoint
CREATE INDEX "ExpenseShare_product_category_expense_idx" ON "ExpenseShare" ("productCategoryId","expenseId");--> statement-breakpoint
CREATE INDEX "RunOperation_mail_outcome_target_idx" ON "RunOperation" ("targetEntityId","completedAt" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "kind" = 'target_outcome' AND "hasMailOutcome" = true AND "targetEntityId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "RunOperation_completed_target_typed_idx" ON "RunOperation" ("targetEntityKind","targetEntityId","runId","completedAt" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "kind" = 'target_outcome' AND "state" = 'completed' AND "targetEntityId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "PurchaseReadSnapshot_needs_capture_idx" ON "PurchaseReadSnapshot" ("needsCaptureReason","purchaseId") WHERE "needsCaptureReason" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "PurchaseReadSnapshot_reconciliation_idx" ON "PurchaseReadSnapshot" ("reconciliationStatus","purchaseId");--> statement-breakpoint
ALTER TABLE "DecisionCurrentState" ADD CONSTRAINT "DecisionCurrentState_decisionId_Decision_id_fkey" FOREIGN KEY ("decisionId") REFERENCES "Decision"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "EmailPurchaseLink" ADD CONSTRAINT "EmailPurchaseLink_emailId_Entity_id_fkey" FOREIGN KEY ("emailId") REFERENCES "Entity"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "EmailPurchaseLink" ADD CONSTRAINT "EmailPurchaseLink_purchaseId_Entity_id_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Entity"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "EmailTrackingRef" ADD CONSTRAINT "EmailTrackingRef_emailId_Entity_id_fkey" FOREIGN KEY ("emailId") REFERENCES "Entity"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ExpenseContribution" ADD CONSTRAINT "ExpenseContribution_expenseId_Entity_id_fkey" FOREIGN KEY ("expenseId") REFERENCES "Entity"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ExpenseShare" ADD CONSTRAINT "ExpenseShare_expenseId_Entity_id_fkey" FOREIGN KEY ("expenseId") REFERENCES "Entity"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "PurchaseReadSnapshot" ADD CONSTRAINT "PurchaseReadSnapshot_purchaseId_Entity_id_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Entity"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE OR REPLACE FUNCTION decision_current_state_upsert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  colon_pos integer := position(':' IN NEW.subject);
  subj_type text := CASE WHEN colon_pos > 0 THEN left(NEW.subject, colon_pos - 1) ELSE NEW.subject END;
  subj_key text := CASE WHEN colon_pos > 0 THEN substring(NEW.subject FROM colon_pos + 1) ELSE '' END;
BEGIN
  INSERT INTO "DecisionCurrentState" (
    subject, channel, slot, "subjectType", "subjectKey", "decisionId",
    field, kind, value, other, "actorKind", "actorId", "proposalHash", at
  ) VALUES (
    NEW.subject, NEW.channel, NEW.slot, subj_type, subj_key, NEW.id,
    NEW.field, NEW.kind, NEW.value, NEW.other, NEW."actorKind", NEW."actorId", NEW."proposalHash", NEW.at
  )
  ON CONFLICT (subject, channel, slot) DO UPDATE SET
    "subjectType" = EXCLUDED."subjectType",
    "subjectKey" = EXCLUDED."subjectKey",
    "decisionId" = EXCLUDED."decisionId",
    field = EXCLUDED.field,
    kind = EXCLUDED.kind,
    value = EXCLUDED.value,
    other = EXCLUDED.other,
    "actorKind" = EXCLUDED."actorKind",
    "actorId" = EXCLUDED."actorId",
    "proposalHash" = EXCLUDED."proposalHash",
    at = EXCLUDED.at
  WHERE (EXCLUDED.at, EXCLUDED."decisionId") >= ("DecisionCurrentState".at, "DecisionCurrentState"."decisionId");
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION decision_current_state_refresh_slot(
  p_subject text,
  p_channel text,
  p_slot text
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  latest "Decision"%ROWTYPE;
  colon_pos integer;
  subj_type text;
  subj_key text;
BEGIN
  SELECT * INTO latest
  FROM "Decision"
  WHERE subject = p_subject AND channel = p_channel AND slot = p_slot
  ORDER BY at DESC, id DESC
  LIMIT 1;

  IF NOT FOUND THEN
    DELETE FROM "DecisionCurrentState"
    WHERE subject = p_subject AND channel = p_channel AND slot = p_slot;
  ELSE
    colon_pos := position(':' IN latest.subject);
    subj_type := CASE WHEN colon_pos > 0 THEN left(latest.subject, colon_pos - 1) ELSE latest.subject END;
    subj_key := CASE WHEN colon_pos > 0 THEN substring(latest.subject FROM colon_pos + 1) ELSE '' END;
    INSERT INTO "DecisionCurrentState" (
      subject, channel, slot, "subjectType", "subjectKey", "decisionId",
      field, kind, value, other, "actorKind", "actorId", "proposalHash", at
    ) VALUES (
      latest.subject, latest.channel, latest.slot, subj_type, subj_key, latest.id,
      latest.field, latest.kind, latest.value, latest.other, latest."actorKind", latest."actorId", latest."proposalHash", latest.at
    )
    ON CONFLICT (subject, channel, slot) DO UPDATE SET
      "subjectType" = EXCLUDED."subjectType",
      "subjectKey" = EXCLUDED."subjectKey",
      "decisionId" = EXCLUDED."decisionId",
      field = EXCLUDED.field,
      kind = EXCLUDED.kind,
      value = EXCLUDED.value,
      other = EXCLUDED.other,
      "actorKind" = EXCLUDED."actorKind",
      "actorId" = EXCLUDED."actorId",
      "proposalHash" = EXCLUDED."proposalHash",
      at = EXCLUDED.at;
  END IF;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION decision_current_state_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM decision_current_state_refresh_slot(OLD.subject, OLD.channel, OLD.slot);
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION decision_current_state_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.subject IS DISTINCT FROM NEW.subject
     OR OLD.channel IS DISTINCT FROM NEW.channel
     OR OLD.slot IS DISTINCT FROM NEW.slot THEN
    PERFORM decision_current_state_refresh_slot(OLD.subject, OLD.channel, OLD.slot);
  END IF;
  PERFORM decision_current_state_refresh_slot(NEW.subject, NEW.channel, NEW.slot);
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Decision_current_state_insert"
  AFTER INSERT ON "Decision"
  FOR EACH ROW EXECUTE FUNCTION decision_current_state_upsert();--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Decision_current_state_update"
  AFTER UPDATE ON "Decision"
  FOR EACH ROW EXECUTE FUNCTION decision_current_state_update();--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Decision_current_state_delete"
  AFTER DELETE ON "Decision"
  FOR EACH ROW EXECUTE FUNCTION decision_current_state_delete();--> statement-breakpoint
CREATE OR REPLACE FUNCTION run_operation_sync_target() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  raw_target_id text;
BEGIN
  IF NEW.result IS NULL OR jsonb_typeof(NEW.result) <> 'object' THEN
    NEW."targetEntityId" := NULL;
    NEW."targetEntityKind" := NULL;
    NEW."hasMailOutcome" := false;
    RETURN NEW;
  END IF;

  raw_target_id := NEW.result #>> '{target,entityId}';
  IF raw_target_id IS NOT NULL AND raw_target_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    NEW."targetEntityId" := raw_target_id::uuid;
  ELSE
    NEW."targetEntityId" := NULL;
  END IF;

  NEW."targetEntityKind" := NULLIF(NEW.result #>> '{target,entityKind}', '');
  NEW."hasMailOutcome" := (NEW.result ? 'mailOutcome') AND jsonb_typeof(NEW.result -> 'mailOutcome') <> 'null';
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER "RunOperation_sync_target"
  BEFORE INSERT OR UPDATE OF result ON "RunOperation"
  FOR EACH ROW EXECUTE FUNCTION run_operation_sync_target();--> statement-breakpoint
CREATE OR REPLACE FUNCTION email_tracking_ref_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."trackingKeys" IS NOT DISTINCT FROM OLD."trackingKeys" THEN
    RETURN NULL;
  END IF;
  DELETE FROM "EmailTrackingRef" WHERE "emailId" = NEW.id;
  IF NEW."trackingKeys" IS NOT NULL AND jsonb_typeof(NEW."trackingKeys") = 'array' THEN
    INSERT INTO "EmailTrackingRef" ("emailId", "normalizedNumber", carrier)
    SELECT
      NEW.id,
      norm.normalized_number,
      min(norm.carrier)
    FROM (
      SELECT
        upper(regexp_replace(coalesce(entry->>'number', ''), '[^A-Za-z0-9]', '', 'g')) AS normalized_number,
        NULLIF(btrim(entry->>'carrier'), '') AS carrier
      FROM jsonb_array_elements(NEW."trackingKeys") AS entry
    ) norm
    WHERE length(norm.normalized_number) >= 8
    GROUP BY norm.normalized_number
    ON CONFLICT ("emailId", "normalizedNumber") DO UPDATE SET
      carrier = COALESCE(EXCLUDED.carrier, "EmailTrackingRef".carrier);
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION email_preview_state_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  preview_status text;
  preview_checksum text;
BEGIN
  IF NEW.preview IS NULL OR jsonb_typeof(NEW.preview) <> 'object' THEN
    RETURN NULL;
  END IF;
  preview_status := NEW.preview ->> 'status';
  preview_checksum := NEW.preview ->> 'checksum';
  IF preview_status IS NOT NULL AND preview_checksum IS NOT NULL THEN
    UPDATE "Email"
    SET "funnelPreviewState" = preview_status
    WHERE id = NEW."emailId"
      AND checksum = preview_checksum
      AND "funnelPreviewState" IS DISTINCT FROM preview_status;
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Email_tracking_ref_sync"
  AFTER INSERT OR UPDATE OF "trackingKeys" ON "Email"
  FOR EACH ROW EXECUTE FUNCTION email_tracking_ref_sync();--> statement-breakpoint
CREATE OR REPLACE TRIGGER "EmailCandidateObservation_preview_state_sync"
  AFTER INSERT ON "EmailCandidateObservation"
  FOR EACH ROW EXECUTE FUNCTION email_preview_state_sync();--> statement-breakpoint
CREATE OR REPLACE FUNCTION derived_capture() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  watched text[] := CASE WHEN TG_ARGV[0] = '*' THEN NULL ELSE TG_ARGV[0]::text[] END;
  ignored text[] := TG_ARGV[1]::text[];
  matched text[] := TG_ARGV[2]::text[];
  written uuid[];
  changed text[];
  prior jsonb;
  target_compute text := 'table:' || TG_TABLE_NAME;
  write_op text := lower(TG_OP);
BEGIN
  IF current_setting('cubby.derived_capture', true) = 'off' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT n.id) INTO written FROM derived_new n;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT o.id) INTO written FROM derived_old o;
  ELSE
    WITH pairs AS MATERIALIZED (
      SELECT n.id, to_jsonb(n) AS after, to_jsonb(o) AS before
      FROM derived_new n JOIN derived_old o ON o.id = n.id
    ), diff AS (
      SELECT p.id, field.key
      FROM pairs p CROSS JOIN LATERAL jsonb_each(p.after) AS field(key, value)
      WHERE p.after IS DISTINCT FROM p.before
        AND p.before -> field.key IS DISTINCT FROM field.value
        AND field.key <> ALL(ignored)
        AND (watched IS NULL OR field.key = ANY(watched))
    )
    SELECT array_agg(DISTINCT diff.id), array_agg(DISTINCT diff.key)
    INTO written, changed FROM diff;
  END IF;
  IF written IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' AND cardinality(matched) > 0 THEN
    SELECT jsonb_object_agg(seen.key, seen.values) INTO prior FROM (
      SELECT m.key, jsonb_agg(DISTINCT v.value #>> '{}') AS values
      FROM derived_old o CROSS JOIN unnest(matched) AS m(key)
      CROSS JOIN LATERAL jsonb_path_query(to_jsonb(o), ('$.' || m.key)::jsonpath) AS v(value)
      WHERE o.id = ANY(written) AND jsonb_typeof(v.value) <> 'null'
      GROUP BY m.key
    ) seen;
  END IF;
  IF cardinality(written) > 1000 THEN
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, columns, previous, "dirtyAt")
    VALUES (
      target_compute,
      '00000000-0000-0000-0000-000000000000'::uuid,
      write_op,
      changed,
      prior,
      clock_timestamp()
    )
    ON CONFLICT (compute, "entityId") DO UPDATE SET
      op = CASE WHEN "DerivedDirtyTarget".op = 'insert' OR EXCLUDED.op = 'insert' THEN 'insert' ELSE EXCLUDED.op END,
      columns = CASE
        WHEN "DerivedDirtyTarget".columns IS NULL OR EXCLUDED.columns IS NULL THEN NULL
        ELSE ARRAY(SELECT DISTINCT unnest("DerivedDirtyTarget".columns || EXCLUDED.columns))
      END,
      previous = derived_merge_previous("DerivedDirtyTarget".previous, EXCLUDED.previous),
      version = DEFAULT,
      "dirtyAt" = clock_timestamp();
  ELSE
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, columns, previous, "dirtyAt")
    SELECT
      target_compute,
      id,
      write_op,
      changed,
      prior,
      clock_timestamp()
    FROM unnest(written) AS id
    ON CONFLICT (compute, "entityId") DO UPDATE SET
      op = CASE WHEN "DerivedDirtyTarget".op = 'insert' OR EXCLUDED.op = 'insert' THEN 'insert' ELSE EXCLUDED.op END,
      columns = CASE
        WHEN "DerivedDirtyTarget".columns IS NULL OR EXCLUDED.columns IS NULL THEN NULL
        ELSE ARRAY(SELECT DISTINCT unnest("DerivedDirtyTarget".columns || EXCLUDED.columns))
      END,
      previous = derived_merge_previous("DerivedDirtyTarget".previous, EXCLUDED.previous),
      version = DEFAULT,
      "dirtyAt" = clock_timestamp();
  END IF;
  RAISE NOTICE 'cubby.derived_write';
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER "EmailCandidateObservation_derived_capture_insert" AFTER INSERT ON "EmailCandidateObservation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "EmailCandidateObservation_derived_capture_update" AFTER UPDATE ON "EmailCandidateObservation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "EmailCandidateObservation_derived_capture_delete" AFTER DELETE ON "EmailCandidateObservation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "EmailPurchaseLink_derived_capture_insert" AFTER INSERT ON "EmailPurchaseLink" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"kind","ownerEligible","purchaseId"}', '{}', '{"purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "EmailPurchaseLink_derived_capture_update" AFTER UPDATE ON "EmailPurchaseLink" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"kind","ownerEligible","purchaseId"}', '{}', '{"purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "EmailPurchaseLink_derived_capture_delete" AFTER DELETE ON "EmailPurchaseLink" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"kind","ownerEligible","purchaseId"}', '{}', '{"purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Shipment_derived_capture_insert" AFTER INSERT ON "Shipment" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Shipment_derived_capture_update" AFTER UPDATE ON "Shipment" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Shipment_derived_capture_delete" AFTER DELETE ON "Shipment" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShopOrder_derived_capture_insert" AFTER INSERT ON "ShopOrder" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","linkedPurchaseId","source"}', '{}', '{"linkedPurchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShopOrder_derived_capture_update" AFTER UPDATE ON "ShopOrder" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","linkedPurchaseId","source"}', '{}', '{"linkedPurchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShopOrder_derived_capture_delete" AFTER DELETE ON "ShopOrder" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","linkedPurchaseId","source"}', '{}', '{"linkedPurchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "SourceOrderObservation_derived_capture_insert" AFTER INSERT ON "SourceOrderObservation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId","purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "SourceOrderObservation_derived_capture_update" AFTER UPDATE ON "SourceOrderObservation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId","purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "SourceOrderObservation_derived_capture_delete" AFTER DELETE ON "SourceOrderObservation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId","purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "VendorAccount_derived_capture_delete" AFTER DELETE ON "VendorAccount" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');--> statement-breakpoint
SELECT set_config('cubby.derived_capture', 'on', true);

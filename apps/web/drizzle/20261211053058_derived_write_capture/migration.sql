CREATE TABLE "DerivedDrain" (
	"id" smallint PRIMARY KEY DEFAULT 1,
	"holder" uuid,
	"leasedUntil" timestamp,
	CONSTRAINT "DerivedDrain_singleton_check" CHECK ("id" = 1)
);
--> statement-breakpoint
CREATE TABLE "DerivedWrite" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "DerivedWrite_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"table" text NOT NULL,
	"op" text NOT NULL,
	"ids" uuid[],
	"columns" text[],
	"previous" jsonb,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "DerivedWrite_op_check" CHECK ("op" IN ('insert', 'update', 'delete', 'sweep'))
);
--> statement-breakpoint
CREATE INDEX "DerivedWrite_table_idx" ON "DerivedWrite" ("table");--> statement-breakpoint
CREATE OR REPLACE FUNCTION derived_capture() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  watched text[] := CASE WHEN TG_ARGV[0] = '*' THEN NULL ELSE TG_ARGV[0]::text[] END;
  ignored text[] := TG_ARGV[1]::text[];
  matched text[] := TG_ARGV[2]::text[];
  written uuid[];
  changed text[];
  prior jsonb;
BEGIN
  IF current_setting('cubby.derived_capture', true) = 'off' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(n.id) INTO written FROM derived_new n;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(o.id) INTO written FROM derived_old o;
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
  INSERT INTO "DerivedWrite" ("table", op, ids, columns, previous)
  VALUES (
    TG_TABLE_NAME,
    lower(TG_OP),
    CASE WHEN cardinality(written) > 1000 THEN NULL ELSE written END,
    changed,
    prior
  );
  RAISE NOTICE 'cubby.derived_write';
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "AiAnalysis_derived_capture_insert" AFTER INSERT ON "AiAnalysis" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
CREATE OR REPLACE TRIGGER "AiAnalysis_derived_capture_update" AFTER UPDATE ON "AiAnalysis" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
CREATE OR REPLACE TRIGGER "AiAnalysis_derived_capture_delete" AFTER DELETE ON "AiAnalysis" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Cookbook_derived_capture_insert" AFTER INSERT ON "Cookbook" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "Cookbook_derived_capture_update" AFTER UPDATE ON "Cookbook" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "Cookbook_derived_capture_delete" AFTER DELETE ON "Cookbook" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "DataException_derived_capture_insert" AFTER INSERT ON "DataException" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
CREATE OR REPLACE TRIGGER "DataException_derived_capture_update" AFTER UPDATE ON "DataException" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
CREATE OR REPLACE TRIGGER "DataException_derived_capture_delete" AFTER DELETE ON "DataException" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Decision_derived_capture_insert" AFTER INSERT ON "Decision" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"value.emailId","value.eventId","value.purchaseId"}');
CREATE OR REPLACE TRIGGER "Decision_derived_capture_update" AFTER UPDATE ON "Decision" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"value.emailId","value.eventId","value.purchaseId"}');
CREATE OR REPLACE TRIGGER "Decision_derived_capture_delete" AFTER DELETE ON "Decision" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"value.emailId","value.eventId","value.purchaseId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Device_derived_capture_insert" AFTER INSERT ON "Device" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "Device_derived_capture_update" AFTER UPDATE ON "Device" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "Device_derived_capture_delete" AFTER DELETE ON "Device" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Email_derived_capture_insert" AFTER INSERT ON "Email" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId"}');
CREATE OR REPLACE TRIGGER "Email_derived_capture_update" AFTER UPDATE ON "Email" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId"}');
CREATE OR REPLACE TRIGGER "Email_derived_capture_delete" AFTER DELETE ON "Email" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "EmailCandidateObservation_derived_capture_insert" AFTER INSERT ON "EmailCandidateObservation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');
CREATE OR REPLACE TRIGGER "EmailCandidateObservation_derived_capture_update" AFTER UPDATE ON "EmailCandidateObservation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');
CREATE OR REPLACE TRIGGER "EmailCandidateObservation_derived_capture_delete" AFTER DELETE ON "EmailCandidateObservation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "EmailClassificationObservation_derived_capture_insert" AFTER INSERT ON "EmailClassificationObservation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');
CREATE OR REPLACE TRIGGER "EmailClassificationObservation_derived_capture_update" AFTER UPDATE ON "EmailClassificationObservation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');
CREATE OR REPLACE TRIGGER "EmailClassificationObservation_derived_capture_delete" AFTER DELETE ON "EmailClassificationObservation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "EntityAttachment_derived_capture_insert" AFTER INSERT ON "EntityAttachment" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId","imageId"}');
CREATE OR REPLACE TRIGGER "EntityAttachment_derived_capture_update" AFTER UPDATE ON "EntityAttachment" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId","imageId"}');
CREATE OR REPLACE TRIGGER "EntityAttachment_derived_capture_delete" AFTER DELETE ON "EntityAttachment" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId","imageId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "EntityExternalId_derived_capture_insert" AFTER INSERT ON "EntityExternalId" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
CREATE OR REPLACE TRIGGER "EntityExternalId_derived_capture_update" AFTER UPDATE ON "EntityExternalId" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
CREATE OR REPLACE TRIGGER "EntityExternalId_derived_capture_delete" AFTER DELETE ON "EntityExternalId" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "EntityLink_derived_capture_insert" AFTER INSERT ON "EntityLink" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"fromEntityId","toEntityId"}');
CREATE OR REPLACE TRIGGER "EntityLink_derived_capture_update" AFTER UPDATE ON "EntityLink" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"fromEntityId","toEntityId"}');
CREATE OR REPLACE TRIGGER "EntityLink_derived_capture_delete" AFTER DELETE ON "EntityLink" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"fromEntityId","toEntityId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Expense_derived_capture_insert" AFTER INSERT ON "Expense" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId","projectId","purchaseId"}');
CREATE OR REPLACE TRIGGER "Expense_derived_capture_update" AFTER UPDATE ON "Expense" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId","projectId","purchaseId"}');
CREATE OR REPLACE TRIGGER "Expense_derived_capture_delete" AFTER DELETE ON "Expense" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId","projectId","purchaseId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ExpenseAttribution_derived_capture_insert" AFTER INSERT ON "ExpenseAttribution" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"expenseId"}');
CREATE OR REPLACE TRIGGER "ExpenseAttribution_derived_capture_update" AFTER UPDATE ON "ExpenseAttribution" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"expenseId"}');
CREATE OR REPLACE TRIGGER "ExpenseAttribution_derived_capture_delete" AFTER DELETE ON "ExpenseAttribution" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"expenseId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "FinancialAccount_derived_capture_insert" AFTER INSERT ON "FinancialAccount" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId","providerVendorId"}');
CREATE OR REPLACE TRIGGER "FinancialAccount_derived_capture_update" AFTER UPDATE ON "FinancialAccount" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId","providerVendorId"}');
CREATE OR REPLACE TRIGGER "FinancialAccount_derived_capture_delete" AFTER DELETE ON "FinancialAccount" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId","providerVendorId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "FinancialEvidenceAlias_derived_capture_insert" AFTER INSERT ON "FinancialEvidenceAlias" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"historicalTransactionId"}');
CREATE OR REPLACE TRIGGER "FinancialEvidenceAlias_derived_capture_update" AFTER UPDATE ON "FinancialEvidenceAlias" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"historicalTransactionId"}');
CREATE OR REPLACE TRIGGER "FinancialEvidenceAlias_derived_capture_delete" AFTER DELETE ON "FinancialEvidenceAlias" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"historicalTransactionId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "FinancialTransaction_derived_capture_insert" AFTER INSERT ON "FinancialTransaction" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerTransferId"}');
CREATE OR REPLACE TRIGGER "FinancialTransaction_derived_capture_update" AFTER UPDATE ON "FinancialTransaction" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerTransferId"}');
CREATE OR REPLACE TRIGGER "FinancialTransaction_derived_capture_delete" AFTER DELETE ON "FinancialTransaction" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerTransferId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "FinancialTransactionAllocation_derived_capture_insert" AFTER INSERT ON "FinancialTransactionAllocation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId","transactionId"}');
CREATE OR REPLACE TRIGGER "FinancialTransactionAllocation_derived_capture_update" AFTER UPDATE ON "FinancialTransactionAllocation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId","transactionId"}');
CREATE OR REPLACE TRIGGER "FinancialTransactionAllocation_derived_capture_delete" AFTER DELETE ON "FinancialTransactionAllocation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId","transactionId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "GardenEntry_derived_capture_insert" AFTER INSERT ON "GardenEntry" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "GardenEntry_derived_capture_update" AFTER UPDATE ON "GardenEntry" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "GardenEntry_derived_capture_delete" AFTER DELETE ON "GardenEntry" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Image_derived_capture_insert" AFTER INSERT ON "Image" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Image_derived_capture_update" AFTER UPDATE ON "Image" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Image_derived_capture_delete" AFTER DELETE ON "Image" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ImageDerivative_derived_capture_insert" AFTER INSERT ON "ImageDerivative" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"imageId"}');
CREATE OR REPLACE TRIGGER "ImageDerivative_derived_capture_update" AFTER UPDATE ON "ImageDerivative" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"imageId"}');
CREATE OR REPLACE TRIGGER "ImageDerivative_derived_capture_delete" AFTER DELETE ON "ImageDerivative" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"imageId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ImageProcessingJob_derived_capture_insert" AFTER INSERT ON "ImageProcessingJob" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "ImageProcessingJob_derived_capture_update" AFTER UPDATE ON "ImageProcessingJob" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "ImageProcessingJob_derived_capture_delete" AFTER DELETE ON "ImageProcessingJob" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ImageSighting_derived_capture_insert" AFTER INSERT ON "ImageSighting" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"imageId"}', '{}', '{"imageId"}');
CREATE OR REPLACE TRIGGER "ImageSighting_derived_capture_update" AFTER UPDATE ON "ImageSighting" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"imageId"}', '{}', '{"imageId"}');
CREATE OR REPLACE TRIGGER "ImageSighting_derived_capture_delete" AFTER DELETE ON "ImageSighting" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"imageId"}', '{}', '{"imageId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ImportSourceClaim_derived_capture_insert" AFTER INSERT ON "ImportSourceClaim" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId"}');
CREATE OR REPLACE TRIGGER "ImportSourceClaim_derived_capture_update" AFTER UPDATE ON "ImportSourceClaim" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId"}');
CREATE OR REPLACE TRIGGER "ImportSourceClaim_derived_capture_delete" AFTER DELETE ON "ImportSourceClaim" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ImportSourceOrder_derived_capture_insert" AFTER INSERT ON "ImportSourceOrder" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId","sourceClaimId"}');
CREATE OR REPLACE TRIGGER "ImportSourceOrder_derived_capture_update" AFTER UPDATE ON "ImportSourceOrder" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId","sourceClaimId"}');
CREATE OR REPLACE TRIGGER "ImportSourceOrder_derived_capture_delete" AFTER DELETE ON "ImportSourceOrder" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId","sourceClaimId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ImportSourceProduct_derived_capture_insert" AFTER INSERT ON "ImportSourceProduct" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId","sourceOrderId"}');
CREATE OR REPLACE TRIGGER "ImportSourceProduct_derived_capture_update" AFTER UPDATE ON "ImportSourceProduct" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId","sourceOrderId"}');
CREATE OR REPLACE TRIGGER "ImportSourceProduct_derived_capture_delete" AFTER DELETE ON "ImportSourceProduct" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId","sourceOrderId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Ingredient_derived_capture_insert" AFTER INSERT ON "Ingredient" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Ingredient_derived_capture_update" AFTER UPDATE ON "Ingredient" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Ingredient_derived_capture_delete" AFTER DELETE ON "Ingredient" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "InventoryEntry_derived_capture_insert" AFTER INSERT ON "InventoryEntry" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"locationId","productId"}');
CREATE OR REPLACE TRIGGER "InventoryEntry_derived_capture_update" AFTER UPDATE ON "InventoryEntry" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"locationId","productId"}');
CREATE OR REPLACE TRIGGER "InventoryEntry_derived_capture_delete" AFTER DELETE ON "InventoryEntry" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"locationId","productId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "LedgerParty_derived_capture_insert" AFTER INSERT ON "LedgerParty" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "LedgerParty_derived_capture_update" AFTER UPDATE ON "LedgerParty" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "LedgerParty_derived_capture_delete" AFTER DELETE ON "LedgerParty" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "LedgerTransfer_derived_capture_insert" AFTER INSERT ON "LedgerTransfer" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "LedgerTransfer_derived_capture_update" AFTER UPDATE ON "LedgerTransfer" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "LedgerTransfer_derived_capture_delete" AFTER DELETE ON "LedgerTransfer" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Location_derived_capture_insert" AFTER INSERT ON "Location" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentId","productId"}');
CREATE OR REPLACE TRIGGER "Location_derived_capture_update" AFTER UPDATE ON "Location" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentId","productId"}');
CREATE OR REPLACE TRIGGER "Location_derived_capture_delete" AFTER DELETE ON "Location" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentId","productId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Meal_derived_capture_insert" AFTER INSERT ON "Meal" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Meal_derived_capture_update" AFTER UPDATE ON "Meal" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Meal_derived_capture_delete" AFTER DELETE ON "Meal" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "MealFoodEntry_derived_capture_insert" AFTER INSERT ON "MealFoodEntry" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","mealId","productId"}', '{}', '{"mealId","productId"}');
CREATE OR REPLACE TRIGGER "MealFoodEntry_derived_capture_update" AFTER UPDATE ON "MealFoodEntry" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","mealId","productId"}', '{}', '{"mealId","productId"}');
CREATE OR REPLACE TRIGGER "MealFoodEntry_derived_capture_delete" AFTER DELETE ON "MealFoodEntry" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","mealId","productId"}', '{}', '{"mealId","productId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "MealRecipe_derived_capture_insert" AFTER INSERT ON "MealRecipe" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"mealId","recipeId"}');
CREATE OR REPLACE TRIGGER "MealRecipe_derived_capture_update" AFTER UPDATE ON "MealRecipe" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"mealId","recipeId"}');
CREATE OR REPLACE TRIGGER "MealRecipe_derived_capture_delete" AFTER DELETE ON "MealRecipe" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"mealId","recipeId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "OrderMail_derived_capture_insert" AFTER INSERT ON "OrderMail" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId"}');
CREATE OR REPLACE TRIGGER "OrderMail_derived_capture_update" AFTER UPDATE ON "OrderMail" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId"}');
CREATE OR REPLACE TRIGGER "OrderMail_derived_capture_delete" AFTER DELETE ON "OrderMail" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "OrderMailAttachment_derived_capture_insert" AFTER INSERT ON "OrderMailAttachment" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
CREATE OR REPLACE TRIGGER "OrderMailAttachment_derived_capture_update" AFTER UPDATE ON "OrderMailAttachment" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
CREATE OR REPLACE TRIGGER "OrderMailAttachment_derived_capture_delete" AFTER DELETE ON "OrderMailAttachment" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "OrderMailEvent_derived_capture_insert" AFTER INSERT ON "OrderMailEvent" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
CREATE OR REPLACE TRIGGER "OrderMailEvent_derived_capture_update" AFTER UPDATE ON "OrderMailEvent" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
CREATE OR REPLACE TRIGGER "OrderMailEvent_derived_capture_delete" AFTER DELETE ON "OrderMailEvent" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "PhotoGroupProposal_derived_capture_insert" AFTER INSERT ON "PhotoGroupProposal" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"productId","state"}', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "PhotoGroupProposal_derived_capture_update" AFTER UPDATE ON "PhotoGroupProposal" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"productId","state"}', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "PhotoGroupProposal_derived_capture_delete" AFTER DELETE ON "PhotoGroupProposal" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"productId","state"}', '{}', '{"productId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "PhotoRunImage_derived_capture_insert" AFTER INSERT ON "PhotoRunImage" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"runId"}');
CREATE OR REPLACE TRIGGER "PhotoRunImage_derived_capture_update" AFTER UPDATE ON "PhotoRunImage" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"runId"}');
CREATE OR REPLACE TRIGGER "PhotoRunImage_derived_capture_delete" AFTER DELETE ON "PhotoRunImage" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"runId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Plant_derived_capture_insert" AFTER INSERT ON "Plant" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Plant_derived_capture_update" AFTER UPDATE ON "Plant" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Plant_derived_capture_delete" AFTER DELETE ON "Plant" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Planting_derived_capture_insert" AFTER INSERT ON "Planting" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"plantId","sourceProductId"}');
CREATE OR REPLACE TRIGGER "Planting_derived_capture_update" AFTER UPDATE ON "Planting" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"plantId","sourceProductId"}');
CREATE OR REPLACE TRIGGER "Planting_derived_capture_delete" AFTER DELETE ON "Planting" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"plantId","sourceProductId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Product_derived_capture_insert" AFTER INSERT ON "Product" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"brandId","categoryId","growsPlantId","ingredientId"}');
CREATE OR REPLACE TRIGGER "Product_derived_capture_update" AFTER UPDATE ON "Product" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"brandId","categoryId","growsPlantId","ingredientId"}');
CREATE OR REPLACE TRIGGER "Product_derived_capture_delete" AFTER DELETE ON "Product" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"brandId","categoryId","growsPlantId","ingredientId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ProductCategory_derived_capture_insert" AFTER INSERT ON "ProductCategory" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "ProductCategory_derived_capture_update" AFTER UPDATE ON "ProductCategory" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "ProductCategory_derived_capture_delete" AFTER DELETE ON "ProductCategory" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ProductUnitMapping_derived_capture_insert" AFTER INSERT ON "ProductUnitMapping" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "ProductUnitMapping_derived_capture_update" AFTER UPDATE ON "ProductUnitMapping" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "ProductUnitMapping_derived_capture_delete" AFTER DELETE ON "ProductUnitMapping" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Project_derived_capture_insert" AFTER INSERT ON "Project" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentProjectId"}');
CREATE OR REPLACE TRIGGER "Project_derived_capture_update" AFTER UPDATE ON "Project" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentProjectId"}');
CREATE OR REPLACE TRIGGER "Project_derived_capture_delete" AFTER DELETE ON "Project" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentProjectId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Purchase_derived_capture_insert" AFTER INSERT ON "Purchase" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"defaultProjectId","vendorId"}');
CREATE OR REPLACE TRIGGER "Purchase_derived_capture_update" AFTER UPDATE ON "Purchase" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"defaultProjectId","vendorId"}');
CREATE OR REPLACE TRIGGER "Purchase_derived_capture_delete" AFTER DELETE ON "Purchase" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"defaultProjectId","vendorId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "PurchasePaymentEvidence_derived_capture_insert" AFTER INSERT ON "PurchasePaymentEvidence" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');
CREATE OR REPLACE TRIGGER "PurchasePaymentEvidence_derived_capture_update" AFTER UPDATE ON "PurchasePaymentEvidence" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');
CREATE OR REPLACE TRIGGER "PurchasePaymentEvidence_derived_capture_delete" AFTER DELETE ON "PurchasePaymentEvidence" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Recipe_derived_capture_insert" AFTER INSERT ON "Recipe" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"cookbookId"}');
CREATE OR REPLACE TRIGGER "Recipe_derived_capture_update" AFTER UPDATE ON "Recipe" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"cookbookId"}');
CREATE OR REPLACE TRIGGER "Recipe_derived_capture_delete" AFTER DELETE ON "Recipe" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"cookbookId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "RecipeSection_derived_capture_insert" AFTER INSERT ON "RecipeSection" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"recipeId"}');
CREATE OR REPLACE TRIGGER "RecipeSection_derived_capture_update" AFTER UPDATE ON "RecipeSection" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"recipeId"}');
CREATE OR REPLACE TRIGGER "RecipeSection_derived_capture_delete" AFTER DELETE ON "RecipeSection" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"recipeId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "RecipeSectionIngredient_derived_capture_insert" AFTER INSERT ON "RecipeSectionIngredient" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ingredientId","recipeSectionId"}');
CREATE OR REPLACE TRIGGER "RecipeSectionIngredient_derived_capture_update" AFTER UPDATE ON "RecipeSectionIngredient" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ingredientId","recipeSectionId"}');
CREATE OR REPLACE TRIGGER "RecipeSectionIngredient_derived_capture_delete" AFTER DELETE ON "RecipeSectionIngredient" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ingredientId","recipeSectionId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "RecipeSectionIngredientOption_derived_capture_insert" AFTER INSERT ON "RecipeSectionIngredientOption" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"recipeSectionIngredientId"}');
CREATE OR REPLACE TRIGGER "RecipeSectionIngredientOption_derived_capture_update" AFTER UPDATE ON "RecipeSectionIngredientOption" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"recipeSectionIngredientId"}');
CREATE OR REPLACE TRIGGER "RecipeSectionIngredientOption_derived_capture_delete" AFTER DELETE ON "RecipeSectionIngredientOption" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"recipeSectionIngredientId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Run_derived_capture_insert" AFTER INSERT ON "Run" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"input.sources[*].orderMailId"}');
CREATE OR REPLACE TRIGGER "Run_derived_capture_update" AFTER UPDATE ON "Run" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"input.sources[*].orderMailId"}');
CREATE OR REPLACE TRIGGER "Run_derived_capture_delete" AFTER DELETE ON "Run" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"input.sources[*].orderMailId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "RunOperation_derived_capture_insert" AFTER INSERT ON "RunOperation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"runId"}');
CREATE OR REPLACE TRIGGER "RunOperation_derived_capture_update" AFTER UPDATE ON "RunOperation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"runId"}');
CREATE OR REPLACE TRIGGER "RunOperation_derived_capture_delete" AFTER DELETE ON "RunOperation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"runId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Shipment_derived_capture_insert" AFTER INSERT ON "Shipment" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Shipment_derived_capture_update" AFTER UPDATE ON "Shipment" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Shipment_derived_capture_delete" AFTER DELETE ON "Shipment" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "ShipmentObservation_derived_capture_insert" AFTER INSERT ON "ShipmentObservation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"shipmentId"}');
CREATE OR REPLACE TRIGGER "ShipmentObservation_derived_capture_update" AFTER UPDATE ON "ShipmentObservation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"shipmentId"}');
CREATE OR REPLACE TRIGGER "ShipmentObservation_derived_capture_delete" AFTER DELETE ON "ShipmentObservation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"shipmentId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "SourceTransactionRecord_derived_capture_insert" AFTER INSERT ON "SourceTransactionRecord" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"acceptedTransactionId"}');
CREATE OR REPLACE TRIGGER "SourceTransactionRecord_derived_capture_update" AFTER UPDATE ON "SourceTransactionRecord" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"acceptedTransactionId"}');
CREATE OR REPLACE TRIGGER "SourceTransactionRecord_derived_capture_delete" AFTER DELETE ON "SourceTransactionRecord" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"acceptedTransactionId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "SpendingCategory_derived_capture_insert" AFTER INSERT ON "SpendingCategory" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "SpendingCategory_derived_capture_update" AFTER UPDATE ON "SpendingCategory" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "SpendingCategory_derived_capture_delete" AFTER DELETE ON "SpendingCategory" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Task_derived_capture_insert" AFTER INSERT ON "Task" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentTaskId","projectId","subjectProductId"}');
CREATE OR REPLACE TRIGGER "Task_derived_capture_update" AFTER UPDATE ON "Task" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentTaskId","projectId","subjectProductId"}');
CREATE OR REPLACE TRIGGER "Task_derived_capture_delete" AFTER DELETE ON "Task" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentTaskId","projectId","subjectProductId"}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "TransactionImport_derived_capture_insert" AFTER INSERT ON "TransactionImport" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "TransactionImport_derived_capture_update" AFTER UPDATE ON "TransactionImport" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "TransactionImport_derived_capture_delete" AFTER DELETE ON "TransactionImport" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Vendor_derived_capture_insert" AFTER INSERT ON "Vendor" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Vendor_derived_capture_update" AFTER UPDATE ON "Vendor" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Vendor_derived_capture_delete" AFTER DELETE ON "Vendor" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "VendorAccount_derived_capture_insert" AFTER INSERT ON "VendorAccount" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "VendorAccount_derived_capture_update" AFTER UPDATE ON "VendorAccount" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "VendorAccount_derived_capture_delete" AFTER DELETE ON "VendorAccount" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

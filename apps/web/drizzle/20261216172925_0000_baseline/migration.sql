CREATE TABLE "Cookbook" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"author" text[] DEFAULT '{}'::text[] NOT NULL,
	"subjects" text[] DEFAULT '{}'::text[] NOT NULL,
	"sourceLabel" text NOT NULL,
	"rawJson" jsonb NOT NULL,
	"report" jsonb,
	"productId" uuid,
	"importedAt" timestamp DEFAULT now() NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "Device" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"platform" text NOT NULL,
	"ledgerPartyId" uuid,
	"productId" uuid,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "Device_platform_check" CHECK ("platform" IN ('ios', 'macos'))
);
--> statement-breakpoint
CREATE TABLE "DeviceInstall" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"deviceId" uuid NOT NULL,
	"installationId" text NOT NULL,
	"bundle" text,
	"appVersion" text,
	"osVersion" text,
	"lastSeenAt" timestamp,
	"automaticWork" boolean DEFAULT true NOT NULL,
	"remotePaused" boolean DEFAULT false NOT NULL,
	"appleIntelligenceAvailable" boolean,
	"backgroundAlerts" boolean DEFAULT false NOT NULL,
	"pushRegistration" jsonb,
	"pushLastError" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "DeviceInstall_bundle_check" CHECK ("bundle" IS NULL OR "bundle" IN ('release', 'dev', 'cli', 'simulator', 'e2e'))
);
--> statement-breakpoint
CREATE TABLE "Email" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"provider" text DEFAULT 'gmail' NOT NULL,
	"mailboxId" text NOT NULL,
	"messageId" text NOT NULL,
	"sender" text,
	"subject" text,
	"receivedAt" timestamp,
	"threadId" text,
	"historyId" text,
	"checksum" text NOT NULL,
	"classification" text,
	"classificationVersion" text,
	"classificationStage" text,
	"classificationReason" text,
	"status" text NOT NULL,
	"runId" uuid,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	"orderMailId" uuid,
	"executionPolicy" text,
	"searchOrigin" text,
	"searchExpiresAt" timestamp,
	"contentClearedAt" timestamp,
	"orderKeys" jsonb,
	"trackingKeys" jsonb,
	"structuredSignals" jsonb,
	"mailKeysChecksum" text,
	"importAttempts" jsonb,
	"labelIds" text[],
	CONSTRAINT "Email_executionPolicy_check" CHECK ("executionPolicy" IS NULL OR "executionPolicy" IN ('classification_only', 'import')),
	CONSTRAINT "Email_searchOrigin_check" CHECK ("searchOrigin" IS NULL OR "searchOrigin" IN ('member_search', 'discovery')),
	CONSTRAINT "Email_classification_check" CHECK ("classification" IN ('related', 'unrelated', 'uncertain')),
	CONSTRAINT "Email_classification_stage_check" CHECK ("classificationStage" IS NULL OR "classificationStage" IN ('rule', 'decision', 'model', 'resolution')),
	CONSTRAINT "Email_status_check" CHECK ("status" IN ('pending', 'researching', 'completed', 'unsettled', 'deleted', 'excluded'))
);
--> statement-breakpoint
CREATE TABLE "Expense" (
	"bookingTransactionCode" text,
	"spendingCategoryId" uuid,
	"economicRole" text DEFAULT 'vendor' NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"costMinor" bigint,
	"sourceCurrency" text,
	"sourceCostMinor" bigint,
	"date" date,
	"lineKind" text DEFAULT 'unclassified' NOT NULL,
	"lineBasis" text DEFAULT 'item_line' NOT NULL,
	"costType" text NOT NULL,
	"trade" text,
	"url" text,
	"notes" text,
	"future" boolean DEFAULT false NOT NULL,
	"projectId" uuid,
	"productId" uuid,
	"productQuantity" double precision,
	"purchaseId" uuid,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "Expense_date_cost_check" CHECK ("date" IS NOT NULL OR "costMinor" IS NULL OR "costMinor" = 0),
	CONSTRAINT "Expense_live_charge_assignment_check" CHECK ("deletedAt" IS NOT NULL OR "lineKind" IN ('principal', 'unclassified') OR ("projectId" IS NULL AND "purchaseId" IS NOT NULL)),
	CONSTRAINT "Expense_cost_minor_range_check" CHECK ("costMinor" IS NULL OR abs("costMinor") <= 100000000000000),
	CONSTRAINT "Expense_sourceCurrency_check" CHECK ("sourceCurrency" IS NULL OR ("sourceCurrency" ~ '^[A-Z]{3}$' AND "sourceCurrency" <> 'USD')),
	CONSTRAINT "Expense_sourceCostMinor_check" CHECK ("sourceCostMinor" IS NULL OR ("sourceCurrency" IS NOT NULL AND abs("sourceCostMinor") <= 100000000000000)),
	CONSTRAINT "Expense_productQuantity_check" CHECK ("productQuantity" IS NULL OR ("productId" IS NOT NULL AND ("productQuantity" <> 0 OR ("costMinor" IS NOT NULL AND "costMinor" < 0)))),
	CONSTRAINT "Expense_lineKind_productId_check" CHECK ("lineKind" = 'principal' OR "productId" IS NULL)
);
--> statement-breakpoint
CREATE TABLE "FinancialAccount" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"identity" jsonb NOT NULL,
	"sourceAliases" jsonb DEFAULT '[]' NOT NULL,
	"cardNumbers" jsonb DEFAULT '[]' NOT NULL,
	"providerVendorId" uuid,
	"ledgerPartyId" uuid,
	"primaryCardholderId" uuid,
	"primaryCardholderMode" text DEFAULT 'inherit' NOT NULL,
	"authorizedUsers" jsonb DEFAULT '[]' NOT NULL,
	"fundingPeriods" jsonb DEFAULT '[]' NOT NULL,
	"inventoryOwnerDefaultEnabled" boolean DEFAULT false NOT NULL,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "FinancialAccount_provider_non_cash_check" CHECK ("providerVendorId" IS NULL OR "identity"->>'kind' <> 'cash')
);
--> statement-breakpoint
CREATE TABLE "FinancialTransaction" (
	"bookingDecisionFingerprint" text,
	"bookingExpenseFingerprint" text,
	"bookingCorrectionReceipt" jsonb,
	"spendingCategoryId" uuid,
	"itemizationExpectation" text,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"accountId" uuid NOT NULL,
	"ledgerTransferId" uuid,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"proofTier" text DEFAULT 'proven' NOT NULL,
	"amountMinor" bigint NOT NULL,
	"transactionDate" date,
	"postedDate" date,
	"merchant" text,
	"rawDescription" text,
	"sourceCategory" text,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "FinancialTransaction_amount_minor_range_check" CHECK ("amountMinor" <> 0 AND abs("amountMinor") <= 100000000000000),
	CONSTRAINT "FinancialTransaction_posted_date_check" CHECK ("status" <> 'posted' OR coalesce("transactionDate", "postedDate") IS NOT NULL),
	CONSTRAINT "FinancialTransaction_proofTier_check" CHECK ("proofTier" IN ('member_pinned', 'proven', 'inferred', 'assumed'))
);
--> statement-breakpoint
CREATE TABLE "GardenEntry" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"locationId" uuid NOT NULL,
	"kind" text DEFAULT 'note' NOT NULL,
	"observedOn" date NOT NULL,
	"notes" text,
	"harvestAmount" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "Image" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"key" text NOT NULL,
	"filename" text NOT NULL,
	"size" integer NOT NULL,
	"contentType" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"width" integer,
	"height" integer,
	"perceptualHash" text,
	"sourceFingerprint" jsonb,
	"detectedContentType" text,
	"sha256" text,
	"confirmedDescription" text,
	"descriptionContentHash" text,
	"descriptionConfirmedAt" timestamp,
	"descriptionConfirmationOwner" jsonb,
	"renderStatus" text,
	"storageStatus" text,
	"source" text DEFAULT 'unknown' NOT NULL,
	"sourcePageUrl" text,
	"sourceAssetUrl" text,
	"sourceName" text,
	"useOriginal" boolean DEFAULT false NOT NULL,
	"verifiedAt" timestamp,
	"capturedAt" timestamp,
	"capturedAtOffsetMinutes" integer,
	"captureLocation" jsonb,
	"capturePlaceName" text,
	"captureDeviceLabel" text,
	"capturedByPartyId" uuid,
	"captureAttribution" text DEFAULT 'none' NOT NULL,
	"provenanceEvidence" jsonb,
	"sourceEvidence" jsonb,
	"metadataRevision" integer,
	"embeddedMetadata" jsonb,
	"metadataOutcome" text,
	"metadataError" text,
	"photoVectorHash" text,
	"photoEmbeddedAt" timestamp,
	"photoEmbedFailedAt" timestamp,
	"photoEmbedAttempts" integer DEFAULT 0 NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "Image_status_check" CHECK ("status" IN ('PENDING', 'UPLOADED', 'FAILED')),
	CONSTRAINT "Image_renderStatus_check" CHECK ("renderStatus" IN ('unverified', 'verified', 'failed')),
	CONSTRAINT "Image_storageStatus_check" CHECK ("storageStatus" IN ('unverified', 'available', 'missing', 'metadata_mismatch')),
	CONSTRAINT "Image_metadataOutcome_check" CHECK ("metadataOutcome" IN ('original_missing', 'extraction_failed')),
	CONSTRAINT "Image_perceptualHash_format_check" CHECK ("perceptualHash" IS NULL OR "perceptualHash" ~ '^[0-9a-f]{16}$')
);
--> statement-breakpoint
CREATE TABLE "ImageProcessingJob" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"imageId" uuid NOT NULL,
	"kind" text NOT NULL,
	"state" text NOT NULL,
	"runId" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lastError" text,
	"processorRevision" integer NOT NULL,
	"dispatchedAt" timestamp,
	"completedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	"lane" text NOT NULL,
	"runAt" timestamp DEFAULT now() NOT NULL,
	"leaseUntil" timestamp,
	"failures" integer DEFAULT 0 NOT NULL,
	"waitReason" text,
	"derivativeId" uuid,
	"sourceContentHash" text NOT NULL,
	"submissionId" uuid,
	"attemptId" uuid,
	"askId" uuid,
	"supersededAt" timestamp,
	"runtime" jsonb,
	"result" jsonb,
	CONSTRAINT "ImageProcessingJob_lane_check" CHECK ("lane" IN ('cloud', 'device')),
	CONSTRAINT "ImageProcessingJob_waitReason_check" CHECK ("waitReason" IN ('provider_capacity', 'ai_funding_window', 'device', 'rate_limit')),
	CONSTRAINT "ImageProcessingJob_failures_check" CHECK ("failures" >= 0),
	CONSTRAINT "ImageProcessingJob_kind_check" CHECK ("kind" IN ('subject_lift', 'describe_image', 'identify_image')),
	CONSTRAINT "ImageProcessingJob_state_check" CHECK ("state" IN ('pending', 'waiting_for_device', 'leased', 'ready', 'skipped', 'failed')),
	CONSTRAINT "ImageProcessingJob_attempts_check" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "Ingredient" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"naKinds" text[] DEFAULT '{}'::text[] NOT NULL,
	"usuallyOnHand" boolean DEFAULT false NOT NULL,
	"derivedFromIngredientId" uuid,
	"yieldFactor" double precision,
	"nutritionMode" text,
	"derivedPart" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "Ingredient_derived_transform_check" CHECK (("derivedFromIngredientId" IS NULL AND "yieldFactor" IS NULL AND "nutritionMode" IS NULL AND "derivedPart" IS NULL) OR ("derivedFromIngredientId" IS NOT NULL AND "derivedFromIngredientId" <> "id" AND "yieldFactor" IS NOT NULL AND "yieldFactor" > 0 AND "yieldFactor" < 'Infinity'::double precision AND "nutritionMode" IN ('conserved', 'override') AND ("derivedPart" IS NULL OR "derivedPart" IN ('whole', 'zest', 'juice', 'flesh', 'peel', 'yolk', 'white', 'seed', 'leaf', 'stem', 'skin', 'bone'))))
);
--> statement-breakpoint
CREATE TABLE "InventoryEntry" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"productId" uuid NOT NULL,
	"amountValue" double precision NOT NULL,
	"amountUnit" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	"locationId" uuid NOT NULL,
	"verifiedAt" timestamp,
	"placement" text DEFAULT 'stock' NOT NULL,
	"ownershipMode" text DEFAULT 'inherit' NOT NULL,
	"ownerLedgerPartyId" uuid,
	"sourceExpenseId" uuid,
	"sourcePurchaseId" uuid,
	CONSTRAINT "InventoryEntry_placement_check" CHECK ("placement" IN ('stock', 'installed')),
	CONSTRAINT "InventoryEntry_ownershipMode_check" CHECK ("ownershipMode" IN ('inherit', 'explicit')),
	CONSTRAINT "InventoryEntry_ownership_valid" CHECK ("ownershipMode" = 'explicit' OR "ownerLedgerPartyId" IS NULL)
);
--> statement-breakpoint
CREATE TABLE "LedgerParty" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	"activitySeenAt" timestamp with time zone,
	"userId" text,
	CONSTRAINT "LedgerParty_kind_check" CHECK ("kind" IN ('member', 'guest', 'household')),
	CONSTRAINT "LedgerParty_user_member_check" CHECK ("userId" IS NULL OR "kind" = 'member')
);
--> statement-breakpoint
CREATE TABLE "LedgerTransfer" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"fromPartyId" uuid NOT NULL,
	"toPartyId" uuid NOT NULL,
	"amountMinor" bigint NOT NULL,
	"date" date NOT NULL,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "LedgerTransfer_amount_whole_cent_check" CHECK ("amountMinor" > 0 AND "amountMinor" <= 100000000000000)
);
--> statement-breakpoint
CREATE TABLE "Location" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	"lastBulkInventory" timestamp,
	"parentId" uuid,
	"productId" uuid,
	"type" text NOT NULL,
	"notes" text
);
--> statement-breakpoint
CREATE TABLE "Meal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"date" date NOT NULL,
	"name" text,
	"sortOrder" integer,
	"mealType" text,
	"mealKind" text DEFAULT 'cooked' NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "Plant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"gardenGuideKey" text,
	"verdict" text,
	"ingredientId" uuid,
	"latinName" text,
	"breeding" text,
	"daysFromSowMin" integer,
	"daysFromSowMax" integer,
	"daysFromTransplantMin" integer,
	"daysFromTransplantMax" integer,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "Planting" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"plantId" uuid NOT NULL,
	"outcome" text,
	"sourceProductId" uuid,
	"locationId" uuid,
	"taskId" uuid,
	"status" text DEFAULT 'planned' NOT NULL,
	"quantity" text,
	"notes" text,
	"plannedWindow" text,
	"sowedOn" date,
	"plannedTransplantOn" date,
	"transplantedOn" date,
	"finishedOn" date,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "Product" (
	"acquisitionOrigin" text DEFAULT 'unknown' NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"brandId" uuid,
	"fdc_id" integer,
	"model" text,
	"sizeSystem" text,
	"size" text,
	"color" text,
	"fit" text,
	"materialComposition" text,
	"careInstructions" text,
	"season" text,
	"tareGrams" real,
	"usableCapacityMl" real,
	"expectedQuantity" integer,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	"ingredientId" uuid,
	"growsPlantId" uuid,
	"categoryId" uuid,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"price" real,
	"usdaUnavailable" boolean,
	"stockTracked" boolean,
	"kind" text,
	"packageForm" text,
	"commodity" boolean DEFAULT false NOT NULL,
	"labelNutrition" jsonb,
	CONSTRAINT "Product_kind_check" CHECK ("kind" IS NULL OR "kind" IN ('consumable', 'durable')),
	CONSTRAINT "Product_packageForm_check" CHECK ("packageForm" IS NULL OR "packageForm" IN ('can', 'bottle', 'jar', 'bag', 'box', 'carton', 'pouch', 'tub', 'pack', 'jug', 'tin', 'tube', 'tray', 'roll', 'bar', 'sleeve', 'bunch', 'head', 'loaf', 'stick', 'packet', 'container'))
);
--> statement-breakpoint
CREATE TABLE "ProductCategory" (
	"emoji" text,
	"spendingCategoryMode" text DEFAULT 'inherit' NOT NULL,
	"spendingCategoryId" uuid,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"description" text,
	"parentId" uuid,
	"sortOrder" integer DEFAULT 0 NOT NULL,
	"feature" text,
	"stockTracked" boolean,
	"commodity" boolean,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "ProductCategory_spendingCategoryMode_check" CHECK ("spendingCategoryMode" IN ('inherit', 'mapped', 'blocked')),
	CONSTRAINT "ProductCategory_spending_mapping_check" CHECK (("spendingCategoryMode" = 'mapped') = ("spendingCategoryId" IS NOT NULL)),
	CONSTRAINT "ProductCategory_sortOrder_check" CHECK ("sortOrder" >= 0),
	CONSTRAINT "ProductCategory_feature_check" CHECK ("feature" IS NULL OR "feature" IN ('food', 'books', 'music', 'tools', 'tool-consumables', 'tool-accessories', 'storage', 'hardware', 'electronics', 'software', 'services', 'household', 'supplies', 'apparel', 'planting'))
);
--> statement-breakpoint
CREATE TABLE "Project" (
	"emoji" text,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'planning' NOT NULL,
	"kind" text,
	"locations" text[] DEFAULT '{}'::text[] NOT NULL,
	"locationsMode" text DEFAULT 'inherit' NOT NULL,
	"assigneeId" uuid,
	"assigneeMode" text DEFAULT 'inherit' NOT NULL,
	"defaultTrade" text,
	"costEstimate" double precision,
	"costEstimateUpper" double precision,
	"estimateMode" text DEFAULT 'included' NOT NULL,
	"parentProjectId" uuid,
	"startDate" date,
	"endDate" date,
	"notes" text,
	"portfolioUrl" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "Project_estimateMode_check" CHECK ("estimateMode" IN ('included', 'extra')),
	CONSTRAINT "Project_costEstimateUpper_check" CHECK ("costEstimateUpper" IS NULL OR ("costEstimate" IS NOT NULL AND "costEstimateUpper" >= "costEstimate"))
);
--> statement-breakpoint
CREATE TABLE "Purchase" (
	"spendingCategoryId" uuid,
	"spendingCategoryOrigin" text DEFAULT 'legacy' NOT NULL,
	"lifecycleDisposition" text DEFAULT 'active' NOT NULL,
	"itemizationExpectation" text,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"vendorId" uuid NOT NULL,
	"vendorAccountId" uuid,
	"purchaserOverrideId" uuid,
	"defaultProjectId" uuid,
	"defaultTrade" text,
	"orderId" text,
	"displayLabel" text,
	"date" date,
	"statedTotalMinor" bigint,
	"sourceCurrency" text,
	"sourceStatedTotalMinor" bigint,
	"fxStatus" text,
	"fxRate" double precision,
	"fxRateDate" text,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	"runId" uuid,
	CONSTRAINT "Purchase_spendingCategoryOrigin_check" CHECK ("spendingCategoryOrigin" IN ('legacy', 'manual', 'source')),
	CONSTRAINT "Purchase_lifecycleDisposition_check" CHECK ("lifecycleDisposition" IN ('active', 'cancelled', 'refunded')),
	CONSTRAINT "Purchase_statedTotal_minor_range_check" CHECK ("statedTotalMinor" IS NULL OR abs("statedTotalMinor") <= 100000000000000),
	CONSTRAINT "Purchase_sourceCurrency_check" CHECK ("sourceCurrency" IS NULL OR ("sourceCurrency" ~ '^[A-Z]{3}$' AND "sourceCurrency" <> 'USD')),
	CONSTRAINT "Purchase_sourceStatedTotalMinor_check" CHECK ("sourceStatedTotalMinor" IS NULL OR ("sourceCurrency" IS NOT NULL AND abs("sourceStatedTotalMinor") <= 100000000000000)),
	CONSTRAINT "Purchase_fxStatus_check" CHECK ("fxStatus" IS NULL OR ("sourceCurrency" IS NOT NULL AND "fxStatus" IN ('estimated', 'settled', 'manual'))),
	CONSTRAINT "Purchase_fxRate_check" CHECK ("fxRate" IS NULL OR ("sourceCurrency" IS NOT NULL AND "fxRate" > 0 AND "fxRate" < 1000000)),
	CONSTRAINT "Purchase_fxRateDate_check" CHECK ("fxRateDate" IS NULL OR "sourceCurrency" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "Recipe" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	"sourceType" text,
	"sourceUrl" text,
	"sourceLabel" text,
	"cookbookId" uuid,
	"cookbookSourceRecipeId" text,
	"cookbookExtractionRevision" text,
	"forkedFromRecipeId" uuid,
	"defaultSubstituteIngredientId" uuid,
	"isStaple" boolean DEFAULT false NOT NULL,
	"yield" jsonb,
	"servings" integer,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"notes" text,
	"totals" jsonb,
	"totalsComputedAt" timestamp,
	"totalsPublishedAt" timestamp,
	"activeMinutes" integer,
	"totalMinutes" integer,
	"meta" jsonb,
	CONSTRAINT "Recipe_sourceType_check" CHECK ("sourceType" IS NULL OR "sourceType" IN ('Book', 'Website', 'Other'))
);
--> statement-breakpoint
CREATE TABLE "Run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"ledgerPartyId" uuid,
	"actorName" text NOT NULL,
	"vendorAccountId" uuid,
	"vendorId" uuid,
	"purpose" text DEFAULT 'account_sync' NOT NULL,
	"trigger" text NOT NULL,
	"cause" text,
	"attempt" integer,
	"parentRunId" uuid,
	"status" text DEFAULT 'running' NOT NULL,
	"coordinatorModel" text DEFAULT 'gpt-6-sol' NOT NULL,
	"skillRevision" text DEFAULT 'purchase-import@1' NOT NULL,
	"runtimeRevision" text DEFAULT 'pi-durable@1' NOT NULL,
	"decisionRevision" integer DEFAULT 1 NOT NULL,
	"startedAt" timestamp DEFAULT now() NOT NULL,
	"endedAt" timestamp,
	"retiredAt" timestamp,
	"retirementReason" text,
	"ordersSeen" integer DEFAULT 0 NOT NULL,
	"imported" integer DEFAULT 0 NOT NULL,
	"updated" integer DEFAULT 0 NOT NULL,
	"skipped" integer DEFAULT 0 NOT NULL,
	"routine" boolean DEFAULT false NOT NULL,
	"auditedAt" timestamp,
	"failureCode" text,
	"notes" text,
	"dispatchError" text,
	"coordinatorStartedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	"actorUserId" text NOT NULL,
	"actorEmail" text NOT NULL,
	"actorLedgerPartyShortcode" text,
	"actorLedgerPartyName" text,
	"actorLedgerPartyKind" text,
	"predecessorRunId" uuid,
	"dispatchEventId" text,
	"agentSessionId" text,
	"channel" text DEFAULT 'web' NOT NULL,
	"oauthClientId" text,
	"deviceId" uuid,
	"clientKey" text,
	"input" jsonb,
	"liveProgress" jsonb,
	"progressHistory" jsonb,
	"progressEventIds" jsonb,
	"heartbeatAt" timestamp,
	"progress" jsonb,
	CONSTRAINT "Run_trigger_check" CHECK ("trigger" IN ('foreground', 'discovery', 'manual', 'backfill', 'scheduled', 'ephemeral')),
	CONSTRAINT "Run_import_party_check" CHECK ("purpose" NOT IN ('account_sync', 'mail_import', 'purchase_validation', 'product_enrichment', 'photo_inventory', 'purchase_repair', 'mail_discovery') OR ("ledgerPartyId" IS NOT NULL AND "actorLedgerPartyShortcode" IS NOT NULL)),
	CONSTRAINT "Run_channel_check" CHECK ("channel" IN ('web', 'api', 'mcp', 'caldav', 'system')),
	CONSTRAINT "Run_status_check" CHECK ("status" IN ('running', 'paused', 'paused_auth', 'paused_offline', 'needs_review', 'completed', 'cancelled', 'failed', 'dispatch_failed')),
	CONSTRAINT "Run_purpose_check" CHECK ("purpose" IN ('shop_sync', 'account_sync', 'mail_import', 'purchase_validation', 'product_enrichment', 'agent_work', 'member_session', 'photo_inventory', 'purchase_repair', 'ai_suggest', 'ai_refresh', 'background', 'file_import', 'mail_search', 'mail_discovery', 'mail_reclassify', 'connection_discovery', 'maintenance', 'derived_refresh', 'sweep')),
	CONSTRAINT "Run_cause_check" CHECK ("cause" IN ('member_request', 'scheduled', 'source_discovered', 'import_completed', 'evidence_changed', 'retry')),
	CONSTRAINT "Run_attempt_positive" CHECK ("attempt" IS NULL OR "attempt" > 0),
	CONSTRAINT "Run_photo_inventory_no_vendor_check" CHECK ("purpose" <> 'photo_inventory' OR "vendorAccountId" IS NULL)
);
--> statement-breakpoint
CREATE TABLE "Shipment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"purchaseId" uuid,
	"orderId" text,
	"purchaseAssociationReviewed" boolean DEFAULT false NOT NULL,
	"carrierId" uuid,
	"trackingNumber" text,
	"extraTrackingNumbers" jsonb DEFAULT '[]' NOT NULL,
	"purpose" text DEFAULT 'unknown' NOT NULL,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "Shipment_purpose_check" CHECK ("purpose" IN ('incoming', 'outgoing', 'return', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "ShopOrder" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"linkedPurchaseId" uuid,
	"vendorId" uuid,
	"shopOrderId" text NOT NULL,
	"source" text NOT NULL,
	"displayName" text NOT NULL,
	"sellerName" text,
	"sellerDomain" text,
	"myshopifyDomain" text,
	"shopifyShopId" text,
	"shopifyOrderId" text,
	"orderStatusToken" text,
	"placedAt" timestamp,
	"status" text,
	"deliveryStatus" text,
	"paymentStatus" text,
	"currency" text,
	"totalMinor" bigint,
	"lineSumMinor" bigint,
	"unitemizedDeltaMinor" bigint,
	"financialChecksum" text,
	"rawPayload" jsonb NOT NULL,
	"firstSeenAt" timestamp DEFAULT now() NOT NULL,
	"lastSyncedAt" timestamp DEFAULT now() NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "ShopOrder_source_check" CHECK ("source" IN ('shopify','email','shipment'))
);
--> statement-breakpoint
CREATE TABLE "SourceTransactionRecord" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"eventId" uuid NOT NULL,
	"factFingerprint" text NOT NULL,
	"batchId" uuid NOT NULL,
	"source" text NOT NULL,
	"rowPosition" integer,
	"providerTransactionId" text,
	"providerAccountId" text,
	"providerData" jsonb,
	"accountDescriptor" text NOT NULL,
	"statementDate" date NOT NULL,
	"amountMinor" bigint NOT NULL,
	"providerAmountMinor" bigint NOT NULL,
	"merchant" text,
	"rawDescription" text NOT NULL,
	"sourceCategory" text,
	"providerStatus" text,
	"providerNotes" text,
	"identityKind" text,
	"identityScope" text,
	"providerIdentity" text,
	"physicalImportId" uuid,
	"physicalPosition" integer,
	"currentObservationId" uuid,
	"accountId" uuid,
	"disposition" text DEFAULT 'open' NOT NULL,
	"dispositionReason" text,
	"dispositionNote" text,
	"supersededByEventId" uuid,
	"replacementObservationId" uuid,
	"withdrawnAt" timestamp,
	"withdrawalImportId" uuid,
	"lastObservedAt" timestamp DEFAULT now() NOT NULL,
	"acceptedTransactionId" uuid,
	"reviewState" text DEFAULT 'ready' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"identityProof" jsonb,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	"retiredAt" timestamp,
	CONSTRAINT "SourceTransactionRecord_id_event_key" UNIQUE("id","eventId"),
	CONSTRAINT "SourceTransactionRecord_position_check" CHECK ("rowPosition" IS NULL OR "rowPosition" > 0),
	CONSTRAINT "SourceTransactionRecord_source_slug_check" CHECK ("source" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND "source" = lower(trim("source"))),
	CONSTRAINT "SourceTransactionRecord_amount_range_check" CHECK (abs("amountMinor") <= 100000000000000),
	CONSTRAINT "SourceTransactionRecord_providerAmount_range_check" CHECK (abs("providerAmountMinor") <= 100000000000000),
	CONSTRAINT "SourceTransactionRecord_providerStatus_check" CHECK ("providerStatus" IS NULL OR "providerStatus" IN ('posted', 'pending')),
	CONSTRAINT "SourceTransactionRecord_identityKind_check" CHECK ("identityKind" IS NULL OR "identityKind" IN ('legacy', 'provider', 'positioned', 'reviewed')),
	CONSTRAINT "SourceTransactionRecord_reviewState_check" CHECK ("reviewState" IN ('ready', 'identity_conflict', 'judgment_conflict', 'ownership_conflict', 'revision_order_unknown', 'reappeared')),
	CONSTRAINT "SourceTransactionRecord_disposition_check" CHECK ("disposition" IN ('open', 'ignored')),
	CONSTRAINT "SourceTransactionRecord_dispositionReason_check" CHECK ("dispositionReason" IS NULL OR "dispositionReason" IN ('not_modeled', 'not_a_purchase', 'duplicate_of_other_source', 'pre_cubby', 'other')),
	CONSTRAINT "SourceTransactionRecord_identity_check" CHECK ((("id" = "eventId" OR "retiredAt" IS NOT NULL) AND "identityScope" IS NOT NULL AND (("identityKind" = 'provider' AND "providerIdentity" IS NOT NULL AND "physicalImportId" IS NULL AND "physicalPosition" IS NULL) OR ("identityKind" = 'positioned' AND "providerIdentity" IS NULL AND "physicalImportId" IS NOT NULL AND "physicalPosition" > 0) OR ("identityKind" IN ('reviewed', 'legacy') AND "providerIdentity" IS NULL AND "physicalImportId" IS NULL AND "physicalPosition" IS NULL))) OR ("id" <> "eventId" AND "retiredAt" IS NULL AND "identityKind" IS NULL AND "identityScope" IS NULL AND "providerIdentity" IS NULL AND "physicalImportId" IS NULL AND "physicalPosition" IS NULL AND "currentObservationId" IS NULL AND "accountId" IS NULL AND "acceptedTransactionId" IS NULL AND "supersededByEventId" IS NULL AND "replacementObservationId" IS NULL AND "withdrawnAt" IS NULL AND "withdrawalImportId" IS NULL)),
	CONSTRAINT "SourceTransactionRecord_version_check" CHECK ("version" > 0),
	CONSTRAINT "SourceTransactionRecord_supersession_check" CHECK ("supersededByEventId" IS NULL OR "supersededByEventId" <> "id"),
	CONSTRAINT "SourceTransactionRecord_disposition_state_check" CHECK (("disposition" = 'open' AND "dispositionReason" IS NULL AND "dispositionNote" IS NULL) OR ("disposition" = 'ignored' AND "dispositionReason" IS NOT NULL AND "dispositionNote" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "SpendingCategory" (
	"emoji" text,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"parentId" uuid,
	"itemizationExpectation" text DEFAULT 'unknown' NOT NULL,
	"productExpectation" text DEFAULT 'unknown' NOT NULL,
	"stockTracked" boolean,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "SpendingCategory_itemizationExpectation_check" CHECK ("itemizationExpectation" IN ('unknown', 'required', 'not_expected')),
	CONSTRAINT "SpendingCategory_productExpectation_check" CHECK ("productExpectation" IN ('unknown', 'required', 'not_expected', 'not_allowed'))
);
--> statement-breakpoint
CREATE TABLE "Task" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'not_started' NOT NULL,
	"projectId" uuid,
	"projectMode" text DEFAULT 'inherit' NOT NULL,
	"assigneeId" uuid,
	"assigneeMode" text DEFAULT 'inherit' NOT NULL,
	"subjectProductId" uuid,
	"subjectProductMode" text DEFAULT 'inherit' NOT NULL,
	"parentTaskId" uuid,
	"dueDate" date,
	"dueEndDate" date,
	"completedOn" date,
	"trade" text,
	"sortOrder" double precision,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "TransactionImport" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"source" text NOT NULL,
	"label" text NOT NULL,
	"fingerprint" text NOT NULL,
	"dateKind" text DEFAULT 'unknown' NOT NULL,
	"rowCountDeclared" integer,
	"observedAt" timestamp DEFAULT now() NOT NULL,
	"coverage" jsonb,
	"completedAt" timestamp,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "TransactionImport_source_slug_check" CHECK ("source" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND "source" = lower(trim("source"))),
	CONSTRAINT "TransactionImport_dateKind_check" CHECK ("dateKind" IN ('posted', 'transaction', 'unknown')),
	CONSTRAINT "TransactionImport_rowCountDeclared_check" CHECK ("rowCountDeclared" IS NULL OR "rowCountDeclared" >= 0)
);
--> statement-breakpoint
CREATE TABLE "Vendor" (
	"systemKey" text,
	"spendingProfile" text DEFAULT 'unspecified' NOT NULL,
	"defaultSpendingCategoryId" uuid,
	"itemizationExpectation" text,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"website" text,
	"kind" text DEFAULT 'business' NOT NULL,
	"orderUrlTemplate" text,
	"orderEvidence" text,
	"orderEmailSenders" text[] DEFAULT '{}'::text[] NOT NULL,
	"orderEmailSenderPolicies" jsonb DEFAULT '{}' NOT NULL,
	"browserDomains" text[] DEFAULT '{}'::text[] NOT NULL,
	"agentHints" jsonb DEFAULT '{"ordersListUrl":null,"pagination":null,"orderLinkPattern":null,"notes":[]}' NOT NULL,
	"returnWindowDays" integer,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "Vendor_spendingProfile_check" CHECK ("spendingProfile" IN ('unspecified', 'mixed_retail', 'food_retail', 'restaurant', 'coffee_shop', 'single_category')),
	CONSTRAINT "Vendor_kind_check" CHECK ("kind" IN ('business', 'individual')),
	CONSTRAINT "Vendor_orderEvidence_check" CHECK ("orderEvidence" IS NULL OR "orderEvidence" IN ('online_account', 'receipt_only', 'not_expected')),
	CONSTRAINT "Vendor_returnWindowDays_check" CHECK ("returnWindowDays" IS NULL OR "returnWindowDays" >= 0)
);
--> statement-breakpoint
CREATE TABLE "VendorAccount" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"vendorId" uuid NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"inventoryOwnerDefaultEnabled" boolean DEFAULT false NOT NULL,
	"standingMailPurchaser" boolean DEFAULT false NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "account" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "AiAnalysis" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"entityKind" text NOT NULL,
	"entityId" uuid,
	"feature" text NOT NULL,
	"provider" text,
	"resultSchemaRevision" integer,
	"runtime" jsonb,
	"model" text NOT NULL,
	"promptVersion" text NOT NULL,
	"inputFingerprint" text NOT NULL,
	"result" jsonb NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "AiAnalysis_entityKind_check" CHECK ("entityKind" IN ('image', 'location', 'product', 'recipe', 'run', 'global')),
	CONSTRAINT "AiAnalysis_global_check" CHECK (("entityKind" = 'global') = ("entityId" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "Answer" (
	"inputHash" text PRIMARY KEY,
	"feature" text NOT NULL,
	"producer" text NOT NULL,
	"promptVersion" text NOT NULL,
	"output" jsonb NOT NULL,
	"model" text,
	"tier" text,
	"costMicros" bigint,
	"raw" text,
	"askId" uuid,
	"claimToken" uuid,
	"executor" text,
	"runId" uuid,
	"requestIdentity" text,
	"outputRevision" text,
	"field" text,
	"revision" jsonb,
	"recordKey" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "Answer_producer_check" CHECK ("producer" IN ('model', 'embedding', 'image', 'source')),
	CONSTRAINT "Answer_raw_size_check" CHECK ("raw" IS NULL OR octet_length("raw") <= 262144)
);
--> statement-breakpoint
CREATE TABLE "apikey" (
	"id" text PRIMARY KEY,
	"name" text,
	"start" text,
	"prefix" text,
	"key" text NOT NULL,
	"reference_id" text NOT NULL,
	"config_id" text DEFAULT 'default' NOT NULL,
	"refill_interval" integer,
	"refill_amount" integer,
	"last_refill_at" timestamp,
	"enabled" boolean DEFAULT true,
	"rate_limit_enabled" boolean DEFAULT true,
	"rate_limit_time_window" integer DEFAULT 86400000,
	"rate_limit_max" integer DEFAULT 10,
	"request_count" integer DEFAULT 0,
	"remaining" integer,
	"last_request" timestamp,
	"expires_at" timestamp,
	"created_at" timestamp NOT NULL,
	"updated_at" timestamp NOT NULL,
	"permissions" text,
	"metadata" text
);
--> statement-breakpoint
CREATE TABLE "AppSettings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"metadata" jsonb,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "AuditLog" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"entityId" uuid NOT NULL,
	"entityKind" text NOT NULL,
	"action" text NOT NULL,
	"changes" jsonb,
	"userId" text NOT NULL,
	"channel" text DEFAULT 'web' NOT NULL,
	"oauthClientId" text,
	"deviceId" uuid,
	"runId" uuid,
	"provenance" jsonb,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "AuditLog_channel_check" CHECK ("channel" IN ('web', 'api', 'mcp', 'caldav', 'system'))
);
--> statement-breakpoint
CREATE TABLE "BrowserAgentCommand" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"userId" text NOT NULL,
	"generation" text NOT NULL,
	"piTaskId" text NOT NULL,
	"kind" text NOT NULL,
	"url" text NOT NULL,
	"expectedHost" text NOT NULL,
	"sectionHint" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"targetGrantId" uuid,
	"claimedByGrantId" uuid,
	"claimToken" uuid,
	"claimExpiresAt" timestamp,
	"expiresAt" timestamp NOT NULL,
	"observation" jsonb,
	"errorCode" text,
	"errorMessage" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"completedAt" timestamp,
	CONSTRAINT "BrowserAgentCommand_kind_check" CHECK ("kind" IN ('read', 'reread', 'follow')),
	CONSTRAINT "BrowserAgentCommand_status_check" CHECK ("status" IN ('pending', 'claimed', 'completed', 'failed', 'expired', 'cancelled')),
	CONSTRAINT "BrowserAgentCommand_url_check" CHECK ("url" LIKE 'https://%')
);
--> statement-breakpoint
CREATE TABLE "BrowserCompanionGrant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"userId" text NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"installationId" uuid,
	"deviceLabel" text NOT NULL,
	"extensionVersion" text,
	"grantedOrigins" jsonb DEFAULT '[]' NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"revokedAt" timestamp,
	"lastSeenAt" timestamp,
	"lastCaptureAt" timestamp,
	"captureCount" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "BrowserCompanionGrant_grantedOrigins_check" CHECK (jsonb_typeof("grantedOrigins") = 'array')
);
--> statement-breakpoint
CREATE TABLE "BrowserMediaReservation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"imageId" uuid NOT NULL,
	"userId" text NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"grantId" uuid NOT NULL,
	"contentType" text NOT NULL,
	"byteLength" integer NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"consumedAt" timestamp,
	CONSTRAINT "BrowserMediaReservation_contentType_check" CHECK ("contentType" IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
	CONSTRAINT "BrowserMediaReservation_byteLength_check" CHECK ("byteLength" BETWEEN 1 AND 26214400)
);
--> statement-breakpoint
CREATE TABLE "BrowserOrderLocator" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ledgerPartyId" uuid NOT NULL,
	"vendorId" uuid NOT NULL,
	"orderKey" text NOT NULL,
	"orderId" text,
	"purchaseId" uuid,
	"detailUrl" text,
	"verifiedAt" timestamp,
	"receiptFingerprint" text,
	"fingerprintedAt" timestamp,
	"lineLinkProposals" jsonb DEFAULT '[]' NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "BrowserOrderLocator_orderKey_check" CHECK ("orderKey" ~ '^(order|page):.+'),
	CONSTRAINT "BrowserOrderLocator_lineLinkProposals_check" CHECK (jsonb_typeof("lineLinkProposals") = 'array'),
	CONSTRAINT "BrowserOrderLocator_detailUrl_check" CHECK ("detailUrl" IS NULL OR ("detailUrl" LIKE 'https://%' AND "verifiedAt" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "BrowserProductEvidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ledgerPartyId" uuid NOT NULL,
	"vendorId" uuid NOT NULL,
	"productId" uuid NOT NULL,
	"url" text NOT NULL,
	"sku" text,
	"observedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "BrowserProductEvidence_url_check" CHECK ("url" LIKE 'https://%')
);
--> statement-breakpoint
CREATE TABLE "BrowserRepairProposal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid NOT NULL,
	"purchaseId" uuid,
	"vendorAccountId" uuid,
	"productId" uuid,
	"ledgerPartyId" uuid NOT NULL,
	"userId" text NOT NULL,
	"generation" text NOT NULL,
	"piTaskId" text NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"proposal" jsonb NOT NULL,
	"proposalHash" text NOT NULL,
	"approvalHash" text,
	"approvedActionIds" jsonb,
	"decisionNote" text,
	"applyOperationId" text,
	"applyResult" jsonb,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"decidedAt" timestamp,
	"appliedAt" timestamp,
	CONSTRAINT "BrowserRepairProposal_target_check" CHECK ("purchaseId" IS NOT NULL OR "vendorAccountId" IS NOT NULL OR "productId" IS NOT NULL),
	CONSTRAINT "BrowserRepairProposal_status_check" CHECK ("status" IN ('proposed', 'approved', 'rejected', 'applied', 'partially_applied', 'failed', 'findings_only', 'reverted', 'expired')),
	CONSTRAINT "BrowserRepairProposal_proposalHash_check" CHECK ("proposalHash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "BrowserRepairProposal_approvalHash_check" CHECK ("approvalHash" IS NULL OR "approvalHash" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "BrowserRunScreenshot" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"userId" text NOT NULL,
	"imageShortcode" text NOT NULL,
	"storageKey" text NOT NULL,
	"contentType" text NOT NULL,
	"pageUrl" text NOT NULL,
	"title" text NOT NULL,
	"note" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "BrowserRunScreenshot_pageUrl_check" CHECK ("pageUrl" LIKE 'https://%')
);
--> statement-breakpoint
CREATE TABLE "DataException" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"entityId" uuid NOT NULL,
	"entityKind" text NOT NULL,
	"check" text NOT NULL,
	"reason" text NOT NULL,
	"note" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "Decision" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"channel" text NOT NULL,
	"subject" text NOT NULL,
	"slot" text NOT NULL,
	"field" text,
	"kind" text NOT NULL,
	"value" jsonb,
	"other" text,
	"actorKind" text NOT NULL,
	"actorId" text,
	"proposalHash" text,
	"at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "Decision_retired_link_shape_check" CHECK ("subject" NOT LIKE 'connection/%'
        AND NOT ("subject" LIKE 'emailEvent:%' AND "field" = 'purchaseId')
        AND NOT ("subject" LIKE 'email:%' AND "field" = 'purchaseId')
        AND ("field" NOT LIKE 'link:%' OR split_part("field", ':', 3) <> '')),
	CONSTRAINT "Decision_channel_check" CHECK ("channel" IN ('assignment', 'veto', 'identity', 'rejection')),
	CONSTRAINT "Decision_kind_check" CHECK ("kind" IN ('set', 'none', 'release', 'veto', 'same', 'distinct', 'reject')),
	CONSTRAINT "Decision_actorKind_check" CHECK ("actorKind" IN ('member', 'agent', 'system'))
);
--> statement-breakpoint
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
CREATE TABLE "EntityAttachment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"entityId" uuid NOT NULL,
	"entityKind" text NOT NULL,
	"imageId" uuid NOT NULL,
	"role" text DEFAULT 'attachment' NOT NULL,
	"sortOrder" integer DEFAULT 0 NOT NULL,
	"purpose" text,
	"documentKind" text,
	"idempotencyKey" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "EntityAttachment_role_check" CHECK ("role" IN ('attachment', 'cover', 'logo')),
	CONSTRAINT "EntityAttachment_purpose_check" CHECK ("purpose" IS NULL OR "purpose" IN ('item', 'label')),
	CONSTRAINT "EntityAttachment_purpose_kind_check" CHECK (("purpose" IS NOT NULL) = ("entityKind" = 'product')),
	CONSTRAINT "EntityAttachment_documentKind_kind_check" CHECK ("documentKind" IS NULL OR "entityKind" = 'purchase')
);
--> statement-breakpoint
CREATE TABLE "EntityExternalId" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"entityId" uuid NOT NULL,
	"entityKind" text NOT NULL,
	"source" text NOT NULL,
	"kind" text NOT NULL,
	"externalId" text NOT NULL,
	"url" text,
	"isPrimary" boolean,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "EntityExternalId_kind_check" CHECK (("entityKind", "kind") IN (('product', 'asin'), ('product', 'retailer_sku'), ('product', 'internet_number'), ('product', 'item_number'), ('product', 'catalog_number'), ('product', 'manufacturer_part'), ('product', 'gtin_14'), ('purchase', 'platform_order_id'), ('purchase', 'order_status_token'), ('purchase', 'invoice_number'), ('vendor', 'shopify_domain'), ('vendor', 'shopify_shop_id'), ('vendor', 'platform_shop_id'), ('project', 'folder'))),
	CONSTRAINT "EntityExternalId_primary_check" CHECK (CASE WHEN "kind" IN ('asin', 'retailer_sku', 'internet_number', 'item_number', 'catalog_number', 'manufacturer_part', 'gtin_14', 'folder') THEN "isPrimary" IS NOT NULL ELSE "isPrimary" IS NULL END),
	CONSTRAINT "EntityExternalId_gtin_check" CHECK ("kind" <> 'gtin_14' OR "externalId" ~ '^[0-9]{14}$')
);
--> statement-breakpoint
CREATE TABLE "Entity" (
	"id" uuid PRIMARY KEY,
	"kind" text NOT NULL,
	"shortcode" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	"mergedIntoId" uuid,
	CONSTRAINT "Entity_id_shortcode_key" UNIQUE("id","shortcode"),
	CONSTRAINT "Entity_id_kind_key" UNIQUE("id","kind"),
	CONSTRAINT "Entity_kind_check" CHECK ("kind" IN ('product', 'recipe', 'ingredient', 'cookbook', 'location', 'inventory', 'meal', 'ledgerParty', 'ledgerTransfer', 'project', 'task', 'vendor', 'purchase', 'financialAccount', 'financialTransaction', 'expense', 'image', 'planting', 'gardenEntry', 'vendorAccount', 'productCategory', 'run', 'device', 'deviceInstall', 'plant', 'spendingCategory', 'email', 'imageJob', 'sourceTransactionRecord', 'transactionImport', 'shipment', 'shopOrder')),
	CONSTRAINT "Entity_shortcode_prefix_check" CHECK ("shortcode" IS NULL OR CASE "kind" WHEN 'product' THEN "shortcode" LIKE 'PRD-%' WHEN 'recipe' THEN "shortcode" LIKE 'RCP-%' WHEN 'ingredient' THEN "shortcode" LIKE 'ING-%' WHEN 'cookbook' THEN "shortcode" LIKE 'CKB-%' WHEN 'location' THEN "shortcode" LIKE 'LOC-%' WHEN 'inventory' THEN "shortcode" LIKE 'INV-%' WHEN 'meal' THEN "shortcode" LIKE 'MEL-%' WHEN 'ledgerParty' THEN "shortcode" LIKE 'LPY-%' WHEN 'ledgerTransfer' THEN "shortcode" LIKE 'LTR-%' WHEN 'project' THEN "shortcode" LIKE 'PRJ-%' WHEN 'task' THEN "shortcode" LIKE 'TSK-%' WHEN 'vendor' THEN "shortcode" LIKE 'VEN-%' WHEN 'purchase' THEN "shortcode" LIKE 'PUR-%' WHEN 'financialAccount' THEN "shortcode" LIKE 'FAC-%' WHEN 'financialTransaction' THEN "shortcode" LIKE 'FTX-%' WHEN 'expense' THEN "shortcode" LIKE 'EXP-%' WHEN 'image' THEN "shortcode" LIKE 'IMG-%' WHEN 'planting' THEN "shortcode" LIKE 'PLT-%' WHEN 'gardenEntry' THEN "shortcode" LIKE 'GDE-%' WHEN 'vendorAccount' THEN "shortcode" LIKE 'VACCT-%' WHEN 'productCategory' THEN "shortcode" LIKE 'CAT-%' WHEN 'run' THEN "shortcode" LIKE 'RUN-%' WHEN 'device' THEN "shortcode" LIKE 'DEV-%' WHEN 'deviceInstall' THEN "shortcode" LIKE 'DVI-%' WHEN 'plant' THEN "shortcode" LIKE 'PLANT-%' WHEN 'spendingCategory' THEN "shortcode" LIKE 'SPC-%' WHEN 'email' THEN "shortcode" LIKE 'EML-%' WHEN 'imageJob' THEN "shortcode" LIKE 'IPR-%' WHEN 'sourceTransactionRecord' THEN "shortcode" LIKE 'STR-%' WHEN 'transactionImport' THEN "shortcode" LIKE 'TIM-%' WHEN 'shipment' THEN "shortcode" LIKE 'SHIP-%' WHEN 'shopOrder' THEN "shortcode" LIKE 'SHO-%' ELSE false END),
	CONSTRAINT "Entity_merge_not_self_check" CHECK ("mergedIntoId" IS NULL OR "mergedIntoId" <> "id"),
	CONSTRAINT "Entity_merged_is_deleted_check" CHECK ("mergedIntoId" IS NULL OR "deletedAt" IS NOT NULL),
	CONSTRAINT "Entity_live_has_shortcode_check" CHECK ("deletedAt" IS NOT NULL OR "shortcode" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "EntityLink" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"kind" text NOT NULL,
	"fromEntityId" uuid NOT NULL,
	"fromKind" text NOT NULL,
	"toEntityId" uuid NOT NULL,
	"toKind" text NOT NULL,
	"quantity" integer,
	"acquisitionConfirmed" boolean DEFAULT false NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "EntityLink_kind_check" CHECK (("kind", "fromKind", "toKind") IN (('purchaseProduct', 'purchase', 'product'), ('purchasePaymentAccount', 'purchase', 'financialAccount'), ('projectTool', 'project', 'product'), ('gardenEntryPlanting', 'gardenEntry', 'planting'), ('productComponent', 'product', 'product'), ('taskDependency', 'task', 'task'), ('projectDependency', 'project', 'project'))),
	CONSTRAINT "EntityLink_quantity_check" CHECK (CASE WHEN "kind" IN ('productComponent') THEN "quantity" IS NOT NULL AND "quantity" >= 1 ELSE "quantity" IS NULL END),
	CONSTRAINT "EntityLink_acquisition_confirmed_check" CHECK (NOT "acquisitionConfirmed" OR "kind" = 'purchaseProduct'),
	CONSTRAINT "EntityLink_no_self_check" CHECK ("kind" NOT IN ('productComponent', 'taskDependency', 'projectDependency') OR "fromEntityId" <> "toEntityId")
);
--> statement-breakpoint
CREATE TABLE "ExternalSource" (
	"slug" text PRIMARY KEY,
	"label" text NOT NULL,
	"vendorId" uuid,
	"issuer" boolean DEFAULT false NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ExternalSource_slug_check" CHECK ("slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
);
--> statement-breakpoint
CREATE TABLE "GoogleCalendarEvent" (
	"sourceId" uuid,
	"generation" bigint,
	"remoteEventId" text,
	"iCalUid" text,
	"etag" text,
	"remoteUpdatedAt" timestamp with time zone,
	"status" text NOT NULL,
	"eventType" text DEFAULT 'default' NOT NULL,
	"selfResponseStatus" text,
	"summary" text,
	"location" text,
	"htmlLink" text,
	"allDay" boolean,
	"startDate" text,
	"endDateExclusive" text,
	"startAt" timestamp with time zone,
	"endAt" timestamp with time zone,
	"startTimeZone" text,
	"endTimeZone" text,
	"recurrence" jsonb,
	"recurringEventId" text,
	"originalStartDate" text,
	"originalStartAt" timestamp with time zone,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "GoogleCalendarEvent_pkey" PRIMARY KEY("sourceId","generation","remoteEventId")
);
--> statement-breakpoint
CREATE TABLE "GoogleCalendarOccurrence" (
	"sourceId" uuid,
	"generation" bigint,
	"occurrenceId" text,
	"masterRemoteEventId" text NOT NULL,
	"remoteEventId" text NOT NULL,
	"iCalUid" text,
	"originalStartKey" text NOT NULL,
	"summary" text NOT NULL,
	"location" text,
	"htmlLink" text,
	"eventType" text DEFAULT 'default' NOT NULL,
	"allDay" boolean NOT NULL,
	"recurring" boolean NOT NULL,
	"startDate" text NOT NULL,
	"endDateExclusive" text NOT NULL,
	"startAt" timestamp with time zone,
	"endAt" timestamp with time zone,
	"timeZone" text,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "GoogleCalendarOccurrence_pkey" PRIMARY KEY("sourceId","generation","occurrenceId")
);
--> statement-breakpoint
CREATE TABLE "GoogleCalendarSource" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"accountId" text,
	"remoteCalendarId" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"backgroundColor" text NOT NULL,
	"timeZone" text,
	"accessRole" text,
	"primary" boolean DEFAULT false NOT NULL,
	"isCubbySubscription" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"memberId" uuid,
	"unavailableAt" timestamp with time zone,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "GoogleCalendarSync" (
	"sourceId" uuid PRIMARY KEY,
	"syncToken" text,
	"activeGeneration" bigint DEFAULT 1 NOT NULL,
	"pendingGeneration" bigint,
	"pageToken" text,
	"mode" text DEFAULT 'idle' NOT NULL,
	"queryVersion" integer DEFAULT 1 NOT NULL,
	"leaseId" uuid,
	"leaseUntil" timestamp with time zone,
	"lastAttemptAt" timestamp with time zone,
	"lastSuccessAt" timestamp with time zone,
	"nextAttemptAt" timestamp with time zone,
	"failureCount" integer DEFAULT 0 NOT NULL,
	"lastErrorCode" text,
	"lastErrorMessage" text,
	"lastErrorAt" timestamp with time zone,
	"revision" bigint DEFAULT 0 NOT NULL,
	"materializedStartDate" text,
	"materializedEndDateExclusive" text,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "GoogleCalendarSyncReceipt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"accountId" text,
	"sourceId" uuid,
	"trigger" text NOT NULL,
	"status" text NOT NULL,
	"eventsUpserted" integer DEFAULT 0 NOT NULL,
	"eventsDeleted" integer DEFAULT 0 NOT NULL,
	"durationMs" integer DEFAULT 0 NOT NULL,
	"errorCode" text,
	"errorMessage" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ImageEvidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"entityId" uuid NOT NULL,
	"entityKind" text NOT NULL,
	"inputHash" text NOT NULL UNIQUE,
	"kind" text NOT NULL,
	"value" jsonb NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jwks" (
	"id" text PRIMARY KEY,
	"public_key" text NOT NULL,
	"private_key" text NOT NULL,
	"created_at" timestamp NOT NULL,
	"expires_at" timestamp,
	"alg" text,
	"crv" text
);
--> statement-breakpoint
CREATE TABLE "LedgerSourceClaim" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"expenseId" uuid,
	"ledgerTransferId" uuid,
	"source" text NOT NULL,
	"sourceKey" text NOT NULL,
	"sourceKeyVersion" integer NOT NULL,
	"normalizedEvidence" jsonb NOT NULL,
	"targetAmountMinor" bigint NOT NULL,
	"reconciliationDecision" text NOT NULL,
	"reconciliationNote" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "LedgerSourceClaim_owner_check" CHECK (("expenseId" IS NOT NULL) <> ("ledgerTransferId" IS NOT NULL)),
	CONSTRAINT "LedgerSourceClaim_sourceKeyVersion_check" CHECK ("sourceKeyVersion" > 0),
	CONSTRAINT "LedgerSourceClaim_source_check" CHECK ("source" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND "source" = lower(trim("source"))),
	CONSTRAINT "LedgerSourceClaim_reconciliation_check" CHECK (abs("targetAmountMinor") <= 100000000000000
          AND coalesce(jsonb_typeof("normalizedEvidence"->'amount') = 'number', false)
          AND ("normalizedEvidence"->>'amount')::numeric * 100 = trunc(("normalizedEvidence"->>'amount')::numeric * 100)
          AND abs(("normalizedEvidence"->>'amount')::numeric * 100) <= 100000000000000
          AND (("reconciliationDecision" = 'amounts_match'
            AND "reconciliationNote" IS NULL
            AND ("normalizedEvidence"->>'amount')::numeric * 100 = "targetAmountMinor")
          OR ("reconciliationDecision" = 'accept_target_amount'
            AND length(trim("reconciliationNote")) > 0
            AND ("normalizedEvidence"->>'amount')::numeric * 100 <> "targetAmountMinor")))
);
--> statement-breakpoint
CREATE TABLE "MailHandlingReceipt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid NOT NULL,
	"emailId" uuid NOT NULL,
	"key" text NOT NULL CONSTRAINT "MailHandlingReceipt_key_key" UNIQUE,
	"receipt" jsonb NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "MemberBrowserCompanionSettings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"userId" text NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"deniedDomains" jsonb DEFAULT '[]' NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "MemberBrowserCompanionSettings_domains_check" CHECK (jsonb_typeof("deniedDomains") = 'array')
);
--> statement-breakpoint
CREATE TABLE "MessageIntakeReceipt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"externalKey" text NOT NULL,
	"userId" text NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"channel" text NOT NULL,
	"sender" text NOT NULL,
	"receivedAt" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"domain" text,
	"parserStage" text,
	"entityRefsJson" jsonb DEFAULT '[]' NOT NULL,
	"summary" text,
	"pendingContent" text,
	"retainedSnippet" text,
	"error" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"completedAt" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "NeedsYouQuestion" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"dedupeKey" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"urgency" text DEFAULT 'missing_fact' NOT NULL,
	"clusterKey" text NOT NULL,
	"prompt" text NOT NULL,
	"primaryEntity" text NOT NULL,
	"primaryEntityId" uuid NOT NULL,
	"primaryShortcode" text NOT NULL,
	"secondaryEntity" text,
	"secondaryEntityId" uuid,
	"secondaryShortcode" text,
	"memberPartyId" uuid,
	"actions" jsonb NOT NULL,
	"metadata" jsonb,
	"answeredActionId" text,
	"answeredByUserId" text,
	"answeredAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "NeedsYouQuestion_kind_check" CHECK ("kind" IN ('unmapped_account', 'duplicate_or_conflict', 'ambiguous_purchaser', 'triage_decision', 'world_anomaly')),
	CONSTRAINT "NeedsYouQuestion_status_check" CHECK ("status" IN ('open', 'answered', 'dismissed')),
	CONSTRAINT "NeedsYouQuestion_urgency_check" CHECK ("urgency" IN ('alert', 'missing_fact')),
	CONSTRAINT "NeedsYouQuestion_secondary_pair_check" CHECK (("kind" <> 'duplicate_or_conflict') OR ("secondaryEntity" IS NOT NULL AND "secondaryEntityId" IS NOT NULL AND "secondaryShortcode" IS NOT NULL) OR ("secondaryEntity" IS NULL AND "secondaryEntityId" IS NULL AND "secondaryShortcode" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "oauth_access_token" (
	"id" text PRIMARY KEY,
	"token" text CONSTRAINT "oauth_access_token_token_unique" UNIQUE,
	"client_id" text NOT NULL,
	"session_id" text,
	"user_id" text,
	"reference_id" text,
	"authorization_code_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"refresh_id" text,
	"expires_at" timestamp,
	"created_at" timestamp,
	"revoked" timestamp,
	"confirmation" jsonb,
	"scopes" text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_client" (
	"id" text PRIMARY KEY,
	"client_id" text NOT NULL CONSTRAINT "oauth_client_client_id_unique" UNIQUE,
	"client_secret" text,
	"client_discovery_id" text,
	"disabled" boolean DEFAULT false,
	"skip_consent" boolean,
	"enable_end_session" boolean,
	"subject_type" text,
	"scopes" text[],
	"client_credentials_scopes" text[] DEFAULT '{}'::text[],
	"user_id" text,
	"created_at" timestamp,
	"updated_at" timestamp,
	"name" text,
	"uri" text,
	"icon" text,
	"contacts" text[],
	"tos" text,
	"policy" text,
	"software_id" text,
	"software_version" text,
	"software_statement" text,
	"redirect_uris" text[] NOT NULL,
	"post_logout_redirect_uris" text[],
	"backchannel_logout_uri" text,
	"backchannel_logout_session_required" boolean,
	"token_endpoint_auth_method" text,
	"grant_types" text[],
	"response_types" text[],
	"application_type" text,
	"jwks" text,
	"jwks_uri" text,
	"dpop_bound_access_tokens" boolean DEFAULT false,
	"require_pkce" boolean,
	"reference_id" text,
	"metadata" jsonb
);
--> statement-breakpoint
CREATE TABLE "oauth_client_assertion" (
	"id" text PRIMARY KEY,
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_client_resource" (
	"id" text PRIMARY KEY,
	"client_id" text NOT NULL,
	"resource_id" text NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "oauth_consent" (
	"id" text PRIMARY KEY,
	"client_id" text NOT NULL,
	"user_id" text,
	"reference_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"scopes" text[] NOT NULL,
	"created_at" timestamp,
	"updated_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "oauth_refresh_token" (
	"id" text PRIMARY KEY,
	"token" text NOT NULL CONSTRAINT "oauth_refresh_token_token_unique" UNIQUE,
	"client_id" text NOT NULL,
	"session_id" text,
	"user_id" text NOT NULL,
	"reference_id" text,
	"authorization_code_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"expires_at" timestamp,
	"created_at" timestamp,
	"revoked" timestamp,
	"rotated_at" timestamp,
	"rotation_replay_response" text,
	"rotation_replay_expires_at" timestamp,
	"auth_time" timestamp,
	"confirmation" jsonb,
	"scopes" text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_resource" (
	"id" text PRIMARY KEY,
	"identifier" text NOT NULL CONSTRAINT "oauth_resource_identifier_unique" UNIQUE,
	"name" text NOT NULL,
	"access_token_ttl" integer,
	"refresh_token_ttl" integer,
	"signing_algorithm" text,
	"signing_key_id" text,
	"allowed_scopes" text[],
	"custom_claims" jsonb,
	"dpop_bound_access_tokens_required" boolean DEFAULT false,
	"disabled" boolean DEFAULT false,
	"created_at" timestamp,
	"updated_at" timestamp,
	"policy_version" integer DEFAULT 1,
	"metadata" jsonb
);
--> statement-breakpoint
CREATE TABLE "ParcelSyncReceipt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid,
	"ledgerPartyId" uuid NOT NULL,
	"mode" text NOT NULL,
	"deliveriesSeen" integer NOT NULL,
	"registeredCount" integer NOT NULL,
	"updatedShipments" integer NOT NULL,
	"standaloneShipments" integer NOT NULL,
	"upstream429Count" integer NOT NULL,
	"localDeferralCount" integer NOT NULL,
	"capWarning" boolean DEFAULT false NOT NULL,
	"error" text,
	"warning" text,
	"completedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "passkey" (
	"id" text PRIMARY KEY,
	"name" text,
	"public_key" text NOT NULL,
	"user_id" text NOT NULL,
	"credential_id" text NOT NULL,
	"counter" integer NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"created_at" timestamp DEFAULT now(),
	"aaguid" text
);
--> statement-breakpoint
CREATE TABLE "PhotoInventoryEvidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"locationId" uuid NOT NULL,
	"runId" uuid,
	"fingerprint" text NOT NULL CONSTRAINT "PhotoInventoryEvidence_fingerprint_key" UNIQUE,
	"sourceSnapshot" jsonb NOT NULL,
	"result" jsonb NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "PublicManualPickup" (
	"runId" uuid PRIMARY KEY,
	"userId" text NOT NULL,
	"productId" uuid NOT NULL,
	"brand" text NOT NULL,
	"model" text NOT NULL,
	"productUpdatedAt" timestamp NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"claim" uuid,
	"expiresAt" timestamp with time zone,
	"evidenceUrl" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "PublicManualPickup_status_check" CHECK ("status" IN ('pending', 'candidate', 'manual')),
	CONSTRAINT "PublicManualPickup_lease_check" CHECK (("claim" IS NULL AND "expiresAt" IS NULL) OR
    ("claim" IS NOT NULL AND "expiresAt" IS NOT NULL AND "status" = 'pending')),
	CONSTRAINT "PublicManualPickup_evidence_check" CHECK (("status" = 'candidate') = ("evidenceUrl" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "PublicManualPickupGrant" (
	"userId" text PRIMARY KEY,
	"runner" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "QualitySnapshot" (
	"entityId" uuid PRIMARY KEY,
	"kind" text NOT NULL,
	"rulesVersion" integer NOT NULL,
	"checks" jsonb NOT NULL,
	"computedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "QualitySnapshotCohort" (
	"cohortDate" text,
	"entityType" text,
	"checkKey" text,
	"satisfiedCount" integer NOT NULL,
	"openCount" integer NOT NULL,
	"exceptedCount" integer NOT NULL,
	"unassessedCount" integer NOT NULL,
	"ruleVersion" text NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "QualitySnapshotCohort_pkey" PRIMARY KEY("cohortDate","entityType","checkKey")
);
--> statement-breakpoint
CREATE TABLE "SearchDocument" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"entityId" uuid NOT NULL,
	"entityKind" text NOT NULL,
	"title" text NOT NULL,
	"subtitle" text,
	"typeHint" text,
	"aliases" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"keywords" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"body" text NOT NULL,
	"imageText" text DEFAULT '' NOT NULL,
	"normalizedText" text NOT NULL,
	"searchVector" tsvector NOT NULL,
	"groupProductId" uuid,
	"groupRole" text,
	"emoji" text,
	"coverImageKey" text,
	"facts" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"fieldFacts" jsonb,
	"placementSummary" jsonb,
	"sourceHash" text NOT NULL,
	"embeddingTextHash" text,
	"embeddedTextHash" text,
	"embeddedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY,
	"expires_at" timestamp NOT NULL,
	"token" text NOT NULL CONSTRAINT "session_token_unique" UNIQUE,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ShopSyncWindowReceipt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid,
	"ledgerPartyId" uuid NOT NULL,
	"mode" text NOT NULL,
	"windowFrom" timestamp with time zone NOT NULL,
	"windowTo" timestamp with time zone NOT NULL,
	"nativeOrders" integer NOT NULL,
	"emailOrders" integer NOT NULL,
	"standaloneShipments" integer NOT NULL,
	"linkedPurchases" integer NOT NULL,
	"pagesFetched" integer NOT NULL,
	"upstream429Count" integer NOT NULL,
	"localDeferralCount" integer NOT NULL,
	"completedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "StandingRule" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"domain" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"source" text DEFAULT 'member' NOT NULL,
	"priority" integer DEFAULT 100 NOT NULL,
	"label" text NOT NULL,
	"match" jsonb NOT NULL,
	"outcome" jsonb NOT NULL,
	"confidence" double precision,
	"hitCount" integer DEFAULT 0 NOT NULL,
	"lastMatchedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "StandingRule_domain_check" CHECK ("domain" IN ('finance', 'email', 'purchase')),
	CONSTRAINT "StandingRule_status_check" CHECK ("status" IN ('proposed', 'active', 'disabled')),
	CONSTRAINT "StandingRule_source_check" CHECK ("source" IN ('member', 'ai')),
	CONSTRAINT "StandingRule_confidence_check" CHECK ("confidence" IS NULL OR ("confidence" >= 0 AND "confidence" <= 1))
);
--> statement-breakpoint
CREATE TABLE "UpcLookupCache" (
	"upc" text PRIMARY KEY,
	"name" text,
	"manufacturer" text,
	"brand" text,
	"category" text,
	"description" text,
	"priceDollars" double precision,
	"imageUrl" text,
	"source" text DEFAULT 'upcitemdb' NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"fetchedAt" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"email" text NOT NULL CONSTRAINT "user_email_unique" UNIQUE,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "AiUsage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"feature" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"operation" text NOT NULL,
	"runId" uuid,
	"jobKind" text,
	"jobId" text,
	"inputTokens" integer,
	"outputTokens" integer,
	"cacheReadTokens" integer,
	"cacheWriteTokens" integer,
	"attempt" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'succeeded' NOT NULL,
	"gatewayLogId" text,
	"failure" text,
	"standardCost" double precision,
	"chargedCost" double precision,
	"costEvidence" jsonb,
	"durationMs" integer NOT NULL,
	"cacheStatus" text,
	"applicationCacheStatus" text,
	"transport" text DEFAULT 'unknown' NOT NULL,
	"entityId" uuid,
	"entityKind" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "AiUsage_transport_check" CHECK ("transport" IN ('gateway', 'chatgpt', 'direct', 'cache', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "AiUsageDailyRollup" (
	"day" text,
	"feature" text,
	"provider" text,
	"model" text,
	"operation" text,
	"jobKind" text DEFAULT '',
	"cacheStatus" text DEFAULT '',
	"applicationCacheStatus" text DEFAULT '',
	"transport" text,
	"inputTokens" bigint DEFAULT 0 NOT NULL,
	"outputTokens" bigint DEFAULT 0 NOT NULL,
	"cacheReadTokens" bigint DEFAULT 0 NOT NULL,
	"cacheWriteTokens" bigint DEFAULT 0 NOT NULL,
	"standardCost" double precision DEFAULT 0 NOT NULL,
	"chargedCost" double precision DEFAULT 0 NOT NULL,
	"standardUnpricedCount" integer DEFAULT 0 NOT NULL,
	"chargedUnpricedCount" integer DEFAULT 0 NOT NULL,
	"savings" double precision DEFAULT 0 NOT NULL,
	"comparedCalls" integer DEFAULT 0 NOT NULL,
	"callCount" integer DEFAULT 0 NOT NULL,
	"failedWithoutUsageCount" integer DEFAULT 0 NOT NULL,
	"billingReasons" jsonb DEFAULT '[]' NOT NULL,
	"splitInput" double precision DEFAULT 0 NOT NULL,
	"splitCacheWrite" double precision DEFAULT 0 NOT NULL,
	"splitCacheRead" double precision DEFAULT 0 NOT NULL,
	"splitOutput" double precision DEFAULT 0 NOT NULL,
	"unsplitCost" double precision DEFAULT 0 NOT NULL,
	"unsplitCount" integer DEFAULT 0 NOT NULL,
	"savedPlan" double precision DEFAULT 0 NOT NULL,
	"savedSubscriberCredit" double precision DEFAULT 0 NOT NULL,
	"savedCache" double precision DEFAULT 0 NOT NULL,
	"savedDiscount" double precision DEFAULT 0 NOT NULL,
	"durationMs" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "AiUsageDailyRollup_pkey" PRIMARY KEY("day","feature","provider","model","operation","jobKind","cacheStatus","applicationCacheStatus","transport"),
	CONSTRAINT "AiUsageDailyRollup_transport_check" CHECK ("transport" IN ('gateway', 'chatgpt', 'direct', 'cache', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "CoachingCheckIn" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"programId" uuid,
	"checkInDate" text NOT NULL,
	"windowFrom" text NOT NULL,
	"windowTo" text NOT NULL,
	"algorithmVersion" text NOT NULL,
	"status" text NOT NULL,
	"proposal" jsonb NOT NULL,
	"acceptedTargetKcal" integer,
	"acceptedMacroTargets" jsonb,
	"editedReason" text,
	"decidedByUserId" text,
	"decidedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "CoachingCheckIn_status_check" CHECK ("status" IN ('proposed', 'accepted', 'edited', 'skipped', 'held')),
	CONSTRAINT "CoachingCheckIn_window_check" CHECK ("windowFrom" <= "windowTo")
);
--> statement-breakpoint
CREATE TABLE "CoachingDailyState" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"date" text NOT NULL,
	"algorithmVersion" text NOT NULL,
	"scaleWeightKg" double precision,
	"weightSource" text,
	"trendWeightKg" double precision,
	"weightVelocityKgPerWeek" double precision,
	"intakeKcal" double precision,
	"intakeProteinG" double precision,
	"intakeCarbsG" double precision,
	"intakeFatG" double precision,
	"intakeFiberG" double precision,
	"intakeSource" text,
	"dayCompleteness" text NOT NULL,
	"completenessSource" text NOT NULL,
	"hasEstimates" boolean DEFAULT false NOT NULL,
	"expenditureKcal" double precision,
	"expenditureUncertaintyKcal" double precision,
	"isHeld" boolean DEFAULT false NOT NULL,
	"holdReason" text,
	"confidence" text NOT NULL,
	"inputFingerprint" text NOT NULL,
	"computedAt" timestamp DEFAULT now() NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "CoachingDailyState_weightSource_check" CHECK ("weightSource" IS NULL OR "weightSource" IN ('health_archive', 'historical_import')),
	CONSTRAINT "CoachingDailyState_intakeSource_check" CHECK ("intakeSource" IS NULL OR "intakeSource" IN ('cubby_diary', 'historical_import', 'fasting')),
	CONSTRAINT "CoachingDailyState_dayCompleteness_check" CHECK ("dayCompleteness" IN ('complete', 'partial', 'uncertain', 'fasting', 'untracked')),
	CONSTRAINT "CoachingDailyState_completenessSource_check" CHECK ("completenessSource" IN ('inferred', 'member_review', 'historical_import')),
	CONSTRAINT "CoachingDailyState_holdReason_check" CHECK ("holdReason" IS NULL OR "holdReason" IN ('insufficient_history', 'sparse_intake', 'sparse_weight', 'excessive_partial_days', 'manual_mode')),
	CONSTRAINT "CoachingDailyState_confidence_check" CHECK ("confidence" IN ('none', 'low', 'medium', 'high'))
);
--> statement-breakpoint
CREATE TABLE "CoachingDayReview" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"date" text NOT NULL,
	"completeness" text NOT NULL,
	"note" text,
	"reviewedByUserId" text NOT NULL,
	"reviewedAt" timestamp DEFAULT now() NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "CoachingDayReview_completeness_check" CHECK ("completeness" IN ('complete', 'partial', 'fasting', 'untracked'))
);
--> statement-breakpoint
CREATE TABLE "CoachingDiaryDay" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"date" text NOT NULL,
	"stamp" text NOT NULL,
	"payload" jsonb,
	"settlesAt" timestamp,
	"expiresAt" timestamp NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "CoachingHistoryBatch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"batchKey" text NOT NULL,
	"source" text NOT NULL,
	"requestHash" text NOT NULL,
	"affectedFrom" text,
	"affectedTo" text,
	"counts" jsonb NOT NULL,
	"recomputedDays" integer DEFAULT 0 NOT NULL,
	"actorUserId" text NOT NULL,
	"oauthClientId" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "CoachingHistoryRecord" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"recordKind" text NOT NULL,
	"date" text NOT NULL,
	"source" text NOT NULL,
	"externalKey" text NOT NULL,
	"sourcePrecedenceRank" integer DEFAULT 100 NOT NULL,
	"payload" jsonb NOT NULL,
	"payloadHash" text NOT NULL,
	"provenanceNote" text,
	"batchKey" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"tombstoneReason" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "CoachingHistoryRecord_recordKind_check" CHECK ("recordKind" IN ('daily_intake', 'food_entry', 'body_measurement', 'target_snapshot', 'trend_benchmark', 'expenditure_benchmark')),
	CONSTRAINT "CoachingHistoryRecord_revision_check" CHECK ("revision" > 0),
	CONSTRAINT "CoachingHistoryRecord_precedence_check" CHECK ("sourcePrecedenceRank" >= 1 AND "sourcePrecedenceRank" <= 1000),
	CONSTRAINT "CoachingHistoryRecord_source_check" CHECK ("source" ~ '^[a-z0-9]+([_-][a-z0-9]+)*$')
);
--> statement-breakpoint
CREATE TABLE "CoachingProgram" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"memberId" uuid NOT NULL,
	"effectiveFrom" text NOT NULL,
	"effectiveTo" text,
	"goalKind" text NOT NULL,
	"targetWeightKg" double precision,
	"weeklyRatePct" double precision DEFAULT 0 NOT NULL,
	"initialExpenditureKcal" double precision,
	"calorieFloorKcal" integer DEFAULT 1200 NOT NULL,
	"proteinTargetMode" text DEFAULT 'g_per_kg' NOT NULL,
	"proteinTargetValue" double precision NOT NULL,
	"fatSharePct" double precision DEFAULT 28 NOT NULL,
	"dayDistribution" jsonb NOT NULL,
	"checkInWeekday" integer DEFAULT 1 NOT NULL,
	"coachingMode" text DEFAULT 'adaptive' NOT NULL,
	"cutoverDate" text,
	"sourcePrecedence" jsonb NOT NULL,
	"activeTargetKcal" integer,
	"activeMacroTargets" jsonb,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "CoachingProgram_goalKind_check" CHECK ("goalKind" IN ('lose', 'maintain', 'gain')),
	CONSTRAINT "CoachingProgram_proteinTargetMode_check" CHECK ("proteinTargetMode" IN ('g_per_kg', 'fixed_grams')),
	CONSTRAINT "CoachingProgram_coachingMode_check" CHECK ("coachingMode" IN ('adaptive', 'manual')),
	CONSTRAINT "CoachingProgram_calorieFloor_check" CHECK ("calorieFloorKcal" >= 1200 AND "calorieFloorKcal" <= 4000),
	CONSTRAINT "CoachingProgram_checkInWeekday_check" CHECK ("checkInWeekday" >= 0 AND "checkInWeekday" <= 6),
	CONSTRAINT "CoachingProgram_rate_check" CHECK (("goalKind" = 'maintain' AND "weeklyRatePct" = 0)
        OR ("goalKind" = 'lose' AND "weeklyRatePct" > 0 AND "weeklyRatePct" <= 1.5)
        OR ("goalKind" = 'gain' AND "weeklyRatePct" > 0 AND "weeklyRatePct" <= 1.0)),
	CONSTRAINT "CoachingProgram_effectiveRange_check" CHECK ("effectiveTo" IS NULL OR "effectiveTo" >= "effectiveFrom")
);
--> statement-breakpoint
CREATE TABLE "HealthClientGrant" (
	"memberId" uuid,
	"client" text,
	"read" boolean NOT NULL,
	"history" boolean NOT NULL,
	CONSTRAINT "HealthClientGrant_pkey" PRIMARY KEY("memberId","client")
);
--> statement-breakpoint
CREATE TABLE "HealthConnection" (
	"memberId" uuid,
	"installId" uuid NOT NULL,
	"userId" text NOT NULL,
	"generation" uuid,
	"types" text[] NOT NULL,
	"checks" jsonb,
	"run" jsonb,
	"reportedAt" timestamp,
	"connectedAt" timestamp DEFAULT now() NOT NULL,
	"revokedAt" timestamp,
	CONSTRAINT "HealthConnection_pkey" PRIMARY KEY("memberId","generation")
);
--> statement-breakpoint
CREATE TABLE "HealthCoverage" (
	"memberId" uuid,
	"type" text,
	"count" integer DEFAULT 0 NOT NULL,
	"checkedAt" timestamp NOT NULL,
	"complete" boolean NOT NULL,
	CONSTRAINT "HealthCoverage_pkey" PRIMARY KEY("memberId","type")
);
--> statement-breakpoint
CREATE TABLE "HealthOrigin" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "HealthOrigin_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"streamId" integer NOT NULL,
	"hash" text NOT NULL,
	"source" text NOT NULL,
	"unit" text,
	"envelope" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "HealthReading" (
	"uuid" uuid,
	"start" timestamp,
	"end" timestamp,
	"value" double precision,
	"streamId" integer,
	"originId" integer,
	"parts" smallint DEFAULT 0 NOT NULL,
	"flags" smallint DEFAULT 0 NOT NULL,
	"label" text,
	"extra" text,
	CONSTRAINT "HealthReading_pkey" PRIMARY KEY("streamId","uuid")
);
--> statement-breakpoint
CREATE TABLE "HealthReadingPart" (
	"streamId" integer,
	"uuid" uuid,
	"index" smallint,
	"data" text NOT NULL,
	CONSTRAINT "HealthReadingPart_pkey" PRIMARY KEY("streamId","uuid","index")
);
--> statement-breakpoint
CREATE TABLE "HealthStream" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "HealthStream_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"memberId" uuid NOT NULL,
	"type" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "DeviceMachineKey" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"deviceId" uuid NOT NULL,
	"machineKey" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ExchangeRate" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"rateDate" text NOT NULL,
	"baseCurrency" text NOT NULL,
	"quoteCurrency" text NOT NULL,
	"rate" double precision NOT NULL,
	"source" text NOT NULL,
	"fetchedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ExchangeRate_currency_check" CHECK ("baseCurrency" ~ '^[A-Z]{3}$' AND "quoteCurrency" ~ '^[A-Z]{3}$' AND "baseCurrency" <> "quoteCurrency"),
	CONSTRAINT "ExchangeRate_rate_check" CHECK ("rate" > 0 AND "rate" < 1000000)
);
--> statement-breakpoint
CREATE TABLE "ExpenseAttribution" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"expenseId" uuid NOT NULL,
	"role" text NOT NULL,
	"ledgerPartyId" uuid,
	"weight" bigint NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "ExpenseAttribution_role_check" CHECK ("role" IN ('beneficiary', 'funder')),
	CONSTRAINT "ExpenseAttribution_weight_check" CHECK ("weight" > 0 AND "weight" <= 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE "FinancialEvidenceAlias" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"source" text NOT NULL,
	"kind" text NOT NULL,
	"value" text NOT NULL,
	"observationId" uuid,
	"eventId" uuid,
	"historicalTransactionId" uuid,
	"provenanceKey" text NOT NULL,
	"provenance" jsonb NOT NULL,
	"scopeEvidence" jsonb NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "FinancialTransactionAllocation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"transactionId" uuid NOT NULL,
	"purchaseId" uuid NOT NULL,
	"amountMinor" bigint NOT NULL,
	"confirmsMerchant" boolean DEFAULT false NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "FinancialTransactionAllocation_amount_minor_range_check" CHECK ("amountMinor" <> 0 AND abs("amountMinor") <= 100000000000000)
);
--> statement-breakpoint
CREATE TABLE "TransactionImportRecord" (
	"importId" uuid NOT NULL,
	"statementRowId" uuid NOT NULL,
	"rowPosition" integer,
	"requestFingerprint" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "TransactionImportRecord_position_check" CHECK ("rowPosition" IS NULL OR "rowPosition" > 0)
);
--> statement-breakpoint
CREATE TABLE "MealFoodEntry" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"mealId" uuid NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"sourceKind" text NOT NULL,
	"ingredientId" uuid,
	"productId" uuid,
	"amountValue" double precision,
	"amountUnit" text,
	"name" text,
	"nutrients" jsonb,
	"isEstimate" boolean DEFAULT false NOT NULL,
	"evidence" jsonb,
	"intakeIntent" text,
	"intakeUpdatedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "MealFoodEntry_amount_check" CHECK (
  ("amountValue" IS NULL AND "amountUnit" IS NULL) OR (
    "amountValue" IS NOT NULL AND "amountUnit" IS NOT NULL
    AND "amountValue" > 0 AND "amountValue" < 'Infinity'::double precision
    AND length(trim("amountUnit")) > 0 AND "amountUnit" = trim("amountUnit")
  )
),
	CONSTRAINT "MealFoodEntry_source_check" CHECK (("sourceKind" = 'ingredient' AND "ingredientId" IS NOT NULL AND "productId" IS NULL AND "amountValue" IS NOT NULL AND "name" IS NULL AND "nutrients" IS NULL) OR ("sourceKind" = 'product' AND "ingredientId" IS NULL AND "productId" IS NOT NULL AND "amountValue" IS NOT NULL AND "name" IS NULL AND "nutrients" IS NULL) OR ("sourceKind" = 'manual' AND "ingredientId" IS NULL AND "productId" IS NULL AND length(trim("name")) > 0 AND "name" IS NOT NULL AND "nutrients" IS NOT NULL AND jsonb_typeof("nutrients") = 'object' AND "nutrients" <> '{}'::jsonb)),
	CONSTRAINT "MealFoodEntry_evidence_check" CHECK ("evidence" IS NULL OR (jsonb_typeof("evidence") = 'object' AND "evidence" <> '{}'::jsonb)),
	CONSTRAINT "MealFoodEntry_intakeIntent_check" CHECK ("intakeIntent" IS NULL OR "intakeIntent" IN ('logged', 'planned', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "MealRecipe" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"mealId" uuid NOT NULL,
	"recipeId" uuid NOT NULL,
	"scale" real DEFAULT 1 NOT NULL,
	"sortOrder" integer,
	"estimatedYieldGrams" integer,
	"actualYieldGrams" integer,
	"yieldDetails" jsonb,
	"cookNote" text,
	"sharedGrams" integer DEFAULT 0 NOT NULL,
	"closedAt" timestamp,
	"decisions" jsonb,
	"decisionTotals" jsonb,
	"decisionTotalsComputedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "MealRecipe_estimatedYieldGrams_check" CHECK ("estimatedYieldGrams" IS NULL OR "estimatedYieldGrams" > 0),
	CONSTRAINT "MealRecipe_actualYieldGrams_check" CHECK ("actualYieldGrams" IS NULL OR "actualYieldGrams" > 0),
	CONSTRAINT "MealRecipe_sharedGrams_check" CHECK ("sharedGrams" >= 0)
);
--> statement-breakpoint
CREATE TABLE "MealRecipePortion" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"mealRecipeId" uuid NOT NULL,
	"mealId" uuid NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"amountValue" double precision NOT NULL,
	"amountUnit" text NOT NULL,
	"confirmedAt" timestamp,
	"intakeIntent" text,
	"intakeUpdatedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "MealRecipePortion_amount_check" CHECK (
  ("amountValue" IS NULL AND "amountUnit" IS NULL) OR (
    "amountValue" IS NOT NULL AND "amountUnit" IS NOT NULL
    AND "amountValue" > 0 AND "amountValue" < 'Infinity'::double precision
    AND length(trim("amountUnit")) > 0 AND "amountUnit" = trim("amountUnit")
  )
),
	CONSTRAINT "MealRecipePortion_intakeIntent_check" CHECK ("intakeIntent" IS NULL OR "intakeIntent" IN ('logged', 'planned', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "ProductConversionCoverage" (
	"productId" uuid PRIMARY KEY,
	"coverageTier" text NOT NULL,
	"coveredKinds" text[] DEFAULT '{}'::text[] NOT NULL,
	"applicableKinds" text[] DEFAULT '{}'::text[] NOT NULL,
	"islandCount" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"engineVersion" text NOT NULL,
	"computedAt" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ProductUnitMapping" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"productId" uuid NOT NULL,
	"aValue" double precision NOT NULL,
	"aUnit" text NOT NULL,
	"bValue" double precision NOT NULL,
	"bUnit" text NOT NULL,
	"source" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "RecipeSection" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"recipeId" uuid NOT NULL,
	"name" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	"instructions" jsonb DEFAULT '[]' NOT NULL,
	"sortOrder" integer
);
--> statement-breakpoint
CREATE TABLE "RecipeSectionIngredient" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"recipeSectionId" uuid NOT NULL,
	"ingredientId" uuid,
	"subRecipeId" uuid,
	"amounts" jsonb DEFAULT '[]' NOT NULL,
	"rawLine" text,
	"modifier" text,
	"parserVersion" text,
	"optional" boolean DEFAULT false NOT NULL,
	"usage" text,
	"form" text,
	"densityQualifier" text,
	"itemsRelation" text,
	"quantity" jsonb,
	"parseQuality" jsonb,
	"retainedFraction" double precision,
	"sortOrder" integer,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "RecipeSectionIngredient_retainedFraction_check" CHECK ("retainedFraction" IS NULL OR ("retainedFraction" > 0 AND "retainedFraction" <= 1)),
	CONSTRAINT "RecipeSectionIngredient_target_xor_check" CHECK (("ingredientId" IS NULL) <> ("subRecipeId" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "RecipeSectionIngredientOption" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"recipeSectionIngredientId" uuid NOT NULL,
	"sortOrder" integer DEFAULT 0 NOT NULL,
	"ingredientId" uuid,
	"subRecipeId" uuid,
	"amounts" jsonb DEFAULT '[]' NOT NULL,
	"quantity" jsonb,
	"modifier" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "RecipeSectionIngredientOption_target_xor_check" CHECK (("ingredientId" IS NULL) <> ("subRecipeId" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "ImportPreparedLine" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"preparedOrderId" uuid NOT NULL,
	"stableLineId" text NOT NULL,
	"position" integer NOT NULL,
	"line" jsonb NOT NULL,
	"identifiers" jsonb NOT NULL,
	"candidates" jsonb NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ImportPreparedOrder" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid NOT NULL,
	"vendorId" uuid,
	"targetPurchaseId" uuid,
	"prepareOperationId" text NOT NULL,
	"itemOperationId" text NOT NULL,
	"stableOrderId" text NOT NULL,
	"sourceKind" text NOT NULL,
	"sourceExternalKey" text NOT NULL,
	"sourceChecksum" text NOT NULL,
	"evidenceChecksum" text NOT NULL,
	"extractionRevision" text NOT NULL,
	"extraction" jsonb NOT NULL,
	"primaryDocumentImageId" uuid,
	"screenshotImageId" uuid,
	"targetFingerprint" text NOT NULL,
	"evidenceFingerprint" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ImportPreparedOrder_source_kind_check" CHECK ("sourceKind" IN ('browser_order', 'mail_message', 'mail_attachment', 'receipt_photo', 'vendor_export', 'shop_order'))
);
--> statement-breakpoint
CREATE TABLE "ImportSourceClaim" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ledgerPartyId" uuid NOT NULL,
	"vendorAccountId" uuid,
	"kind" text NOT NULL,
	"externalKey" text NOT NULL,
	"checksum" text NOT NULL,
	"canonicalClaimId" uuid,
	"firstRunId" uuid NOT NULL,
	"lastRunId" uuid NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ImportSourceClaim_kind_check" CHECK ("kind" IN ('browser_order', 'mail_message', 'mail_attachment', 'receipt_photo', 'vendor_export', 'shop_order')),
	CONSTRAINT "ImportSourceClaim_canonical_self_check" CHECK ("canonicalClaimId" IS NULL OR "canonicalClaimId" <> "id")
);
--> statement-breakpoint
CREATE TABLE "ImportSourceOrder" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"sourceClaimId" uuid NOT NULL,
	"orderKey" text NOT NULL,
	"purchaseId" uuid,
	"checksum" text NOT NULL,
	"outputFingerprint" text NOT NULL,
	"originalOrder" jsonb,
	"acceptedObservationId" uuid,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ImportSourceProduct" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"sourceOrderId" uuid NOT NULL,
	"lineIndex" integer NOT NULL,
	"expenseId" uuid,
	"productId" uuid,
	CONSTRAINT "ImportSourceProduct_lineIndex_check" CHECK ("lineIndex" >= 0)
);
--> statement-breakpoint
CREATE TABLE "PurchasePaymentEvidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"purchaseId" uuid,
	"sourceClaimId" uuid,
	"orderObservationId" uuid,
	"amountMinor" bigint NOT NULL,
	"chargedAt" timestamp,
	"cardLastFour" text,
	"tender" text DEFAULT 'unknown' NOT NULL,
	"description" text,
	"evidenceIndex" integer NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "PurchasePaymentEvidence_amount_minor_range_check" CHECK (abs("amountMinor") <= 100000000000000),
	CONSTRAINT "PurchasePaymentEvidence_tender_check" CHECK ("tender" IN ('card', 'stored_value', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "SourceOrderObservation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"sourceClaimId" uuid,
	"orderScopeKey" text,
	"orderKey" text NOT NULL,
	"ledgerPartyId" uuid,
	"emailId" uuid,
	"sourceKind" text NOT NULL,
	"sourceExternalKey" text DEFAULT '' NOT NULL,
	"answerHash" text,
	"purchaseId" uuid,
	"vendorId" uuid NOT NULL,
	"runId" uuid,
	"checksum" text NOT NULL,
	"extraction" jsonb NOT NULL,
	"productBindings" jsonb NOT NULL,
	"primaryDocumentImageId" uuid,
	"screenshotImageId" uuid,
	"contentFingerprint" text NOT NULL,
	"factKeys" text[] DEFAULT '{}'::text[] NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "SourceOrderObservation_checksum_check" CHECK ("checksum" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "EmailCandidateObservation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"emailId" uuid NOT NULL,
	"runId" uuid,
	"preview" jsonb NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "EmailClassificationObservation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"emailId" uuid NOT NULL,
	"runId" uuid,
	"checksum" text,
	"classification" text NOT NULL,
	"stage" text,
	"reason" text,
	"classificationVersion" text,
	"model" text,
	"promptVersion" text,
	"operation" text,
	"usageId" uuid,
	"provenance" jsonb,
	"evaluationId" uuid,
	"conflict" jsonb,
	"application" text DEFAULT 'observed' NOT NULL,
	"publication" jsonb,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "EmailClassificationObservation_operation_check" CHECK ("operation" IN ('mailbox-triage', 'mailbox-relevance')),
	CONSTRAINT "EmailClassificationObservation_classification_check" CHECK ("classification" IN ('related', 'unrelated', 'uncertain')),
	CONSTRAINT "EmailClassificationObservation_stage_check" CHECK ("stage" IN ('rule', 'decision', 'model', 'resolution')),
	CONSTRAINT "EmailClassificationObservation_application_check" CHECK ("application" IN ('observed', 'applied', 'unverified'))
);
--> statement-breakpoint
CREATE TABLE "EmailRetrievalFailure" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"emailId" uuid NOT NULL,
	"runId" uuid,
	"httpStatus" integer,
	"error" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "EmailRetrievalFailure_httpStatus_check" CHECK ("httpStatus" BETWEEN 100 AND 599)
);
--> statement-breakpoint
CREATE TABLE "MailboxCursor" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ledgerPartyId" uuid NOT NULL,
	"provider" text DEFAULT 'gmail' NOT NULL,
	"mailboxId" text NOT NULL,
	"coverage" jsonb,
	"historyId" text,
	"lastPolledAt" timestamp,
	"admissionVersion" integer DEFAULT 0 NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "OrderMail" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ledgerPartyId" uuid NOT NULL,
	"vendorId" uuid,
	"rawChecksum" text NOT NULL,
	"contentObjectKey" text,
	"pendingDeleteKeys" text[] DEFAULT '{}'::text[] NOT NULL,
	"hasRetainedText" boolean DEFAULT false NOT NULL,
	"hasRetainedBody" boolean DEFAULT false NOT NULL,
	"headers" jsonb,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "OrderMailAttachment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"orderMailId" uuid NOT NULL,
	"providerAttachmentId" text NOT NULL,
	"filename" text NOT NULL,
	"mimeType" text NOT NULL,
	"checksum" text NOT NULL,
	"pendingObjectKey" text,
	"pendingDeleteKeys" text[] DEFAULT '{}'::text[] NOT NULL,
	"imageId" uuid,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "OrderMailEvent" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"orderMailId" uuid NOT NULL,
	"event" text NOT NULL,
	"orderId" text,
	"amount" double precision,
	"currency" text,
	"occurredAt" timestamp,
	"sourceKey" text NOT NULL,
	"payload" jsonb DEFAULT '{}' NOT NULL,
	"supersededAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "EntityHiddenImage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"entityId" uuid NOT NULL,
	"entityKind" text NOT NULL,
	"imageId" uuid NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "EntityImagePreference" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"entityId" uuid NOT NULL,
	"entityKind" text NOT NULL,
	"coverMode" text DEFAULT 'auto' NOT NULL,
	"coverImageId" uuid,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "EntityImagePreference_coverMode_check" CHECK ("coverMode" IN ('auto', 'pinned', 'none')),
	CONSTRAINT "EntityImagePreference_pinned_image_check" CHECK (("coverMode" = 'pinned' AND "coverImageId" IS NOT NULL) OR ("coverMode" <> 'pinned' AND "coverImageId" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "ImageDerivative" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"imageId" uuid NOT NULL,
	"purpose" text NOT NULL,
	"status" text NOT NULL,
	"key" text NOT NULL,
	"sourceContentHash" text NOT NULL,
	"processorRevision" integer NOT NULL,
	"contentType" text,
	"sha256" text,
	"width" integer,
	"height" integer,
	"failureReason" text,
	"maskMetrics" jsonb,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ImageDerivative_purpose_check" CHECK ("purpose" IN ('transparent')),
	CONSTRAINT "ImageDerivative_status_check" CHECK ("status" IN ('pending', 'ready', 'skipped', 'failed', 'abandoned')),
	CONSTRAINT "ImageDerivative_ready_metadata_check" CHECK ("status" <> 'ready' OR ("contentType" IS NOT NULL AND "contentType" = 'image/png' AND "sha256" IS NOT NULL AND "width" IS NOT NULL AND "width" > 0 AND "height" IS NOT NULL AND "height" > 0))
);
--> statement-breakpoint
CREATE TABLE "ImageProcessingEvent" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"jobId" uuid NOT NULL,
	"eventKey" text NOT NULL,
	"attempt" integer,
	"event" text NOT NULL,
	"level" text DEFAULT 'info' NOT NULL,
	"source" text DEFAULT 'server' NOT NULL,
	"details" jsonb,
	"occurredAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ImageProcessingOrphan" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"key" text NOT NULL,
	"attemptId" uuid,
	"reason" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ImageProcessingSubmission" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"publicId" text DEFAULT 'IPS-' || upper(replace(gen_random_uuid()::text, '-', '')) NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ImageProcessingSubmissionJob" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"submissionId" uuid NOT NULL,
	"jobId" uuid NOT NULL,
	"disposition" text NOT NULL,
	"baselineAttempts" integer NOT NULL,
	CONSTRAINT "ImageProcessingSubmissionJob_disposition_check" CHECK ("disposition" IN ('new','reused','running','retry')),
	CONSTRAINT "ImageProcessingSubmissionJob_baseline_check" CHECK ("baselineAttempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "ImageSighting" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"imageId" uuid NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"deviceId" uuid NOT NULL,
	"assetKey" text NOT NULL,
	"cloudIdentifier" text,
	"localIdentifier" text,
	"sourceType" text NOT NULL,
	"mediaSubtypes" text[] DEFAULT '{}'::text[] NOT NULL,
	"originalFilename" text,
	"pixelWidth" integer,
	"pixelHeight" integer,
	"hasAdjustments" boolean DEFAULT false NOT NULL,
	"capturedAt" timestamp,
	"capturedAtOffsetMinutes" integer,
	"addedAt" timestamp,
	"location" jsonb,
	"placeName" text,
	"camera" jsonb,
	"matchKind" text NOT NULL,
	"hashDistance" integer,
	"aspectGate" boolean,
	"observedAt" timestamp NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ImageSighting_sourceType_check" CHECK ("sourceType" IN ('userLibrary', 'cloudShared', 'iTunesSynced')),
	CONSTRAINT "ImageSighting_matchKind_check" CHECK ("matchKind" IN ('import', 'libraryMatch'))
);
--> statement-breakpoint
CREATE TABLE "ImageSubject" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"imageId" uuid NOT NULL,
	"subjectEntityId" uuid NOT NULL,
	"subjectEntityKind" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ProductCatalogLookup" (
	"productId" uuid PRIMARY KEY,
	"evidence" text NOT NULL,
	"requestId" uuid DEFAULT gen_random_uuid() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"nextAttemptAt" timestamp DEFAULT now(),
	"requestedAt" timestamp DEFAULT now() NOT NULL,
	"attemptedAt" timestamp,
	"outcome" jsonb
);
--> statement-breakpoint
CREATE TABLE "ProductCoverLookup" (
	"productId" uuid PRIMARY KEY,
	"requestId" uuid DEFAULT gen_random_uuid() NOT NULL,
	"gtin" text NOT NULL,
	"lookupCode" text NOT NULL,
	"galleryFingerprint" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"nextAttemptAt" timestamp,
	"lastError" text,
	"sourceUrl" text,
	"imageId" uuid,
	"requestedAt" timestamp DEFAULT now() NOT NULL,
	"completedAt" timestamp,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ProductCoverLookup_status_check" CHECK ("status" IN ('pending', 'attached', 'no_image', 'failed', 'cancelled')),
	CONSTRAINT "ProductCoverLookup_attempts_check" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "DeviceAlertDelivery" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"deviceId" uuid NOT NULL,
	"auditId" uuid NOT NULL,
	"creationKey" text NOT NULL,
	"registration" uuid NOT NULL,
	"batchId" uuid,
	"claimToken" uuid,
	"availableAt" timestamp DEFAULT now() NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"acceptedAt" timestamp,
	"lastError" text
);
--> statement-breakpoint
CREATE TABLE "PhotoGroupProposal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid NOT NULL,
	"groupKey" text NOT NULL,
	"state" text DEFAULT 'proposed' NOT NULL,
	"images" jsonb DEFAULT '[]' NOT NULL,
	"skip" jsonb DEFAULT '[]' NOT NULL,
	"productKind" text NOT NULL,
	"productId" uuid,
	"productCreate" jsonb,
	"sourceManufacturer" text,
	"productCreateBrandId" uuid,
	"productCreateCategoryId" uuid,
	"inventoryLocationId" uuid,
	"inventory" jsonb,
	"inventoryOwnerPartyId" uuid,
	"evidence" text,
	"review" jsonb,
	"origin" text,
	"conflictProductIds" jsonb,
	"lastError" text,
	"committedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "PhotoGroupProposal_state_check" CHECK ("state" IN ('proposed', 'committed', 'discarded')),
	CONSTRAINT "PhotoGroupProposal_product_kind_check" CHECK ("productKind" IN ('existing', 'create')),
	CONSTRAINT "PhotoGroupProposal_origin_check" CHECK ("origin" IS NULL OR "origin" IN ('coordinator', 'external_agent', 'member'))
);
--> statement-breakpoint
CREATE TABLE "PhotoRunImage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid NOT NULL,
	"imageId" uuid NOT NULL,
	"workKey" text DEFAULT '' NOT NULL,
	"position" integer,
	"state" text DEFAULT 'pending' NOT NULL,
	"targetFingerprint" text NOT NULL,
	"outcome" text,
	"skipReason" text,
	"commitReceipt" jsonb,
	"completedAt" timestamp,
	"deviceWorkState" text,
	"deviceWorkAttempts" integer DEFAULT 0 NOT NULL,
	"deviceWorkError" text,
	"deviceWorkUpdatedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "PhotoRunImage_state_check" CHECK ("state" IN ('pending', 'prepared', 'completed', 'skipped', 'unresolved', 'needs_evidence', 'unavailable')),
	CONSTRAINT "PhotoRunImage_outcome_check" CHECK ("outcome" IS NULL OR "outcome" IN ('attached', 'skipped')),
	CONSTRAINT "PhotoRunImage_device_state_check" CHECK ("deviceWorkState" IS NULL OR "deviceWorkState" IN ('queued', 'running', 'paused', 'failed', 'completed'))
);
--> statement-breakpoint
CREATE TABLE "RunControlEvent" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid NOT NULL,
	"action" text NOT NULL,
	"controllerUserId" text NOT NULL,
	"controllerName" text NOT NULL,
	"controllerEmail" text,
	"controllerLedgerPartyId" uuid,
	"controllerLedgerPartyShortcode" text,
	"controllerLedgerPartyName" text,
	"controllerLedgerPartyKind" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "RunControlEvent_action_check" CHECK ("action" IN ('prompt', 'abort', 'pause', 'resume', 'cancel', 'approve', 'reject', 'retry', 'retry_dispatch', 'wake_now', 'retry_failed_slice', 'watchdog_nudge', 'upload_evidence', 'no_evidence_available', 'escalate_sol'))
);
--> statement-breakpoint
CREATE TABLE "RunOperation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"executor" jsonb,
	"runId" uuid NOT NULL,
	"operationId" text NOT NULL,
	"kind" text NOT NULL,
	"inputFingerprint" text NOT NULL,
	"state" text DEFAULT 'started' NOT NULL,
	"result" jsonb,
	"error" text,
	"startedAt" timestamp DEFAULT now() NOT NULL,
	"completedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "RunOperation_state_check" CHECK ("state" IN ('started', 'completed', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "RunPushRegistration" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid NOT NULL,
	"deviceId" uuid NOT NULL,
	"kind" text NOT NULL,
	"pushToken" text NOT NULL,
	"apnsEnvironment" text NOT NULL,
	"appIdentity" text NOT NULL,
	"lastStateKey" text,
	"lastSentAt" timestamp,
	"lastError" text,
	"endedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "RunPushRegistration_kind_check" CHECK ("kind" IN ('live_activity', 'alert')),
	CONSTRAINT "RunPushRegistration_environment_check" CHECK ("apnsEnvironment" IN ('development', 'production')),
	CONSTRAINT "RunPushRegistration_app_identity_check" CHECK ("appIdentity" IN ('production', 'development'))
);
--> statement-breakpoint
CREATE TABLE "RunStep" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"position" integer NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"found" integer DEFAULT 0 NOT NULL,
	"done" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"skipped" integer DEFAULT 0 NOT NULL,
	"pages" integer DEFAULT 0 NOT NULL,
	"cursor" jsonb,
	"pausedReason" text,
	"pausedUntil" timestamp,
	"errors" jsonb DEFAULT '[]' NOT NULL,
	"meta" jsonb,
	"startedAt" timestamp,
	"endedAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "RunStep_state_check" CHECK ("state" IN ('queued', 'running', 'waiting', 'paused', 'done', 'failed')),
	CONSTRAINT "RunStep_counts_check" CHECK ("found" >= 0 AND "done" >= 0 AND "failed" >= 0 AND "skipped" >= 0 AND "pages" >= 0)
);
--> statement-breakpoint
CREATE TABLE "ShipmentIdentityLock" (
	"key" text PRIMARY KEY,
	"revision" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ShipmentItem" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shipmentId" uuid NOT NULL,
	"productId" uuid NOT NULL,
	"expenseId" uuid,
	"quantity" integer,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ShipmentObservation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shipmentId" uuid NOT NULL,
	"sourceCaptureId" uuid NOT NULL,
	"sourceKey" text NOT NULL,
	"sourcePackageId" uuid NOT NULL,
	"sourceEventKey" text,
	"occurrenceKey" text NOT NULL,
	"fingerprint" text NOT NULL,
	"memberReviewed" boolean DEFAULT false NOT NULL,
	"event" jsonb NOT NULL,
	"firstSeenAt" timestamp NOT NULL,
	"lastSeenAt" timestamp NOT NULL,
	"supersededById" uuid
);
--> statement-breakpoint
CREATE TABLE "ShipmentObservationCapture" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"observationId" uuid NOT NULL,
	"captureId" uuid NOT NULL,
	"firstSeenAt" timestamp NOT NULL,
	"lastSeenAt" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ShipmentPackageObservation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"scopeKey" text NOT NULL,
	"sourceKey" text NOT NULL,
	"packageKey" text NOT NULL,
	"actorUserId" text,
	"values" jsonb NOT NULL,
	"manual" boolean DEFAULT false NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ShipmentSourceCapture" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"sourceKey" text NOT NULL,
	"checksum" text NOT NULL,
	"originalContent" jsonb,
	"contentObjectKey" text,
	"extractedEvidence" jsonb,
	"searchText" text,
	"source" jsonb NOT NULL,
	"emailId" uuid,
	"shopOrderId" uuid,
	"actorUserId" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ShipmentSourcePackage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shipmentId" uuid NOT NULL,
	"sourceKey" text NOT NULL,
	"packageKey" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ShipmentTrackingLink" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"emailId" uuid,
	"shipmentId" uuid,
	"purchaseId" uuid,
	"url" text NOT NULL,
	"portalKind" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"nextCheckAt" timestamp,
	"attemptCount" integer DEFAULT 0 NOT NULL,
	"expiresAt" timestamp NOT NULL,
	"lastCheckedAt" timestamp,
	"lastOutcome" text,
	"lastError" text,
	"lastDurationMs" integer,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ShipmentTrackingLink_status_check" CHECK ("status" IN ('active', 'delivered', 'failed', 'expired')),
	CONSTRAINT "ShipmentTrackingLink_portalKind_check" CHECK ("portalKind" IN ('shopify_order_status', 'narvar', 'malomo', 'wonderment', 'aftership', 'route', 'cirro', 'swiship', 'ontrac', 'uniuni')),
	CONSTRAINT "ShipmentTrackingLink_lastOutcome_check" CHECK ("lastOutcome" IS NULL OR "lastOutcome" IN ('observed', 'no_change', 'no_match', 'unavailable', 'not_found', 'auth_wall', 'error')),
	CONSTRAINT "ShipmentTrackingLink_attemptCount_check" CHECK ("attemptCount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "ShipmentTrackingRegistration" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shipmentId" uuid NOT NULL,
	"provider" text NOT NULL,
	"ledgerPartyId" uuid,
	"carrierCode" text,
	"trackingNumber" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"registeredAt" timestamp,
	"lastSyncedAt" timestamp,
	"lastParcelStatusCode" integer,
	"emptyDeliveredWarning" boolean DEFAULT false NOT NULL,
	"lastError" text,
	"attemptCount" integer DEFAULT 0 NOT NULL,
	"claimToken" uuid,
	"claimedAt" timestamp,
	"connectionGeneration" integer,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ShipmentTrackingRegistration_provider_check" CHECK ("provider" IN ('parcel')),
	CONSTRAINT "ShipmentTrackingRegistration_status_check" CHECK ("status" IN ('pending', 'uncertain', 'registered', 'synced_from_provider', 'unsupported', 'rejected', 'paused_cap', 'disconnected')),
	CONSTRAINT "ShipmentTrackingRegistration_attemptCount_check" CHECK ("attemptCount" >= 0),
	CONSTRAINT "ShipmentTrackingRegistration_lastParcelStatusCode_check" CHECK ("lastParcelStatusCode" IS NULL OR "lastParcelStatusCode" BETWEEN 0 AND 8)
);
--> statement-breakpoint
CREATE TABLE "EmailReadSnapshot" (
	"entityId" uuid PRIMARY KEY,
	"kind" text DEFAULT 'email' NOT NULL,
	"relationshipFacts" jsonb,
	"relationshipFactsDecision" jsonb,
	"relationshipFactsComputedAt" timestamp,
	"relationshipFactsSort" text
);
--> statement-breakpoint
CREATE TABLE "ExpenseReadSnapshot" (
	"entityId" uuid PRIMARY KEY,
	"kind" text DEFAULT 'expense' NOT NULL,
	"beneficiaryResult" jsonb,
	"beneficiaryResultDecision" jsonb,
	"beneficiaryResultComputedAt" timestamp,
	"beneficiaryResultSort" text
);
--> statement-breakpoint
CREATE TABLE "InventoryReadSnapshot" (
	"entityId" uuid PRIMARY KEY,
	"kind" text DEFAULT 'inventory' NOT NULL,
	"valuation" double precision,
	"valuationDecision" jsonb,
	"valuationComputedAt" timestamp,
	"valuationSort" double precision,
	"ownership" jsonb,
	"ownershipDecision" jsonb,
	"ownershipComputedAt" timestamp,
	"ownershipSort" text
);
--> statement-breakpoint
CREATE TABLE "LocationReadSnapshot" (
	"entityId" uuid PRIMARY KEY,
	"kind" text DEFAULT 'location' NOT NULL,
	"valuationRollup" jsonb,
	"valuationRollupDecision" jsonb,
	"valuationRollupComputedAt" timestamp,
	"valuationRollupSort" double precision
);
--> statement-breakpoint
CREATE TABLE "ProductReadSnapshot" (
	"entityId" uuid PRIMARY KEY,
	"kind" text DEFAULT 'product' NOT NULL,
	"price" double precision,
	"priceDecision" jsonb,
	"priceComputedAt" timestamp,
	"priceSort" double precision,
	"readFacts" jsonb,
	"readFactsDecision" jsonb,
	"readFactsComputedAt" timestamp,
	"readFactsSort" text,
	"food" jsonb,
	"foodDecision" jsonb,
	"foodComputedAt" timestamp,
	"foodSort" text,
	"ownership" jsonb,
	"ownershipDecision" jsonb,
	"ownershipComputedAt" timestamp,
	"ownershipSort" text
);
--> statement-breakpoint
CREATE TABLE "ProjectReadSnapshot" (
	"entityId" uuid PRIMARY KEY,
	"kind" text DEFAULT 'project' NOT NULL,
	"completionYear" text,
	"completionYearDecision" jsonb,
	"completionYearComputedAt" timestamp,
	"completionYearSort" text,
	"rollups" jsonb,
	"rollupsDecision" jsonb,
	"rollupsComputedAt" timestamp,
	"rollupsSort" text
);
--> statement-breakpoint
CREATE TABLE "ShipmentReadSnapshot" (
	"entityId" uuid PRIMARY KEY,
	"kind" text DEFAULT 'shipment' NOT NULL,
	"eventSummary" jsonb,
	"eventSummaryDecision" jsonb,
	"eventSummaryComputedAt" timestamp,
	"eventSummarySort" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX "Cookbook_shortcode_unique" ON "Cookbook" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "Cookbook_name_key" ON "Cookbook" ("name") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Cookbook_createdAt_idx" ON "Cookbook" ("createdAt");--> statement-breakpoint
CREATE INDEX "Cookbook_name_gin_idx" ON "Cookbook" USING gin ("name" gin_trgm_ops) WITH (fastupdate=off);--> statement-breakpoint
CREATE INDEX "Cookbook_productId_idx" ON "Cookbook" ("productId");--> statement-breakpoint
CREATE UNIQUE INDEX "Device_shortcode_unique" ON "Device" ("shortcode");--> statement-breakpoint
CREATE INDEX "Device_ledgerPartyId_idx" ON "Device" ("ledgerPartyId");--> statement-breakpoint
CREATE INDEX "Device_productId_idx" ON "Device" ("productId");--> statement-breakpoint
CREATE UNIQUE INDEX "DeviceInstall_shortcode_unique" ON "DeviceInstall" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "DeviceInstall_installationId_key" ON "DeviceInstall" ("installationId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "DeviceInstall_deviceId_idx" ON "DeviceInstall" ("deviceId");--> statement-breakpoint
CREATE UNIQUE INDEX "Email_shortcode_unique" ON "Email" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "Email_mailbox_message_key" ON "Email" ("ledgerPartyId","provider","mailboxId","messageId");--> statement-breakpoint
CREATE INDEX "Email_pending_idx" ON "Email" ("ledgerPartyId","mailboxId","status");--> statement-breakpoint
CREATE INDEX "Email_pending_relevance_shortcode_idx" ON "Email" ("shortcode") WHERE "deletedAt" IS NULL AND ("classification" IS NULL OR "classification" = 'uncertain');--> statement-breakpoint
CREATE INDEX "Email_pending_relevance_receivedAt_idx" ON "Email" ("receivedAt" DESC NULLS LAST,"shortcode" DESC NULLS LAST) WHERE "deletedAt" IS NULL AND ("classification" IS NULL OR "classification" = 'uncertain');--> statement-breakpoint
CREATE INDEX "Email_live_receivedAt_idx" ON "Email" ("receivedAt" DESC NULLS LAST) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Email_party_messageId_idx" ON "Email" ("ledgerPartyId","messageId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "Email_orderMailId_key" ON "Email" ("orderMailId") WHERE "orderMailId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "Email_ledgerPartyId_receivedAt_idx" ON "Email" ("ledgerPartyId","receivedAt" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "Email_live_id_idx" ON "Email" ("id") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Email_sender_address_idx" ON "Email" (lower(trim(coalesce(substring("sender" from '<([^>]+)>'), "sender")))) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Email_discovery_candidate_idx" ON "Email" ("id") WHERE "deletedAt" IS NULL AND "orderMailId" IS NOT NULL AND "classification" = 'related' AND ("status" NOT IN ('completed', 'excluded', 'deleted') OR "runId" IS NULL);--> statement-breakpoint
CREATE INDEX "Email_live_orderKeys_gin_idx" ON "Email" USING gin ("orderKeys") WHERE "deletedAt" IS NULL AND jsonb_typeof("orderKeys") = 'array';--> statement-breakpoint
CREATE INDEX "Email_runId_idx" ON "Email" ("runId");--> statement-breakpoint
CREATE UNIQUE INDEX "Expense_shortcode_unique" ON "Expense" ("shortcode");--> statement-breakpoint
CREATE INDEX "Expense_date_idx" ON "Expense" ("date");--> statement-breakpoint
CREATE INDEX "Expense_costType_idx" ON "Expense" ("costType");--> statement-breakpoint
CREATE INDEX "Expense_lineKind_idx" ON "Expense" ("lineKind");--> statement-breakpoint
CREATE INDEX "Expense_bookingTransactionCode_idx" ON "Expense" ("bookingTransactionCode");--> statement-breakpoint
CREATE INDEX "Expense_name_gin_idx" ON "Expense" USING gin ("name" gin_trgm_ops) WITH (fastupdate=off);--> statement-breakpoint
CREATE INDEX "Expense_spendingCategoryId_idx" ON "Expense" ("spendingCategoryId");--> statement-breakpoint
CREATE INDEX "Expense_projectId_idx" ON "Expense" ("projectId");--> statement-breakpoint
CREATE INDEX "Expense_productId_idx" ON "Expense" ("productId");--> statement-breakpoint
CREATE INDEX "Expense_purchaseId_idx" ON "Expense" ("purchaseId");--> statement-breakpoint
CREATE UNIQUE INDEX "FinancialAccount_shortcode_unique" ON "FinancialAccount" ("shortcode");--> statement-breakpoint
CREATE INDEX "FinancialAccount_name_idx" ON "FinancialAccount" ("name");--> statement-breakpoint
CREATE INDEX "FinancialAccount_providerVendorId_ledgerPartyId_idx" ON "FinancialAccount" ("providerVendorId","ledgerPartyId");--> statement-breakpoint
CREATE INDEX "FinancialAccount_ledgerPartyId_idx" ON "FinancialAccount" ("ledgerPartyId");--> statement-breakpoint
CREATE INDEX "FinancialAccount_primaryCardholderId_idx" ON "FinancialAccount" ("primaryCardholderId");--> statement-breakpoint
CREATE UNIQUE INDEX "FinancialTransaction_shortcode_unique" ON "FinancialTransaction" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "FinancialTransaction_ledgerTransferId_positive_evidence_key" ON "FinancialTransaction" ("ledgerTransferId") WHERE "deletedAt" IS NULL AND "ledgerTransferId" IS NOT NULL AND "amountMinor" > 0;--> statement-breakpoint
CREATE UNIQUE INDEX "FinancialTransaction_ledgerTransferId_negative_evidence_key" ON "FinancialTransaction" ("ledgerTransferId") WHERE "deletedAt" IS NULL AND "ledgerTransferId" IS NOT NULL AND "amountMinor" < 0;--> statement-breakpoint
CREATE INDEX "FinancialTransaction_kind_idx" ON "FinancialTransaction" ("kind");--> statement-breakpoint
CREATE INDEX "FinancialTransaction_status_idx" ON "FinancialTransaction" ("status");--> statement-breakpoint
CREATE INDEX "FinancialTransaction_proofTier_idx" ON "FinancialTransaction" ("proofTier");--> statement-breakpoint
CREATE INDEX "FinancialTransaction_transactionDate_idx" ON "FinancialTransaction" ("transactionDate");--> statement-breakpoint
CREATE INDEX "FinancialTransaction_postedDate_idx" ON "FinancialTransaction" ("postedDate");--> statement-breakpoint
CREATE INDEX "FinancialTransaction_accountId_postedDate_idx" ON "FinancialTransaction" ("accountId","postedDate") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "FinancialTransaction_accountId_transactionDate_idx" ON "FinancialTransaction" ("accountId","transactionDate") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "FinancialTransaction_amount_day_idx" ON "FinancialTransaction" ((abs("amountMinor")::text || ':' || (coalesce("transactionDate", "postedDate") - DATE '1970-01-01')::text));--> statement-breakpoint
CREATE INDEX "FinancialTransaction_merchant_key_idx" ON "FinancialTransaction" ((btrim(regexp_replace(lower("merchant"), '\s+', ' ', 'g')))) WHERE "deletedAt" IS NULL AND "merchant" IS NOT NULL AND "ledgerTransferId" IS NULL AND "status" <> 'void';--> statement-breakpoint
CREATE INDEX "FinancialTransaction_spendingCategoryId_idx" ON "FinancialTransaction" ("spendingCategoryId");--> statement-breakpoint
CREATE INDEX "FinancialTransaction_accountId_idx" ON "FinancialTransaction" ("accountId");--> statement-breakpoint
CREATE INDEX "FinancialTransaction_ledgerTransferId_idx" ON "FinancialTransaction" ("ledgerTransferId");--> statement-breakpoint
CREATE UNIQUE INDEX "GardenEntry_shortcode_unique" ON "GardenEntry" ("shortcode");--> statement-breakpoint
CREATE INDEX "GardenEntry_observedOn_idx" ON "GardenEntry" ("observedOn");--> statement-breakpoint
CREATE INDEX "GardenEntry_locationId_idx" ON "GardenEntry" ("locationId");--> statement-breakpoint
CREATE UNIQUE INDEX "Image_shortcode_unique" ON "Image" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "Image_key_key" ON "Image" ("key") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Image_createdAt_idx" ON "Image" ("createdAt");--> statement-breakpoint
CREATE INDEX "Image_status_idx" ON "Image" ("status");--> statement-breakpoint
CREATE INDEX "Image_photo_embedding_pending_idx" ON "Image" ("updatedAt") WHERE "deletedAt" IS NULL AND "status" = 'UPLOADED' AND "contentType" <> 'application/pdf' AND "sha256" IS NOT NULL AND ("photoVectorHash" IS NULL OR "photoEmbeddedAt" IS NULL) AND "photoEmbedAttempts" < 3;--> statement-breakpoint
CREATE INDEX "Image_photo_vector_cleanup_idx" ON "Image" ("id") WHERE "deletedAt" IS NOT NULL AND "photoEmbeddedAt" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "Image_capturedByPartyId_idx" ON "Image" ("capturedByPartyId");--> statement-breakpoint
CREATE UNIQUE INDEX "ImageProcessingJob_shortcode_unique" ON "ImageProcessingJob" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "ImageProcessingJob_current_step_key" ON "ImageProcessingJob" ("imageId","kind") WHERE "supersededAt" IS NULL AND "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "ImageProcessingJob_imageId_createdAt_idx" ON "ImageProcessingJob" ("imageId","createdAt" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ImageProcessingJob_open_idx" ON "ImageProcessingJob" ("lane","runAt") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "ImageProcessingJob_askId_idx" ON "ImageProcessingJob" ("askId") WHERE "askId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ImageProcessingJob_runId_idx" ON "ImageProcessingJob" ("runId");--> statement-breakpoint
CREATE INDEX "ImageProcessingJob_derivativeId_idx" ON "ImageProcessingJob" ("derivativeId");--> statement-breakpoint
CREATE INDEX "ImageProcessingJob_submissionId_idx" ON "ImageProcessingJob" ("submissionId");--> statement-breakpoint
CREATE UNIQUE INDEX "Ingredient_shortcode_unique" ON "Ingredient" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "Ingredient_name_key" ON "Ingredient" (lower("name")) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Ingredient_createdAt_idx" ON "Ingredient" ("createdAt");--> statement-breakpoint
CREATE INDEX "Ingredient_name_gin_idx" ON "Ingredient" USING gin ("name" gin_trgm_ops) WITH (fastupdate=off);--> statement-breakpoint
CREATE INDEX "Ingredient_name_active_idx" ON "Ingredient" ("name") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Ingredient_derivedFromIngredientId_idx" ON "Ingredient" ("derivedFromIngredientId");--> statement-breakpoint
CREATE UNIQUE INDEX "InventoryEntry_shortcode_unique" ON "InventoryEntry" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "InventoryEntry_productId_locationId_key" ON "InventoryEntry" ("productId","locationId","placement","ownershipMode",coalesce("ownerLedgerPartyId", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "InventoryEntry_owner_idx" ON "InventoryEntry" ("ownerLedgerPartyId");--> statement-breakpoint
CREATE INDEX "InventoryEntry_source_expense_idx" ON "InventoryEntry" ("sourceExpenseId");--> statement-breakpoint
CREATE INDEX "InventoryEntry_source_purchase_idx" ON "InventoryEntry" ("sourcePurchaseId");--> statement-breakpoint
CREATE INDEX "InventoryEntry_createdAt_idx" ON "InventoryEntry" ("createdAt");--> statement-breakpoint
CREATE INDEX "InventoryEntry_productId_idx" ON "InventoryEntry" ("productId");--> statement-breakpoint
CREATE INDEX "InventoryEntry_locationId_idx" ON "InventoryEntry" ("locationId");--> statement-breakpoint
CREATE UNIQUE INDEX "LedgerParty_shortcode_unique" ON "LedgerParty" ("shortcode");--> statement-breakpoint
CREATE INDEX "LedgerParty_kind_idx" ON "LedgerParty" ("kind");--> statement-breakpoint
CREATE UNIQUE INDEX "LedgerParty_household_singleton_key" ON "LedgerParty" ("kind") WHERE "deletedAt" IS NULL AND "kind" = 'household';--> statement-breakpoint
CREATE UNIQUE INDEX "LedgerParty_member_user_key" ON "LedgerParty" ("userId") WHERE "deletedAt" IS NULL AND "userId" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "LedgerTransfer_shortcode_unique" ON "LedgerTransfer" ("shortcode");--> statement-breakpoint
CREATE INDEX "LedgerTransfer_date_idx" ON "LedgerTransfer" ("date");--> statement-breakpoint
CREATE INDEX "LedgerTransfer_fromPartyId_idx" ON "LedgerTransfer" ("fromPartyId");--> statement-breakpoint
CREATE INDEX "LedgerTransfer_toPartyId_idx" ON "LedgerTransfer" ("toPartyId");--> statement-breakpoint
CREATE UNIQUE INDEX "Location_shortcode_unique" ON "Location" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "Location_name_key" ON "Location" (lower("name")) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Location_name_idx" ON "Location" ("name");--> statement-breakpoint
CREATE INDEX "Location_tags_idx" ON "Location" USING gin ("tags");--> statement-breakpoint
CREATE INDEX "Location_createdAt_idx" ON "Location" ("createdAt");--> statement-breakpoint
CREATE INDEX "Location_lastBulkInventory_idx" ON "Location" ("lastBulkInventory");--> statement-breakpoint
CREATE INDEX "Location_name_gin_idx" ON "Location" USING gin ("name" gin_trgm_ops) WITH (fastupdate=off);--> statement-breakpoint
CREATE INDEX "Location_type_name_idx" ON "Location" ("type","name");--> statement-breakpoint
CREATE INDEX "Location_name_active_idx" ON "Location" ("name") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Location_type_active_idx" ON "Location" ("type") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Location_parentId_idx" ON "Location" ("parentId");--> statement-breakpoint
CREATE INDEX "Location_productId_idx" ON "Location" ("productId");--> statement-breakpoint
CREATE UNIQUE INDEX "Meal_shortcode_unique" ON "Meal" ("shortcode");--> statement-breakpoint
CREATE INDEX "Meal_date_active_idx" ON "Meal" ("date") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "Plant_shortcode_unique" ON "Plant" ("shortcode");--> statement-breakpoint
CREATE INDEX "Plant_gardenGuideKey_idx" ON "Plant" ("gardenGuideKey");--> statement-breakpoint
CREATE INDEX "Plant_ingredientId_idx" ON "Plant" ("ingredientId");--> statement-breakpoint
CREATE UNIQUE INDEX "Planting_shortcode_unique" ON "Planting" ("shortcode");--> statement-breakpoint
CREATE INDEX "Planting_status_idx" ON "Planting" ("status");--> statement-breakpoint
CREATE INDEX "Planting_plantId_idx" ON "Planting" ("plantId");--> statement-breakpoint
CREATE INDEX "Planting_sourceProductId_idx" ON "Planting" ("sourceProductId");--> statement-breakpoint
CREATE INDEX "Planting_locationId_idx" ON "Planting" ("locationId");--> statement-breakpoint
CREATE INDEX "Planting_taskId_idx" ON "Planting" ("taskId");--> statement-breakpoint
CREATE UNIQUE INDEX "Product_shortcode_unique" ON "Product" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "Product_name_brandId_key" ON "Product" ("name","brandId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Product_createdAt_idx" ON "Product" ("createdAt");--> statement-breakpoint
CREATE INDEX "Product_name_gin_idx" ON "Product" USING gin ("name" gin_trgm_ops) WITH (fastupdate=off);--> statement-breakpoint
CREATE INDEX "Product_brand_basis_trgm_idx" ON "Product" USING gin ((lower(coalesce("name", '') || ' ' || coalesce("model", '') || ' ' || coalesce("notes", ''))) gin_trgm_ops) WITH (fastupdate=off) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Product_name_brandId_idx" ON "Product" ("name","brandId");--> statement-breakpoint
CREATE INDEX "Product_brandId_idx" ON "Product" ("brandId");--> statement-breakpoint
CREATE INDEX "Product_ingredientId_idx" ON "Product" ("ingredientId");--> statement-breakpoint
CREATE INDEX "Product_growsPlantId_idx" ON "Product" ("growsPlantId");--> statement-breakpoint
CREATE INDEX "Product_categoryId_idx" ON "Product" ("categoryId");--> statement-breakpoint
CREATE UNIQUE INDEX "ProductCategory_shortcode_unique" ON "ProductCategory" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "ProductCategory_parent_name_key" ON "ProductCategory" ("parentId","name") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "ProductCategory_feature_live_unique" ON "ProductCategory" ("feature") WHERE "deletedAt" IS NULL AND "feature" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ProductCategory_feature_idx" ON "ProductCategory" ("feature");--> statement-breakpoint
CREATE INDEX "ProductCategory_spendingCategoryId_idx" ON "ProductCategory" ("spendingCategoryId");--> statement-breakpoint
CREATE INDEX "ProductCategory_parentId_idx" ON "ProductCategory" ("parentId");--> statement-breakpoint
CREATE UNIQUE INDEX "Project_shortcode_unique" ON "Project" ("shortcode");--> statement-breakpoint
CREATE INDEX "Project_status_idx" ON "Project" ("status");--> statement-breakpoint
CREATE INDEX "Project_kind_idx" ON "Project" ("kind");--> statement-breakpoint
CREATE INDEX "Project_startDate_idx" ON "Project" ("startDate");--> statement-breakpoint
CREATE INDEX "Project_name_gin_idx" ON "Project" USING gin ("name" gin_trgm_ops) WITH (fastupdate=off);--> statement-breakpoint
CREATE INDEX "Project_name_active_idx" ON "Project" ("name") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Project_assigneeId_idx" ON "Project" ("assigneeId");--> statement-breakpoint
CREATE INDEX "Project_parentProjectId_idx" ON "Project" ("parentProjectId");--> statement-breakpoint
CREATE UNIQUE INDEX "Purchase_shortcode_unique" ON "Purchase" ("shortcode");--> statement-breakpoint
CREATE INDEX "Purchase_date_idx" ON "Purchase" ("date");--> statement-breakpoint
CREATE INDEX "Purchase_orderId_gin_idx" ON "Purchase" USING gin ("orderId" gin_trgm_ops) WITH (fastupdate=off);--> statement-breakpoint
CREATE INDEX "Purchase_vendor_order_hash_idx" ON "Purchase" (md5(upper(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace("orderId", '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){0,3}(?:id|no\.?|number|num)[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*[:#][\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*', '', 'i'), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){1,3}#[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*', '', 'i'), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$', '', 'g'), '^#+', ''), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$', '', 'g') COLLATE "und-x-icu"))) WHERE "orderId" IS NOT NULL AND "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Purchase_displayLabel_gin_idx" ON "Purchase" USING gin ("displayLabel" gin_trgm_ops) WITH (fastupdate=off);--> statement-breakpoint
CREATE INDEX "Purchase_spendingCategoryId_idx" ON "Purchase" ("spendingCategoryId");--> statement-breakpoint
CREATE INDEX "Purchase_vendorId_idx" ON "Purchase" ("vendorId");--> statement-breakpoint
CREATE INDEX "Purchase_vendorAccountId_idx" ON "Purchase" ("vendorAccountId");--> statement-breakpoint
CREATE INDEX "Purchase_purchaserOverrideId_idx" ON "Purchase" ("purchaserOverrideId");--> statement-breakpoint
CREATE INDEX "Purchase_defaultProjectId_idx" ON "Purchase" ("defaultProjectId");--> statement-breakpoint
CREATE INDEX "Purchase_runId_idx" ON "Purchase" ("runId");--> statement-breakpoint
CREATE UNIQUE INDEX "Recipe_shortcode_unique" ON "Recipe" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "Recipe_name_key" ON "Recipe" ("name") WHERE "deletedAt" IS NULL AND "sourceType" IS DISTINCT FROM 'Book';--> statement-breakpoint
CREATE UNIQUE INDEX "Recipe_cookbookId_name_key" ON "Recipe" ("cookbookId","name") WHERE "cookbookId" IS NOT NULL AND "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Recipe_cookbookId_sourceRecipeId_idx" ON "Recipe" ("cookbookId","cookbookSourceRecipeId") WHERE "cookbookId" IS NOT NULL AND "cookbookSourceRecipeId" IS NOT NULL AND "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Recipe_sourceType_idx" ON "Recipe" ("sourceType");--> statement-breakpoint
CREATE INDEX "Recipe_created_at_desc_idx" ON "Recipe" ("createdAt" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "Recipe_name_active_idx" ON "Recipe" ("name") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Recipe_totals_stale_idx" ON "Recipe" ("totalsComputedAt") WHERE "totalsComputedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Recipe_cookbookId_idx" ON "Recipe" ("cookbookId");--> statement-breakpoint
CREATE INDEX "Recipe_forkedFromRecipeId_idx" ON "Recipe" ("forkedFromRecipeId");--> statement-breakpoint
CREATE INDEX "Recipe_defaultSubstituteIngredientId_idx" ON "Recipe" ("defaultSubstituteIngredientId");--> statement-breakpoint
CREATE UNIQUE INDEX "Run_shortcode_unique" ON "Run" ("shortcode");--> statement-breakpoint
CREATE INDEX "Run_live_id_idx" ON "Run" ("id") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Run_deleted_id_idx" ON "Run" ("id") WHERE "deletedAt" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "Run_vendorId_idx" ON "Run" ("vendorId") WHERE "vendorId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "Run_live_routine_startedAt_idx" ON "Run" ("routine","startedAt" DESC NULLS LAST,"shortcode","id") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Run_mail_discovery_completed_endedAt_idx" ON "Run" ("ledgerPartyId","endedAt" DESC NULLS LAST) WHERE "deletedAt" IS NULL AND "purpose" = 'mail_discovery' AND "status" = 'completed' AND "endedAt" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "Run_live_routine_purpose_trigger_idx" ON "Run" ("routine","purpose","trigger") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Run_live_status_endedAt_idx" ON "Run" ("status","endedAt" DESC NULLS LAST) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Run_live_stuck_updatedAt_idx" ON "Run" ("status","updatedAt" DESC NULLS LAST) WHERE "deletedAt" IS NULL AND "retiredAt" IS NULL AND "status" IN ('failed', 'dispatch_failed', 'paused_auth');--> statement-breakpoint
CREATE INDEX "Run_live_purpose_party_status_createdAt_idx" ON "Run" ("purpose","ledgerPartyId","status","createdAt") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Run_live_status_failure_purpose_idx" ON "Run" ("status","failureCode","purpose") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Run_party_started_idx" ON "Run" ("ledgerPartyId","startedAt" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "Run_live_party_purpose_endedAt_idx" ON "Run" ("ledgerPartyId","purpose","endedAt" DESC NULLS LAST) WHERE "deletedAt" IS NULL AND "endedAt" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "Run_parent_started_idx" ON "Run" ("parentRunId","startedAt");--> statement-breakpoint
CREATE INDEX "Run_ended_summary_idx" ON "Run" ("endedAt" DESC NULLS LAST) WHERE "endedAt" IS NOT NULL AND "trigger" <> 'ephemeral' AND "purpose" NOT IN ('ai_suggest', 'background');--> statement-breakpoint
CREATE INDEX "Run_party_evidenceRevision_idx" ON "Run" ("ledgerPartyId",("input"->>'evidenceRevision')) WHERE ("input"->>'evidenceRevision') IS NOT NULL;--> statement-breakpoint
CREATE INDEX "Run_completed_mail_import_sources_idx" ON "Run" USING gin (("input" -> 'sources') jsonb_path_ops) WHERE "deletedAt" IS NULL AND "purpose" = 'mail_import' AND "status" = 'completed' AND jsonb_typeof("input" -> 'sources') = 'array';--> statement-breakpoint
CREATE INDEX "Run_vendorAccount_started_idx" ON "Run" ("vendorAccountId","startedAt" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "Run_clientKey_unique" ON "Run" ("clientKey") WHERE "clientKey" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "Run_dispatch_event_unique" ON "Run" ("dispatchEventId") WHERE "dispatchEventId" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "Run_one_active_vendor_account_key" ON "Run" ("vendorAccountId") WHERE "vendorAccountId" IS NOT NULL AND "status" IN ('running', 'paused', 'paused_auth', 'paused_offline');--> statement-breakpoint
CREATE UNIQUE INDEX "Run_one_active_mail_discovery" ON "Run" ("ledgerPartyId",COALESCE("input"->>'mailboxId', ''),md5(COALESCE(CASE WHEN "progress"->'discoveryScope'->>'kind' = 'query' THEN "progress"->'discoveryScope'->>'key' END, ''))) WHERE "purpose" = 'mail_discovery' AND "status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "Run_one_active_maintenance" ON "Run" ("purpose") WHERE "purpose" = 'maintenance' AND "status" IN ('running', 'paused_auth');--> statement-breakpoint
CREATE INDEX "Run_predecessorRunId_idx" ON "Run" ("predecessorRunId");--> statement-breakpoint
CREATE UNIQUE INDEX "Shipment_shortcode_unique" ON "Shipment" ("shortcode");--> statement-breakpoint
CREATE INDEX "Shipment_purchaseId_idx" ON "Shipment" ("purchaseId");--> statement-breakpoint
CREATE INDEX "Shipment_carrierId_trackingNumber_idx" ON "Shipment" ("carrierId","trackingNumber");--> statement-breakpoint
CREATE UNIQUE INDEX "ShopOrder_shortcode_unique" ON "ShopOrder" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "ShopOrder_member_order_key" ON "ShopOrder" ("ledgerPartyId","shopOrderId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "ShopOrder_ledgerPartyId_idx" ON "ShopOrder" ("ledgerPartyId");--> statement-breakpoint
CREATE INDEX "ShopOrder_linkedPurchaseId_idx" ON "ShopOrder" ("linkedPurchaseId");--> statement-breakpoint
CREATE INDEX "ShopOrder_vendorId_idx" ON "ShopOrder" ("vendorId");--> statement-breakpoint
CREATE UNIQUE INDEX "SourceTransactionRecord_shortcode_unique" ON "SourceTransactionRecord" ("shortcode");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_event_facts_idx" ON "SourceTransactionRecord" ("eventId","factFingerprint");--> statement-breakpoint
CREATE UNIQUE INDEX "SourceTransactionRecord_provider_key" ON "SourceTransactionRecord" ("source","identityScope","providerIdentity") WHERE "identityKind" = 'provider';--> statement-breakpoint
CREATE UNIQUE INDEX "SourceTransactionRecord_position_key" ON "SourceTransactionRecord" ("physicalImportId","physicalPosition") WHERE "identityKind" = 'positioned';--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_account_review_idx" ON "SourceTransactionRecord" ("accountId","reviewState","lastObservedAt") WHERE "id" = "eventId";--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_source_review_idx" ON "SourceTransactionRecord" ("source","reviewState") WHERE "id" = "eventId";--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_acceptedTransactionId_idx" ON "SourceTransactionRecord" ("acceptedTransactionId") WHERE "acceptedTransactionId" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "SourceTransactionRecord_batch_position_key" ON "SourceTransactionRecord" ("batchId","rowPosition") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_source_providerTransactionId_idx" ON "SourceTransactionRecord" ("source","providerTransactionId");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_statementDate_idx" ON "SourceTransactionRecord" ("statementDate");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_live_statementDate_idx" ON "SourceTransactionRecord" ("statementDate" DESC NULLS LAST,"shortcode","id") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_descriptor_date_amount_idx" ON "SourceTransactionRecord" ("source","accountDescriptor","statementDate","providerAmountMinor");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_amount_date_idx" ON "SourceTransactionRecord" ("providerAmountMinor","statementDate");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_rawDescription_gin_idx" ON "SourceTransactionRecord" USING gin ("rawDescription" gin_trgm_ops) WITH (fastupdate=off);--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_batchId_idx" ON "SourceTransactionRecord" ("batchId");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_physicalImportId_idx" ON "SourceTransactionRecord" ("physicalImportId");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_currentObservationId_idx" ON "SourceTransactionRecord" ("currentObservationId");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_accountId_idx" ON "SourceTransactionRecord" ("accountId");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_supersededByEventId_idx" ON "SourceTransactionRecord" ("supersededByEventId");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_replacementObservationId_idx" ON "SourceTransactionRecord" ("replacementObservationId");--> statement-breakpoint
CREATE INDEX "SourceTransactionRecord_withdrawalImportId_idx" ON "SourceTransactionRecord" ("withdrawalImportId");--> statement-breakpoint
CREATE UNIQUE INDEX "SpendingCategory_shortcode_unique" ON "SpendingCategory" ("shortcode");--> statement-breakpoint
CREATE INDEX "SpendingCategory_parentId_idx" ON "SpendingCategory" ("parentId");--> statement-breakpoint
CREATE UNIQUE INDEX "Task_shortcode_unique" ON "Task" ("shortcode");--> statement-breakpoint
CREATE INDEX "Task_status_idx" ON "Task" ("status");--> statement-breakpoint
CREATE INDEX "Task_dueDate_idx" ON "Task" ("dueDate");--> statement-breakpoint
CREATE INDEX "Task_projectId_idx" ON "Task" ("projectId");--> statement-breakpoint
CREATE INDEX "Task_assigneeId_idx" ON "Task" ("assigneeId");--> statement-breakpoint
CREATE INDEX "Task_subjectProductId_idx" ON "Task" ("subjectProductId");--> statement-breakpoint
CREATE INDEX "Task_parentTaskId_idx" ON "Task" ("parentTaskId");--> statement-breakpoint
CREATE UNIQUE INDEX "TransactionImport_shortcode_unique" ON "TransactionImport" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "TransactionImport_source_fingerprint_key" ON "TransactionImport" ("source","fingerprint") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "TransactionImport_source_idx" ON "TransactionImport" ("source");--> statement-breakpoint
CREATE UNIQUE INDEX "Vendor_shortcode_unique" ON "Vendor" ("shortcode");--> statement-breakpoint
CREATE INDEX "Vendor_name_idx" ON "Vendor" ("name") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "Vendor_name_live_key" ON "Vendor" (lower(btrim("name"))) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Vendor_lower_name_live_idx" ON "Vendor" (lower("name")) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Vendor_coarse_name_live_idx" ON "Vendor" (regexp_replace(translate("name", 'ABCDEFGHIJKLMNOPQRSTUVWXYZK', 'abcdefghijklmnopqrstuvwxyzk'), '[^abcdefghijklmnopqrstuvwxyz0123456789]', '', 'g')) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Vendor_aliases_live_idx" ON "Vendor" ("id") WHERE "deletedAt" IS NULL AND cardinality("aliases") > 0;--> statement-breakpoint
CREATE UNIQUE INDEX "Vendor_systemKey_key" ON "Vendor" ("systemKey");--> statement-breakpoint
CREATE INDEX "Vendor_orderEmailSenders_gin_idx" ON "Vendor" USING gin ("orderEmailSenders") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Vendor_orderEmailSenderPolicies_gin_idx" ON "Vendor" USING gin ("orderEmailSenderPolicies") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Vendor_defaultSpendingCategoryId_idx" ON "Vendor" ("defaultSpendingCategoryId");--> statement-breakpoint
CREATE UNIQUE INDEX "VendorAccount_shortcode_unique" ON "VendorAccount" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "VendorAccount_vendor_member_key" ON "VendorAccount" ("vendorId","ledgerPartyId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "VendorAccount_vendorId_idx" ON "VendorAccount" ("vendorId");--> statement-breakpoint
CREATE INDEX "VendorAccount_ledgerPartyId_idx" ON "VendorAccount" ("ledgerPartyId");--> statement-breakpoint
CREATE UNIQUE INDEX "AiAnalysis_active_key" ON "AiAnalysis" ("entityKind","entityId","feature","model","promptVersion","inputFingerprint",coalesce("provider", ''),coalesce("resultSchemaRevision", 0)) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "AiAnalysis_entity_idx" ON "AiAnalysis" ("entityKind","entityId");--> statement-breakpoint
CREATE INDEX "AiAnalysis_feature_idx" ON "AiAnalysis" ("feature");--> statement-breakpoint
CREATE INDEX "Answer_feature_idx" ON "Answer" ("feature","createdAt");--> statement-breakpoint
CREATE INDEX "Answer_recordKey_feature_field_idx" ON "Answer" ("recordKey","feature","field","createdAt" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "Answer_runId_askId_idx" ON "Answer" ("runId","askId") WHERE "runId" IS NOT NULL AND "askId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "AuditLog_kernel_createdAt_idx" ON "AuditLog" ("createdAt" DESC NULLS LAST) WHERE "provenance" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "AuditLog_createdAt_id_idx" ON "AuditLog" ("createdAt" DESC,"id" DESC);--> statement-breakpoint
CREATE INDEX "AuditLog_runId_entityKind_idx" ON "AuditLog" ("runId","entityKind") WHERE "runId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "AuditLog_entityKind_entityId_createdAt_idx" ON "AuditLog" ("entityKind","entityId","createdAt" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "BrowserAgentCommand_member_status_idx" ON "BrowserAgentCommand" ("ledgerPartyId","status","expiresAt");--> statement-breakpoint
CREATE INDEX "BrowserAgentCommand_runId_idx" ON "BrowserAgentCommand" ("runId");--> statement-breakpoint
CREATE INDEX "BrowserAgentCommand_targetGrantId_idx" ON "BrowserAgentCommand" ("targetGrantId");--> statement-breakpoint
CREATE INDEX "BrowserAgentCommand_claimedByGrantId_idx" ON "BrowserAgentCommand" ("claimedByGrantId");--> statement-breakpoint
CREATE UNIQUE INDEX "BrowserCompanionGrant_member_installation_key" ON "BrowserCompanionGrant" ("userId","ledgerPartyId","installationId") WHERE ("installationId" is not null);--> statement-breakpoint
CREATE INDEX "BrowserCompanionGrant_userId_idx" ON "BrowserCompanionGrant" ("userId");--> statement-breakpoint
CREATE INDEX "BrowserCompanionGrant_ledgerPartyId_idx" ON "BrowserCompanionGrant" ("ledgerPartyId");--> statement-breakpoint
CREATE UNIQUE INDEX "BrowserMediaReservation_imageId_key" ON "BrowserMediaReservation" ("imageId");--> statement-breakpoint
CREATE INDEX "BrowserMediaReservation_grantId_idx" ON "BrowserMediaReservation" ("grantId");--> statement-breakpoint
CREATE INDEX "BrowserMediaReservation_ledgerPartyId_idx" ON "BrowserMediaReservation" ("ledgerPartyId");--> statement-breakpoint
CREATE UNIQUE INDEX "BrowserOrderLocator_order_key" ON "BrowserOrderLocator" ("ledgerPartyId","vendorId","orderKey");--> statement-breakpoint
CREATE INDEX "BrowserOrderLocator_detailUrl_idx" ON "BrowserOrderLocator" ("ledgerPartyId","detailUrl");--> statement-breakpoint
CREATE INDEX "BrowserOrderLocator_vendorId_idx" ON "BrowserOrderLocator" ("vendorId");--> statement-breakpoint
CREATE INDEX "BrowserOrderLocator_purchaseId_idx" ON "BrowserOrderLocator" ("purchaseId");--> statement-breakpoint
CREATE UNIQUE INDEX "BrowserProductEvidence_member_product_url_key" ON "BrowserProductEvidence" ("ledgerPartyId","productId","url");--> statement-breakpoint
CREATE INDEX "BrowserProductEvidence_vendor_sku_idx" ON "BrowserProductEvidence" ("vendorId","sku");--> statement-breakpoint
CREATE INDEX "BrowserProductEvidence_url_idx" ON "BrowserProductEvidence" ("url");--> statement-breakpoint
CREATE INDEX "BrowserProductEvidence_ledgerPartyId_idx" ON "BrowserProductEvidence" ("ledgerPartyId");--> statement-breakpoint
CREATE INDEX "BrowserRepairProposal_runId_idx" ON "BrowserRepairProposal" ("runId");--> statement-breakpoint
CREATE INDEX "BrowserRepairProposal_purchaseId_idx" ON "BrowserRepairProposal" ("purchaseId");--> statement-breakpoint
CREATE INDEX "BrowserRepairProposal_vendorAccountId_idx" ON "BrowserRepairProposal" ("vendorAccountId");--> statement-breakpoint
CREATE INDEX "BrowserRepairProposal_productId_idx" ON "BrowserRepairProposal" ("productId");--> statement-breakpoint
CREATE INDEX "BrowserRepairProposal_ledgerPartyId_idx" ON "BrowserRepairProposal" ("ledgerPartyId");--> statement-breakpoint
CREATE UNIQUE INDEX "BrowserRunScreenshot_run_shortcode_key" ON "BrowserRunScreenshot" ("runId","imageShortcode");--> statement-breakpoint
CREATE INDEX "BrowserRunScreenshot_runId_idx" ON "BrowserRunScreenshot" ("runId");--> statement-breakpoint
CREATE UNIQUE INDEX "DataException_entity_check_key" ON "DataException" ("entityId","check");--> statement-breakpoint
CREATE INDEX "Decision_slot_idx" ON "Decision" ("subject","channel","slot","at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "Decision_other_idx" ON "Decision" ("other");--> statement-breakpoint
CREATE INDEX "Decision_allocation_transaction_idx" ON "Decision" ("channel",("value"->'values'->>'transactionId')) WHERE "value"#>>'{table}' = 'FinancialTransactionAllocation';--> statement-breakpoint
CREATE INDEX "Decision_link_event_idx" ON "Decision" (("value"->>'eventId')) WHERE "field" LIKE 'link:%';--> statement-breakpoint
CREATE INDEX "Decision_email_link_original_idx" ON "Decision" (("value"->>'originalId')) WHERE "channel" = 'assignment' AND "subject" LIKE 'email:%' AND "field" LIKE 'link:%';--> statement-breakpoint
CREATE INDEX "Decision_email_link_purchase_idx" ON "Decision" ((CASE WHEN "field" LIKE 'link:%' THEN split_part("field", ':', 2)::uuid END)) WHERE "channel" = 'assignment' AND "subject" LIKE 'email:%' AND "field" LIKE 'link:%';--> statement-breakpoint
CREATE INDEX "Decision_importReview_slot_idx" ON "Decision" ("slot","at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "channel" = 'assignment' AND "kind" = 'set' AND "field" = 'importReview';--> statement-breakpoint
CREATE INDEX "Decision_importReview_party_idx" ON "Decision" (("value" #>> '{review,ledgerPartyId}')) WHERE "field" = 'importReview';--> statement-breakpoint
CREATE INDEX "Decision_reimport_purchase_obs_idx" ON "Decision" (("value" ->> 'observationId')) WHERE "channel" = 'assignment' AND "field" = 'reimport-purchase' AND "kind" = 'set';--> statement-breakpoint
CREATE INDEX "Decision_link_purchase_value_idx" ON "Decision" (("value" ->> 'purchaseId')) WHERE "channel" = 'assignment' AND "field" LIKE 'link:%';--> statement-breakpoint
CREATE INDEX "Decision_review_field_idx" ON "Decision" ("field" text_pattern_ops) WHERE "channel" = 'assignment' AND "kind" = 'set' AND "field" LIKE 'review:%';--> statement-breakpoint
CREATE INDEX "DerivedWrite_table_idx" ON "DerivedWrite" ("table");--> statement-breakpoint
CREATE UNIQUE INDEX "EntityAttachment_entity_image_key" ON "EntityAttachment" ("entityId","imageId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "EntityAttachment_entity_singular_role_key" ON "EntityAttachment" ("entityId","role") WHERE "role" IN ('cover', 'logo') AND "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "EntityAttachment_entity_idempotency_key" ON "EntityAttachment" ("entityId","idempotencyKey") WHERE "idempotencyKey" IS NOT NULL AND "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "EntityAttachment_entity_order_idx" ON "EntityAttachment" ("entityId","sortOrder");--> statement-breakpoint
CREATE INDEX "EntityAttachment_imageId_idx" ON "EntityAttachment" ("imageId");--> statement-breakpoint
CREATE UNIQUE INDEX "EntityExternalId_source_kind_externalId_key" ON "EntityExternalId" ("source","kind","externalId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "EntityExternalId_entity_source_kind_primary_key" ON "EntityExternalId" ("entityId","source","kind") WHERE "isPrimary" AND "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "EntityExternalId_entityId_idx" ON "EntityExternalId" ("entityId");--> statement-breakpoint
CREATE UNIQUE INDEX "Entity_shortcode_unique" ON "Entity" ("shortcode");--> statement-breakpoint
CREATE INDEX "Entity_live_kind_id_idx" ON "Entity" ("kind","id") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Entity_live_kind_idx" ON "Entity" ("kind") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "Entity_mergedIntoId_idx" ON "Entity" ("mergedIntoId");--> statement-breakpoint
CREATE UNIQUE INDEX "EntityLink_kind_from_to_key" ON "EntityLink" ("kind","fromEntityId","toEntityId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "EntityLink_to_kind_idx" ON "EntityLink" ("toEntityId","kind") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "EntityLink_from_fk_idx" ON "EntityLink" ("fromEntityId","fromKind");--> statement-breakpoint
CREATE INDEX "EntityLink_to_fk_idx" ON "EntityLink" ("toEntityId","toKind");--> statement-breakpoint
CREATE UNIQUE INDEX "ExternalSource_vendor_issuer_key" ON "ExternalSource" ("vendorId") WHERE "issuer";--> statement-breakpoint
CREATE INDEX "GoogleCalendarEvent_iCalUid_idx" ON "GoogleCalendarEvent" ("sourceId","generation","iCalUid");--> statement-breakpoint
CREATE INDEX "GoogleCalendarEvent_exception_at_idx" ON "GoogleCalendarEvent" ("sourceId","generation","recurringEventId","originalStartAt");--> statement-breakpoint
CREATE INDEX "GoogleCalendarEvent_exception_date_idx" ON "GoogleCalendarEvent" ("sourceId","generation","recurringEventId","originalStartDate");--> statement-breakpoint
CREATE INDEX "GoogleCalendarEvent_master_idx" ON "GoogleCalendarEvent" ("sourceId","generation") WHERE "recurrence" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "GoogleCalendarOccurrence_overlap_idx" ON "GoogleCalendarOccurrence" ("sourceId","generation","startDate","endDateExclusive");--> statement-breakpoint
CREATE INDEX "GoogleCalendarOccurrence_master_idx" ON "GoogleCalendarOccurrence" ("sourceId","generation","masterRemoteEventId");--> statement-breakpoint
CREATE UNIQUE INDEX "GoogleCalendarSource_account_remote_key" ON "GoogleCalendarSource" ("accountId","remoteCalendarId");--> statement-breakpoint
CREATE UNIQUE INDEX "GoogleCalendarSource_virtual_remote_key" ON "GoogleCalendarSource" ("remoteCalendarId") WHERE "accountId" IS NULL;--> statement-breakpoint
CREATE INDEX "GoogleCalendarSource_account_enabled_idx" ON "GoogleCalendarSource" ("accountId","enabled");--> statement-breakpoint
CREATE INDEX "GoogleCalendarSource_memberId_idx" ON "GoogleCalendarSource" ("memberId");--> statement-breakpoint
CREATE INDEX "GoogleCalendarSync_due_idx" ON "GoogleCalendarSync" ("nextAttemptAt","leaseUntil");--> statement-breakpoint
CREATE INDEX "GoogleCalendarSyncReceipt_createdAt_idx" ON "GoogleCalendarSyncReceipt" ("createdAt");--> statement-breakpoint
CREATE INDEX "GoogleCalendarSyncReceipt_sourceId_idx" ON "GoogleCalendarSyncReceipt" ("sourceId","createdAt");--> statement-breakpoint
CREATE INDEX "GoogleCalendarSyncReceipt_accountId_idx" ON "GoogleCalendarSyncReceipt" ("accountId","createdAt");--> statement-breakpoint
CREATE INDEX "ImageEvidence_entity_fk_idx" ON "ImageEvidence" ("entityId","entityKind");--> statement-breakpoint
CREATE UNIQUE INDEX "LedgerSourceClaim_source_sourceKey_key" ON "LedgerSourceClaim" ("source","sourceKey");--> statement-breakpoint
CREATE INDEX "LedgerSourceClaim_expenseId_idx" ON "LedgerSourceClaim" ("expenseId");--> statement-breakpoint
CREATE INDEX "LedgerSourceClaim_ledgerTransferId_idx" ON "LedgerSourceClaim" ("ledgerTransferId");--> statement-breakpoint
CREATE INDEX "MailHandlingReceipt_runId_handledAt_id_idx" ON "MailHandlingReceipt" ("runId",("receipt" ->> 'handledAt'),"id");--> statement-breakpoint
CREATE UNIQUE INDEX "MemberBrowserCompanionSettings_member_key" ON "MemberBrowserCompanionSettings" ("userId","ledgerPartyId");--> statement-breakpoint
CREATE INDEX "MemberBrowserCompanionSettings_ledgerPartyId_idx" ON "MemberBrowserCompanionSettings" ("ledgerPartyId");--> statement-breakpoint
CREATE UNIQUE INDEX "MessageIntakeReceipt_externalKey_key" ON "MessageIntakeReceipt" ("externalKey");--> statement-breakpoint
CREATE INDEX "MessageIntakeReceipt_createdAt_idx" ON "MessageIntakeReceipt" ("createdAt");--> statement-breakpoint
CREATE INDEX "MessageIntakeReceipt_status_createdAt_idx" ON "MessageIntakeReceipt" ("status","createdAt");--> statement-breakpoint
CREATE INDEX "MessageIntakeReceipt_entityRefsJson_gin_idx" ON "MessageIntakeReceipt" USING gin ("entityRefsJson" jsonb_path_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "NeedsYouQuestion_dedupeKey_uidx" ON "NeedsYouQuestion" ("dedupeKey");--> statement-breakpoint
CREATE INDEX "NeedsYouQuestion_open_created_idx" ON "NeedsYouQuestion" ("createdAt","id") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "NeedsYouQuestion_open_cluster_idx" ON "NeedsYouQuestion" ("clusterKey","createdAt") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "NeedsYouQuestion_open_urgency_idx" ON "NeedsYouQuestion" ("urgency","createdAt") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "NeedsYouQuestion_open_primary_idx" ON "NeedsYouQuestion" ("primaryEntity","primaryEntityId") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "oauth_access_token_client_id_idx" ON "oauth_access_token" ("client_id");--> statement-breakpoint
CREATE INDEX "oauth_access_token_session_id_idx" ON "oauth_access_token" ("session_id");--> statement-breakpoint
CREATE INDEX "oauth_access_token_user_id_idx" ON "oauth_access_token" ("user_id");--> statement-breakpoint
CREATE INDEX "oauth_access_token_refresh_id_idx" ON "oauth_access_token" ("refresh_id");--> statement-breakpoint
CREATE INDEX "oauth_access_token_authorization_code_id_idx" ON "oauth_access_token" ("authorization_code_id");--> statement-breakpoint
CREATE INDEX "oauth_client_user_id_idx" ON "oauth_client" ("user_id");--> statement-breakpoint
CREATE INDEX "oauth_client_resource_client_id_idx" ON "oauth_client_resource" ("client_id");--> statement-breakpoint
CREATE INDEX "oauth_client_resource_resource_id_idx" ON "oauth_client_resource" ("resource_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_client_resource_client_id_resource_id_unique" ON "oauth_client_resource" ("client_id","resource_id");--> statement-breakpoint
CREATE INDEX "oauth_consent_client_id_idx" ON "oauth_consent" ("client_id");--> statement-breakpoint
CREATE INDEX "oauth_consent_user_id_idx" ON "oauth_consent" ("user_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_token_client_id_idx" ON "oauth_refresh_token" ("client_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_token_session_id_idx" ON "oauth_refresh_token" ("session_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_token_user_id_idx" ON "oauth_refresh_token" ("user_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_token_authorization_code_id_idx" ON "oauth_refresh_token" ("authorization_code_id");--> statement-breakpoint
CREATE INDEX "ParcelSyncReceipt_completedAt_idx" ON "ParcelSyncReceipt" ("completedAt");--> statement-breakpoint
CREATE INDEX "ParcelSyncReceipt_runId_idx" ON "ParcelSyncReceipt" ("runId");--> statement-breakpoint
CREATE INDEX "ParcelSyncReceipt_ledgerPartyId_idx" ON "ParcelSyncReceipt" ("ledgerPartyId","completedAt");--> statement-breakpoint
CREATE INDEX "passkey_user_id_idx" ON "passkey" ("user_id");--> statement-breakpoint
CREATE INDEX "passkey_credential_id_idx" ON "passkey" ("credential_id");--> statement-breakpoint
CREATE UNIQUE INDEX "PublicManualPickup_active_product_idx" ON "PublicManualPickup" ("productId") WHERE "status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "PublicManualPickup_claim_idx" ON "PublicManualPickup" ("claim") WHERE "claim" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "PublicManualPickup_owner_idx" ON "PublicManualPickup" ("userId","status","createdAt");--> statement-breakpoint
CREATE INDEX "PublicManualPickupGrant_runner_idx" ON "PublicManualPickupGrant" ("runner");--> statement-breakpoint
CREATE INDEX "QualitySnapshot_research_gap_idx" ON "QualitySnapshot" ("kind","entityId","computedAt") WHERE "kind" IN ('product', 'vendor', 'purchase', 'expense') AND jsonb_path_exists("checks", '$.* ? (@ == "gap")');--> statement-breakpoint
CREATE INDEX "QualitySnapshot_kind_rulesVersion_entityId_idx" ON "QualitySnapshot" ("kind","rulesVersion","entityId");--> statement-breakpoint
CREATE INDEX "QualitySnapshot_gap_checks_gin_idx" ON "QualitySnapshot" USING gin ("checks" jsonb_path_ops) WHERE jsonb_path_exists("checks", '$.* ? (@ == "gap")');--> statement-breakpoint
CREATE INDEX "SearchDocument_entity_fk_idx" ON "SearchDocument" ("entityId","entityKind");--> statement-breakpoint
CREATE UNIQUE INDEX "SearchDocument_live_entity_key" ON "SearchDocument" ("entityKind","entityId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "SearchDocument_title_active_idx" ON "SearchDocument" (lower("title") text_pattern_ops) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "SearchDocument_vector_gin_idx" ON "SearchDocument" USING gin ("searchVector") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "SearchDocument_normalized_gist_idx" ON "SearchDocument" USING gist ("normalizedText" gist_trgm_ops) WHERE "deletedAt" IS NULL AND "entityKind" NOT IN ('sourceTransactionRecord', 'financialTransaction', 'expense', 'transactionImport', 'shipment');--> statement-breakpoint
CREATE INDEX "SearchDocument_embedding_pending_idx" ON "SearchDocument" ("updatedAt" DESC NULLS LAST) WHERE "deletedAt" IS NULL AND ("embeddedTextHash" IS NULL OR ("embeddingTextHash" IS NOT NULL AND "embeddedTextHash" <> "embeddingTextHash"));--> statement-breakpoint
CREATE INDEX "SearchDocument_vector_cleanup_idx" ON "SearchDocument" ("id") WHERE "deletedAt" IS NOT NULL AND "embeddedAt" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "SearchDocument_group_product_idx" ON "SearchDocument" ("groupProductId") WHERE "deletedAt" IS NULL AND "groupProductId" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "ShopSyncWindowReceipt_run_window_key" ON "ShopSyncWindowReceipt" ("runId","windowFrom","windowTo");--> statement-breakpoint
CREATE UNIQUE INDEX "StandingRule_shortcode_uidx" ON "StandingRule" ("shortcode");--> statement-breakpoint
CREATE INDEX "StandingRule_live_domain_status_priority_idx" ON "StandingRule" ("domain","status","priority") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "UpcLookupCache_status_idx" ON "UpcLookupCache" ("status");--> statement-breakpoint
CREATE INDEX "AiUsage_feature_createdAt_idx" ON "AiUsage" ("feature","createdAt" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "AiUsage_model_createdAt_idx" ON "AiUsage" ("model","createdAt" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "AiUsage_entity_idx" ON "AiUsage" ("entityKind","entityId");--> statement-breakpoint
CREATE INDEX "AiUsage_job_idx" ON "AiUsage" ("jobKind","jobId");--> statement-breakpoint
CREATE INDEX "AiUsage_run_idx" ON "AiUsage" ("runId");--> statement-breakpoint
CREATE INDEX "AiUsage_createdAt_idx" ON "AiUsage" ("createdAt");--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingCheckIn_live_member_checkInDate_key" ON "CoachingCheckIn" ("memberId","checkInDate") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "CoachingCheckIn_member_checkInDate_idx" ON "CoachingCheckIn" ("memberId","checkInDate" DESC NULLS LAST) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingDailyState_member_date_key" ON "CoachingDailyState" ("memberId","date");--> statement-breakpoint
CREATE INDEX "CoachingDailyState_member_date_desc_idx" ON "CoachingDailyState" ("memberId","date" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingDayReview_live_member_date_key" ON "CoachingDayReview" ("memberId","date") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "CoachingDayReview_member_date_idx" ON "CoachingDayReview" ("memberId","date" DESC NULLS LAST) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingDiaryDay_member_date_key" ON "CoachingDiaryDay" ("memberId","date");--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingHistoryBatch_member_batchKey_key" ON "CoachingHistoryBatch" ("memberId","batchKey");--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingHistoryRecord_identity_key" ON "CoachingHistoryRecord" ("memberId","recordKind","source","externalKey");--> statement-breakpoint
CREATE INDEX "CoachingHistoryRecord_live_member_kind_date_idx" ON "CoachingHistoryRecord" ("memberId","recordKind","date") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "CoachingHistoryRecord_live_member_date_idx" ON "CoachingHistoryRecord" ("memberId","date") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "CoachingProgram_live_member_effectiveFrom_key" ON "CoachingProgram" ("memberId","effectiveFrom") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "CoachingProgram_member_effectiveFrom_idx" ON "CoachingProgram" ("memberId","effectiveFrom" DESC NULLS LAST) WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "HealthConnection_install" ON "HealthConnection" ("installId");--> statement-breakpoint
CREATE UNIQUE INDEX "HealthOrigin_stream_hash" ON "HealthOrigin" ("streamId","hash");--> statement-breakpoint
CREATE INDEX "HealthReading_time" ON "HealthReading" ("streamId","start");--> statement-breakpoint
CREATE UNIQUE INDEX "HealthStream_member_type" ON "HealthStream" ("memberId","type");--> statement-breakpoint
CREATE UNIQUE INDEX "DeviceMachineKey_machineKey_key" ON "DeviceMachineKey" ("machineKey");--> statement-breakpoint
CREATE INDEX "DeviceMachineKey_deviceId_idx" ON "DeviceMachineKey" ("deviceId");--> statement-breakpoint
CREATE UNIQUE INDEX "ExchangeRate_date_pair_key" ON "ExchangeRate" ("rateDate","baseCurrency","quoteCurrency");--> statement-breakpoint
CREATE INDEX "ExchangeRate_pair_date_idx" ON "ExchangeRate" ("baseCurrency","quoteCurrency","rateDate");--> statement-breakpoint
CREATE UNIQUE INDEX "ExpenseAttribution_expenseId_role_ledgerPartyId_key" ON "ExpenseAttribution" ("expenseId","role","ledgerPartyId") WHERE "deletedAt" IS NULL AND "ledgerPartyId" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "ExpenseAttribution_expenseId_role_unattributed_key" ON "ExpenseAttribution" ("expenseId","role") WHERE "deletedAt" IS NULL AND "ledgerPartyId" IS NULL;--> statement-breakpoint
CREATE INDEX "ExpenseAttribution_expenseId_idx" ON "ExpenseAttribution" ("expenseId");--> statement-breakpoint
CREATE INDEX "ExpenseAttribution_ledgerPartyId_idx" ON "ExpenseAttribution" ("ledgerPartyId");--> statement-breakpoint
CREATE UNIQUE INDEX "FinancialEvidenceAlias_provenance_key" ON "FinancialEvidenceAlias" ("provenanceKey");--> statement-breakpoint
CREATE UNIQUE INDEX "FinancialEvidenceAlias_live_manual_reference_key" ON "FinancialEvidenceAlias" ("source","value") WHERE "kind" = 'transaction_ref' AND "deletedAt" IS NULL AND "provenance"->>'kind' = 'explicit_transaction_reference';--> statement-breakpoint
CREATE INDEX "FinancialEvidenceAlias_lookup_idx" ON "FinancialEvidenceAlias" ("source","value");--> statement-breakpoint
CREATE INDEX "FinancialEvidenceAlias_observation_idx" ON "FinancialEvidenceAlias" ("observationId");--> statement-breakpoint
CREATE UNIQUE INDEX "FinancialEvidenceAlias_observation_kind_key" ON "FinancialEvidenceAlias" ("observationId","kind") WHERE "kind" IN ('externalId', 'legacyExternalId', 'legacyReference', 'chargeKey');--> statement-breakpoint
CREATE INDEX "FinancialEvidenceAlias_event_idx" ON "FinancialEvidenceAlias" ("eventId");--> statement-breakpoint
CREATE INDEX "FinancialEvidenceAlias_historical_transaction_idx" ON "FinancialEvidenceAlias" ("historicalTransactionId");--> statement-breakpoint
CREATE UNIQUE INDEX "FinancialTransactionAllocation_transactionId_purchaseId_key" ON "FinancialTransactionAllocation" ("transactionId","purchaseId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "FinancialTransactionAllocation_transactionId_idx" ON "FinancialTransactionAllocation" ("transactionId");--> statement-breakpoint
CREATE INDEX "FinancialTransactionAllocation_purchaseId_idx" ON "FinancialTransactionAllocation" ("purchaseId");--> statement-breakpoint
CREATE UNIQUE INDEX "TransactionImportRecord_import_row_key" ON "TransactionImportRecord" ("importId","statementRowId");--> statement-breakpoint
CREATE INDEX "TransactionImportRecord_row_idx" ON "TransactionImportRecord" ("statementRowId");--> statement-breakpoint
CREATE UNIQUE INDEX "TransactionImportRecord_position_key" ON "TransactionImportRecord" ("importId","rowPosition") WHERE "rowPosition" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "MealFoodEntry_mealId_idx" ON "MealFoodEntry" ("mealId");--> statement-breakpoint
CREATE INDEX "MealFoodEntry_ledgerPartyId_idx" ON "MealFoodEntry" ("ledgerPartyId");--> statement-breakpoint
CREATE INDEX "MealFoodEntry_ingredientId_idx" ON "MealFoodEntry" ("ingredientId");--> statement-breakpoint
CREATE INDEX "MealFoodEntry_productId_idx" ON "MealFoodEntry" ("productId");--> statement-breakpoint
CREATE INDEX "MealRecipe_mealId_idx" ON "MealRecipe" ("mealId");--> statement-breakpoint
CREATE INDEX "MealRecipe_recipeId_idx" ON "MealRecipe" ("recipeId");--> statement-breakpoint
CREATE INDEX "MealRecipe_decisionTotals_stale_idx" ON "MealRecipe" ("id") WHERE "decisions" IS NOT NULL AND "decisionTotalsComputedAt" IS NULL AND "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "MealRecipePortion_live_source_target_eater_key" ON "MealRecipePortion" ("mealRecipeId","mealId","ledgerPartyId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "MealRecipePortion_mealRecipeId_idx" ON "MealRecipePortion" ("mealRecipeId");--> statement-breakpoint
CREATE INDEX "MealRecipePortion_mealId_idx" ON "MealRecipePortion" ("mealId");--> statement-breakpoint
CREATE INDEX "MealRecipePortion_ledgerPartyId_idx" ON "MealRecipePortion" ("ledgerPartyId");--> statement-breakpoint
CREATE INDEX "ProductConversionCoverage_tier_idx" ON "ProductConversionCoverage" ("coverageTier");--> statement-breakpoint
CREATE INDEX "ProductConversionCoverage_island_idx" ON "ProductConversionCoverage" ("islandCount");--> statement-breakpoint
CREATE INDEX "ProductConversionCoverage_status_idx" ON "ProductConversionCoverage" ("status");--> statement-breakpoint
CREATE INDEX "ProductUnitMapping_productId_idx" ON "ProductUnitMapping" ("productId");--> statement-breakpoint
CREATE INDEX "RecipeSection_recipeId_idx" ON "RecipeSection" ("recipeId");--> statement-breakpoint
CREATE INDEX "RecipeSection_createdAt_idx" ON "RecipeSection" ("createdAt");--> statement-breakpoint
CREATE INDEX "RecipeSectionIngredient_recipeSectionId_idx" ON "RecipeSectionIngredient" ("recipeSectionId");--> statement-breakpoint
CREATE INDEX "RecipeSectionIngredient_ingredientId_idx" ON "RecipeSectionIngredient" ("ingredientId");--> statement-breakpoint
CREATE INDEX "RecipeSectionIngredient_subRecipeId_idx" ON "RecipeSectionIngredient" ("subRecipeId");--> statement-breakpoint
CREATE INDEX "RecipeSectionIngredient_parserVersion_idx" ON "RecipeSectionIngredient" ("parserVersion");--> statement-breakpoint
CREATE INDEX "RecipeSectionIngredientOption_lineId_idx" ON "RecipeSectionIngredientOption" ("recipeSectionIngredientId");--> statement-breakpoint
CREATE INDEX "RecipeSectionIngredientOption_ingredientId_idx" ON "RecipeSectionIngredientOption" ("ingredientId");--> statement-breakpoint
CREATE INDEX "RecipeSectionIngredientOption_subRecipeId_idx" ON "RecipeSectionIngredientOption" ("subRecipeId");--> statement-breakpoint
CREATE UNIQUE INDEX "RecipeSectionIngredientOption_line_ingredient_key" ON "RecipeSectionIngredientOption" ("recipeSectionIngredientId","ingredientId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "RecipeSectionIngredientOption_line_subRecipe_key" ON "RecipeSectionIngredientOption" ("recipeSectionIngredientId","subRecipeId") WHERE "deletedAt" IS NULL AND "subRecipeId" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "ImportPreparedLine_order_stable_line_key" ON "ImportPreparedLine" ("preparedOrderId","stableLineId");--> statement-breakpoint
CREATE UNIQUE INDEX "ImportPreparedLine_order_position_key" ON "ImportPreparedLine" ("preparedOrderId","position");--> statement-breakpoint
CREATE UNIQUE INDEX "ImportPreparedOrder_run_item_operation_key" ON "ImportPreparedOrder" ("runId","itemOperationId");--> statement-breakpoint
CREATE UNIQUE INDEX "ImportPreparedOrder_run_stable_order_key" ON "ImportPreparedOrder" ("runId","stableOrderId");--> statement-breakpoint
CREATE INDEX "ImportPreparedOrder_prepare_operation_idx" ON "ImportPreparedOrder" ("runId","prepareOperationId");--> statement-breakpoint
CREATE UNIQUE INDEX "ImportSourceClaim_source_key" ON "ImportSourceClaim" ("ledgerPartyId","kind","externalKey");--> statement-breakpoint
CREATE INDEX "ImportSourceClaim_canonical_idx" ON "ImportSourceClaim" ("canonicalClaimId");--> statement-breakpoint
CREATE UNIQUE INDEX "ImportSourceOrder_source_order_key" ON "ImportSourceOrder" ("sourceClaimId","orderKey") WHERE "purchaseId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ImportSourceOrder_purchase_idx" ON "ImportSourceOrder" ("purchaseId");--> statement-breakpoint
CREATE INDEX "ImportSourceOrder_acceptedObservation_idx" ON "ImportSourceOrder" ("acceptedObservationId");--> statement-breakpoint
CREATE UNIQUE INDEX "ImportSourceProduct_sourceOrder_line_key" ON "ImportSourceProduct" ("sourceOrderId","lineIndex");--> statement-breakpoint
CREATE INDEX "ImportSourceProduct_product_idx" ON "ImportSourceProduct" ("productId");--> statement-breakpoint
CREATE UNIQUE INDEX "PurchasePaymentEvidence_source_purchase_index_key" ON "PurchasePaymentEvidence" ("sourceClaimId","purchaseId","evidenceIndex");--> statement-breakpoint
CREATE INDEX "PurchasePaymentEvidence_purchase_idx" ON "PurchasePaymentEvidence" ("purchaseId");--> statement-breakpoint
CREATE UNIQUE INDEX "PurchasePaymentEvidence_observation_index_key" ON "PurchasePaymentEvidence" ("orderObservationId","evidenceIndex");--> statement-breakpoint
CREATE INDEX "PurchasePaymentEvidence_charged_day_amount_idx" ON "PurchasePaymentEvidence" (("chargedAt"::date),"amountMinor");--> statement-breakpoint
CREATE INDEX "SourceOrderObservation_factKeys_idx" ON "SourceOrderObservation" USING gin ("factKeys") WITH (fastupdate=false);--> statement-breakpoint
CREATE UNIQUE INDEX "SourceOrderObservation_content_key" ON "SourceOrderObservation" ("sourceClaimId","orderKey","checksum","contentFingerprint","purchaseId");--> statement-breakpoint
CREATE INDEX "SourceOrderObservation_purchase_idx" ON "SourceOrderObservation" ("purchaseId");--> statement-breakpoint
CREATE UNIQUE INDEX "SourceOrderObservation_source_content_key" ON "SourceOrderObservation" ("ledgerPartyId","sourceKind","sourceExternalKey","orderKey","checksum","contentFingerprint") WHERE "purchaseId" IS NULL;--> statement-breakpoint
CREATE INDEX "SourceOrderObservation_order_key_idx" ON "SourceOrderObservation" ("orderKey");--> statement-breakpoint
CREATE INDEX "SourceOrderObservation_run_idx" ON "SourceOrderObservation" ("runId");--> statement-breakpoint
CREATE INDEX "SourceOrderObservation_email_idx" ON "SourceOrderObservation" ("emailId");--> statement-breakpoint
CREATE INDEX "EmailCandidateObservation_email_created_idx" ON "EmailCandidateObservation" ("emailId","createdAt" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "EmailClassificationObservation_email_idx" ON "EmailClassificationObservation" ("emailId");--> statement-breakpoint
CREATE INDEX "EmailClassificationObservation_runId_createdAt_idx" ON "EmailClassificationObservation" ("runId","createdAt","id") WHERE "runId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "EmailClassificationObservation_evaluation_idx" ON "EmailClassificationObservation" ("evaluationId");--> statement-breakpoint
CREATE INDEX "EmailClassificationObservation_usageId_idx" ON "EmailClassificationObservation" ("usageId") WHERE "usageId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "EmailRetrievalFailure_email_idx" ON "EmailRetrievalFailure" ("emailId");--> statement-breakpoint
CREATE UNIQUE INDEX "MailboxCursor_party_provider_mailbox_key" ON "MailboxCursor" ("ledgerPartyId","provider","mailboxId");--> statement-breakpoint
CREATE UNIQUE INDEX "OrderMail_contentObjectKey_key" ON "OrderMail" ("contentObjectKey") WHERE "contentObjectKey" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "OrderMail_pendingDeleteKeys_idx" ON "OrderMail" ("createdAt","id") WHERE cardinality("pendingDeleteKeys") > 0;--> statement-breakpoint
CREATE UNIQUE INDEX "OrderMailAttachment_provider_key" ON "OrderMailAttachment" ("orderMailId","providerAttachmentId");--> statement-breakpoint
CREATE UNIQUE INDEX "OrderMailEvent_source_key" ON "OrderMailEvent" ("orderMailId","sourceKey");--> statement-breakpoint
CREATE INDEX "OrderMailEvent_order_idx" ON "OrderMailEvent" ("orderId");--> statement-breakpoint
CREATE UNIQUE INDEX "EntityHiddenImage_entity_image_key" ON "EntityHiddenImage" ("entityId","imageId");--> statement-breakpoint
CREATE INDEX "EntityHiddenImage_image_idx" ON "EntityHiddenImage" ("imageId");--> statement-breakpoint
CREATE UNIQUE INDEX "EntityImagePreference_entity_key" ON "EntityImagePreference" ("entityId");--> statement-breakpoint
CREATE UNIQUE INDEX "ImageDerivative_image_purpose_source_revision_key" ON "ImageDerivative" ("imageId","purpose","sourceContentHash","processorRevision");--> statement-breakpoint
CREATE UNIQUE INDEX "ImageDerivative_storage_key_key" ON "ImageDerivative" ("key");--> statement-breakpoint
CREATE INDEX "ImageDerivative_status_idx" ON "ImageDerivative" ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "ImageProcessingEvent_job_event_key" ON "ImageProcessingEvent" ("jobId","eventKey");--> statement-breakpoint
CREATE INDEX "ImageProcessingEvent_job_time_idx" ON "ImageProcessingEvent" ("jobId","occurredAt","id");--> statement-breakpoint
CREATE INDEX "ImageProcessingEvent_prune_idx" ON "ImageProcessingEvent" ("occurredAt","id") WHERE "event" <> 'image.answer';--> statement-breakpoint
CREATE UNIQUE INDEX "ImageProcessingOrphan_key_key" ON "ImageProcessingOrphan" ("key");--> statement-breakpoint
CREATE INDEX "ImageProcessingOrphan_createdAt_idx" ON "ImageProcessingOrphan" ("createdAt");--> statement-breakpoint
CREATE UNIQUE INDEX "ImageProcessingSubmission_publicId_key" ON "ImageProcessingSubmission" ("publicId");--> statement-breakpoint
CREATE UNIQUE INDEX "ImageProcessingSubmissionJob_membership_key" ON "ImageProcessingSubmissionJob" ("submissionId","jobId");--> statement-breakpoint
CREATE UNIQUE INDEX "ImageSighting_image_party_asset_key" ON "ImageSighting" ("imageId","ledgerPartyId","assetKey");--> statement-breakpoint
CREATE INDEX "ImageSighting_ledgerPartyId_idx" ON "ImageSighting" ("ledgerPartyId");--> statement-breakpoint
CREATE INDEX "ImageSighting_deviceId_idx" ON "ImageSighting" ("deviceId");--> statement-breakpoint
CREATE UNIQUE INDEX "ImageSubject_image_subject_key" ON "ImageSubject" ("imageId","subjectEntityId");--> statement-breakpoint
CREATE INDEX "ImageSubject_subject_idx" ON "ImageSubject" ("subjectEntityId","subjectEntityKind");--> statement-breakpoint
CREATE INDEX "ProductCatalogLookup_due_idx" ON "ProductCatalogLookup" ("nextAttemptAt") WHERE "nextAttemptAt" is not null;--> statement-breakpoint
CREATE INDEX "ProductCoverLookup_due_idx" ON "ProductCoverLookup" ("nextAttemptAt") WHERE "status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "DeviceAlertDelivery_device_creation_key" ON "DeviceAlertDelivery" ("deviceId","creationKey");--> statement-breakpoint
CREATE INDEX "DeviceAlertDelivery_pending_idx" ON "DeviceAlertDelivery" ("availableAt") WHERE "acceptedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "PhotoGroupProposal_run_group_key" ON "PhotoGroupProposal" ("runId","groupKey");--> statement-breakpoint
CREATE INDEX "PhotoGroupProposal_product_idx" ON "PhotoGroupProposal" ("productId");--> statement-breakpoint
CREATE INDEX "PhotoGroupProposal_location_idx" ON "PhotoGroupProposal" ("inventoryLocationId");--> statement-breakpoint
CREATE UNIQUE INDEX "PhotoRunImage_run_image_work_key" ON "PhotoRunImage" ("runId","imageId","workKey");--> statement-breakpoint
CREATE INDEX "PhotoRunImage_image_idx" ON "PhotoRunImage" ("imageId");--> statement-breakpoint
CREATE INDEX "RunControlEvent_run_created_idx" ON "RunControlEvent" ("runId","createdAt");--> statement-breakpoint
CREATE UNIQUE INDEX "RunOperation_run_operation_key" ON "RunOperation" ("runId","operationId");--> statement-breakpoint
CREATE INDEX "RunOperation_run_state_idx" ON "RunOperation" ("runId","state","id");--> statement-breakpoint
CREATE INDEX "RunOperation_mail_outcome_email_idx" ON "RunOperation" (("result" #>> '{target,entityId}'),"completedAt" DESC NULLS LAST) WHERE "kind" = 'target_outcome' AND ("result"->'mailOutcome') IS NOT NULL;--> statement-breakpoint
CREATE INDEX "RunOperation_mail_purchaser_outcome_idx" ON "RunOperation" (("result" #>> '{target,entityId}')) WHERE "kind" = 'target_outcome' AND ("result" #> '{mailOutcome,purchaserGroup}' IS NOT NULL OR "result" #>> '{mailOutcome,judgment,question}' = 'purchaser');--> statement-breakpoint
CREATE INDEX "RunOperation_completed_target_idx" ON "RunOperation" (left("result" #>> '{target,entityId}', 64),left("result" #>> '{target,entityKind}', 64),"runId") WHERE "kind" = 'target_outcome' AND "state" = 'completed';--> statement-breakpoint
CREATE INDEX "RunOperation_claim_email_message_idx" ON "RunOperation" (("result" #>> '{email,messageId}')) WHERE "kind" = 'claim_next_work' AND "state" = 'completed';--> statement-breakpoint
CREATE INDEX "RunOperation_mail_attempt_message_idx" ON "RunOperation" (md5("result" #>> '{source,messageId}')) WHERE "kind" = 'mail_extraction_attempt';--> statement-breakpoint
CREATE UNIQUE INDEX "RunOperation_mail_outcome_id_key" ON "RunOperation" (("result" #>> '{mailOutcome,id}')) WHERE "kind" = 'target_outcome' AND ("result"->'mailOutcome') IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "RunPushRegistration_run_device_kind_key" ON "RunPushRegistration" ("runId","deviceId","kind");--> statement-breakpoint
CREATE INDEX "RunPushRegistration_device_idx" ON "RunPushRegistration" ("deviceId");--> statement-breakpoint
CREATE UNIQUE INDEX "RunStep_run_key" ON "RunStep" ("runId","key");--> statement-breakpoint
CREATE UNIQUE INDEX "ShipmentItem_shipment_product_key" ON "ShipmentItem" ("shipmentId","productId");--> statement-breakpoint
CREATE INDEX "ShipmentObservation_shipment_idx" ON "ShipmentObservation" ("shipmentId");--> statement-breakpoint
CREATE INDEX "ShipmentObservation_sourceCapture_live_idx" ON "ShipmentObservation" ("sourceCaptureId") WHERE "supersededById" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "ShipmentObservationCapture_observation_capture_key" ON "ShipmentObservationCapture" ("observationId","captureId");--> statement-breakpoint
CREATE INDEX "ShipmentPackageObservation_scope_idx" ON "ShipmentPackageObservation" ("scopeKey","createdAt");--> statement-breakpoint
CREATE INDEX "ShipmentSourceCapture_shopOrder_idx" ON "ShipmentSourceCapture" ("shopOrderId");--> statement-breakpoint
CREATE INDEX "ShipmentSourceCapture_email_idx" ON "ShipmentSourceCapture" ("emailId") WHERE "emailId" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "ShipmentSourceCapture_source_checksum_key" ON "ShipmentSourceCapture" ("sourceKey","checksum");--> statement-breakpoint
CREATE INDEX "ShipmentSourceCapture_searchText_gin_idx" ON "ShipmentSourceCapture" USING gin ("searchText" gin_trgm_ops) WITH (fastupdate=off);--> statement-breakpoint
CREATE INDEX "ShipmentSourceCapture_pending_offload_idx" ON "ShipmentSourceCapture" ("createdAt","id") WHERE "originalContent" IS NOT NULL OR "searchText" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "ShipmentSourcePackage_source_package_key" ON "ShipmentSourcePackage" ("sourceKey","packageKey");--> statement-breakpoint
CREATE INDEX "ShipmentSourcePackage_shipment_idx" ON "ShipmentSourcePackage" ("shipmentId");--> statement-breakpoint
CREATE UNIQUE INDEX "ShipmentTrackingLink_url_key" ON "ShipmentTrackingLink" ("url");--> statement-breakpoint
CREATE INDEX "ShipmentTrackingLink_due_idx" ON "ShipmentTrackingLink" ("nextCheckAt") WHERE "status" = 'active';--> statement-breakpoint
CREATE INDEX "ShipmentTrackingLink_emailId_idx" ON "ShipmentTrackingLink" ("emailId");--> statement-breakpoint
CREATE INDEX "ShipmentTrackingLink_shipmentId_idx" ON "ShipmentTrackingLink" ("shipmentId");--> statement-breakpoint
CREATE INDEX "ShipmentTrackingLink_purchaseId_idx" ON "ShipmentTrackingLink" ("purchaseId");--> statement-breakpoint
CREATE UNIQUE INDEX "ShipmentTrackingRegistration_shipment_provider_key" ON "ShipmentTrackingRegistration" ("shipmentId","provider");--> statement-breakpoint
CREATE INDEX "ShipmentTrackingRegistration_provider_status_idx" ON "ShipmentTrackingRegistration" ("provider","status");--> statement-breakpoint
CREATE INDEX "EmailReadSnapshot_facts_gin_idx" ON "EmailReadSnapshot" USING gin (("relationshipFacts"->'facts') jsonb_path_ops);--> statement-breakpoint
ALTER TABLE "Cookbook" ADD CONSTRAINT "Cookbook_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "Cookbook" ADD CONSTRAINT "Cookbook_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Device" ADD CONSTRAINT "Device_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "Device" ADD CONSTRAINT "Device_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "Device" ADD CONSTRAINT "Device_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "DeviceInstall" ADD CONSTRAINT "DeviceInstall_deviceId_Device_id_fk" FOREIGN KEY ("deviceId") REFERENCES "Device"("id");--> statement-breakpoint
ALTER TABLE "DeviceInstall" ADD CONSTRAINT "DeviceInstall_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Email" ADD CONSTRAINT "Email_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "Email" ADD CONSTRAINT "Email_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "Email" ADD CONSTRAINT "Email_orderMailId_OrderMail_id_fk" FOREIGN KEY ("orderMailId") REFERENCES "OrderMail"("id");--> statement-breakpoint
ALTER TABLE "Email" ADD CONSTRAINT "Email_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_spendingCategoryId_SpendingCategory_id_fk" FOREIGN KEY ("spendingCategoryId") REFERENCES "SpendingCategory"("id");--> statement-breakpoint
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_projectId_Project_id_fk" FOREIGN KEY ("projectId") REFERENCES "Project"("id");--> statement-breakpoint
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id");--> statement-breakpoint
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "FinancialAccount" ADD CONSTRAINT "FinancialAccount_providerVendorId_Vendor_id_fk" FOREIGN KEY ("providerVendorId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "FinancialAccount" ADD CONSTRAINT "FinancialAccount_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "FinancialAccount" ADD CONSTRAINT "FinancialAccount_primaryCardholderId_LedgerParty_id_fk" FOREIGN KEY ("primaryCardholderId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "FinancialAccount" ADD CONSTRAINT "FinancialAccount_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "FinancialTransaction" ADD CONSTRAINT "FinancialTransaction_spendingCategoryId_SpendingCategory_id_fk" FOREIGN KEY ("spendingCategoryId") REFERENCES "SpendingCategory"("id");--> statement-breakpoint
ALTER TABLE "FinancialTransaction" ADD CONSTRAINT "FinancialTransaction_accountId_FinancialAccount_id_fk" FOREIGN KEY ("accountId") REFERENCES "FinancialAccount"("id");--> statement-breakpoint
ALTER TABLE "FinancialTransaction" ADD CONSTRAINT "FinancialTransaction_ledgerTransferId_LedgerTransfer_id_fk" FOREIGN KEY ("ledgerTransferId") REFERENCES "LedgerTransfer"("id");--> statement-breakpoint
ALTER TABLE "FinancialTransaction" ADD CONSTRAINT "FinancialTransaction_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "GardenEntry" ADD CONSTRAINT "GardenEntry_locationId_Location_id_fk" FOREIGN KEY ("locationId") REFERENCES "Location"("id");--> statement-breakpoint
ALTER TABLE "GardenEntry" ADD CONSTRAINT "GardenEntry_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Image" ADD CONSTRAINT "Image_capturedByPartyId_LedgerParty_id_fk" FOREIGN KEY ("capturedByPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "Image" ADD CONSTRAINT "Image_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "ImageProcessingJob" ADD CONSTRAINT "ImageProcessingJob_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES "Image"("id");--> statement-breakpoint
ALTER TABLE "ImageProcessingJob" ADD CONSTRAINT "ImageProcessingJob_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "ImageProcessingJob" ADD CONSTRAINT "ImageProcessingJob_derivativeId_ImageDerivative_id_fk" FOREIGN KEY ("derivativeId") REFERENCES "ImageDerivative"("id");--> statement-breakpoint
ALTER TABLE "ImageProcessingJob" ADD CONSTRAINT "ImageProcessingJob_submissionId_ImageProcessingSubmission_id_fk" FOREIGN KEY ("submissionId") REFERENCES "ImageProcessingSubmission"("id");--> statement-breakpoint
ALTER TABLE "ImageProcessingJob" ADD CONSTRAINT "ImageProcessingJob_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Ingredient" ADD CONSTRAINT "Ingredient_derivedFromIngredientId_Ingredient_id_fk" FOREIGN KEY ("derivedFromIngredientId") REFERENCES "Ingredient"("id");--> statement-breakpoint
ALTER TABLE "Ingredient" ADD CONSTRAINT "Ingredient_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "InventoryEntry" ADD CONSTRAINT "InventoryEntry_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "InventoryEntry" ADD CONSTRAINT "InventoryEntry_locationId_Location_id_fk" FOREIGN KEY ("locationId") REFERENCES "Location"("id");--> statement-breakpoint
ALTER TABLE "InventoryEntry" ADD CONSTRAINT "InventoryEntry_ownerLedgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ownerLedgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "InventoryEntry" ADD CONSTRAINT "InventoryEntry_sourceExpenseId_Expense_id_fk" FOREIGN KEY ("sourceExpenseId") REFERENCES "Expense"("id");--> statement-breakpoint
ALTER TABLE "InventoryEntry" ADD CONSTRAINT "InventoryEntry_sourcePurchaseId_Purchase_id_fk" FOREIGN KEY ("sourcePurchaseId") REFERENCES "Purchase"("id");--> statement-breakpoint
ALTER TABLE "InventoryEntry" ADD CONSTRAINT "InventoryEntry_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "LedgerParty" ADD CONSTRAINT "LedgerParty_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "LedgerParty" ADD CONSTRAINT "LedgerParty_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "LedgerTransfer" ADD CONSTRAINT "LedgerTransfer_fromPartyId_LedgerParty_id_fk" FOREIGN KEY ("fromPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "LedgerTransfer" ADD CONSTRAINT "LedgerTransfer_toPartyId_LedgerParty_id_fk" FOREIGN KEY ("toPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "LedgerTransfer" ADD CONSTRAINT "LedgerTransfer_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Location" ADD CONSTRAINT "Location_parentId_Location_id_fk" FOREIGN KEY ("parentId") REFERENCES "Location"("id");--> statement-breakpoint
ALTER TABLE "Location" ADD CONSTRAINT "Location_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "Location" ADD CONSTRAINT "Location_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Meal" ADD CONSTRAINT "Meal_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Plant" ADD CONSTRAINT "Plant_ingredientId_Ingredient_id_fk" FOREIGN KEY ("ingredientId") REFERENCES "Ingredient"("id");--> statement-breakpoint
ALTER TABLE "Plant" ADD CONSTRAINT "Plant_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Planting" ADD CONSTRAINT "Planting_plantId_Plant_id_fk" FOREIGN KEY ("plantId") REFERENCES "Plant"("id");--> statement-breakpoint
ALTER TABLE "Planting" ADD CONSTRAINT "Planting_sourceProductId_Product_id_fk" FOREIGN KEY ("sourceProductId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "Planting" ADD CONSTRAINT "Planting_locationId_Location_id_fk" FOREIGN KEY ("locationId") REFERENCES "Location"("id");--> statement-breakpoint
ALTER TABLE "Planting" ADD CONSTRAINT "Planting_taskId_Task_id_fk" FOREIGN KEY ("taskId") REFERENCES "Task"("id");--> statement-breakpoint
ALTER TABLE "Planting" ADD CONSTRAINT "Planting_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Product" ADD CONSTRAINT "Product_brandId_Vendor_id_fk" FOREIGN KEY ("brandId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "Product" ADD CONSTRAINT "Product_ingredientId_Ingredient_id_fk" FOREIGN KEY ("ingredientId") REFERENCES "Ingredient"("id");--> statement-breakpoint
ALTER TABLE "Product" ADD CONSTRAINT "Product_growsPlantId_Plant_id_fk" FOREIGN KEY ("growsPlantId") REFERENCES "Plant"("id");--> statement-breakpoint
ALTER TABLE "Product" ADD CONSTRAINT "Product_categoryId_ProductCategory_id_fk" FOREIGN KEY ("categoryId") REFERENCES "ProductCategory"("id");--> statement-breakpoint
ALTER TABLE "Product" ADD CONSTRAINT "Product_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "ProductCategory" ADD CONSTRAINT "ProductCategory_spendingCategoryId_SpendingCategory_id_fk" FOREIGN KEY ("spendingCategoryId") REFERENCES "SpendingCategory"("id");--> statement-breakpoint
ALTER TABLE "ProductCategory" ADD CONSTRAINT "ProductCategory_parentId_ProductCategory_id_fk" FOREIGN KEY ("parentId") REFERENCES "ProductCategory"("id");--> statement-breakpoint
ALTER TABLE "ProductCategory" ADD CONSTRAINT "ProductCategory_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Project" ADD CONSTRAINT "Project_assigneeId_LedgerParty_id_fk" FOREIGN KEY ("assigneeId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "Project" ADD CONSTRAINT "Project_parentProjectId_Project_id_fk" FOREIGN KEY ("parentProjectId") REFERENCES "Project"("id");--> statement-breakpoint
ALTER TABLE "Project" ADD CONSTRAINT "Project_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_spendingCategoryId_SpendingCategory_id_fk" FOREIGN KEY ("spendingCategoryId") REFERENCES "SpendingCategory"("id");--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_vendorAccountId_VendorAccount_id_fk" FOREIGN KEY ("vendorAccountId") REFERENCES "VendorAccount"("id");--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_purchaserOverrideId_LedgerParty_id_fk" FOREIGN KEY ("purchaserOverrideId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_defaultProjectId_Project_id_fk" FOREIGN KEY ("defaultProjectId") REFERENCES "Project"("id");--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_cookbookId_Cookbook_id_fk" FOREIGN KEY ("cookbookId") REFERENCES "Cookbook"("id");--> statement-breakpoint
ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_forkedFromRecipeId_Recipe_id_fk" FOREIGN KEY ("forkedFromRecipeId") REFERENCES "Recipe"("id");--> statement-breakpoint
ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_defaultSubstituteIngredientId_Ingredient_id_fk" FOREIGN KEY ("defaultSubstituteIngredientId") REFERENCES "Ingredient"("id");--> statement-breakpoint
ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Run" ADD CONSTRAINT "Run_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "Run" ADD CONSTRAINT "Run_vendorAccountId_VendorAccount_id_fk" FOREIGN KEY ("vendorAccountId") REFERENCES "VendorAccount"("id");--> statement-breakpoint
ALTER TABLE "Run" ADD CONSTRAINT "Run_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "Run" ADD CONSTRAINT "Run_parentRunId_Run_id_fk" FOREIGN KEY ("parentRunId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "Run" ADD CONSTRAINT "Run_actorUserId_user_id_fk" FOREIGN KEY ("actorUserId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "Run" ADD CONSTRAINT "Run_predecessorRunId_Run_id_fk" FOREIGN KEY ("predecessorRunId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "Run" ADD CONSTRAINT "Run_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id");--> statement-breakpoint
ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_carrierId_Vendor_id_fk" FOREIGN KEY ("carrierId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "ShopOrder" ADD CONSTRAINT "ShopOrder_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "ShopOrder" ADD CONSTRAINT "ShopOrder_linkedPurchaseId_Purchase_id_fk" FOREIGN KEY ("linkedPurchaseId") REFERENCES "Purchase"("id");--> statement-breakpoint
ALTER TABLE "ShopOrder" ADD CONSTRAINT "ShopOrder_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "ShopOrder" ADD CONSTRAINT "ShopOrder_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_eventId_SourceTransactionRecord_id_fk" FOREIGN KEY ("eventId") REFERENCES "SourceTransactionRecord"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_batchId_TransactionImport_id_fk" FOREIGN KEY ("batchId") REFERENCES "TransactionImport"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_source_ExternalSource_slug_fk" FOREIGN KEY ("source") REFERENCES "ExternalSource"("slug") ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_physicalImportId_TransactionImport_id_f" FOREIGN KEY ("physicalImportId") REFERENCES "TransactionImport"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_currentObservationId_SourceTransactionR" FOREIGN KEY ("currentObservationId") REFERENCES "SourceTransactionRecord"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_accountId_FinancialAccount_id_fk" FOREIGN KEY ("accountId") REFERENCES "FinancialAccount"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_supersededByEventId_SourceTransactionRe" FOREIGN KEY ("supersededByEventId") REFERENCES "SourceTransactionRecord"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_replacementObservationId_SourceTransact" FOREIGN KEY ("replacementObservationId") REFERENCES "SourceTransactionRecord"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_withdrawalImportId_TransactionImport_id" FOREIGN KEY ("withdrawalImportId") REFERENCES "TransactionImport"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_acceptedTransactionId_FinancialTransact" FOREIGN KEY ("acceptedTransactionId") REFERENCES "FinancialTransaction"("id");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_head_membership_fk" FOREIGN KEY ("currentObservationId","id") REFERENCES "SourceTransactionRecord"("id","eventId");--> statement-breakpoint
ALTER TABLE "SourceTransactionRecord" ADD CONSTRAINT "SourceTransactionRecord_replacement_membership_fk" FOREIGN KEY ("replacementObservationId","supersededByEventId") REFERENCES "SourceTransactionRecord"("id","eventId");--> statement-breakpoint
ALTER TABLE "SpendingCategory" ADD CONSTRAINT "SpendingCategory_parentId_SpendingCategory_id_fk" FOREIGN KEY ("parentId") REFERENCES "SpendingCategory"("id");--> statement-breakpoint
ALTER TABLE "SpendingCategory" ADD CONSTRAINT "SpendingCategory_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Task" ADD CONSTRAINT "Task_projectId_Project_id_fk" FOREIGN KEY ("projectId") REFERENCES "Project"("id");--> statement-breakpoint
ALTER TABLE "Task" ADD CONSTRAINT "Task_assigneeId_LedgerParty_id_fk" FOREIGN KEY ("assigneeId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "Task" ADD CONSTRAINT "Task_subjectProductId_Product_id_fk" FOREIGN KEY ("subjectProductId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "Task" ADD CONSTRAINT "Task_parentTaskId_Task_id_fk" FOREIGN KEY ("parentTaskId") REFERENCES "Task"("id");--> statement-breakpoint
ALTER TABLE "Task" ADD CONSTRAINT "Task_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "TransactionImport" ADD CONSTRAINT "TransactionImport_source_ExternalSource_slug_fk" FOREIGN KEY ("source") REFERENCES "ExternalSource"("slug") ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "TransactionImport" ADD CONSTRAINT "TransactionImport_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Vendor" ADD CONSTRAINT "Vendor_defaultSpendingCategoryId_SpendingCategory_id_fk" FOREIGN KEY ("defaultSpendingCategoryId") REFERENCES "SpendingCategory"("id");--> statement-breakpoint
ALTER TABLE "Vendor" ADD CONSTRAINT "Vendor_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "VendorAccount" ADD CONSTRAINT "VendorAccount_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "VendorAccount" ADD CONSTRAINT "VendorAccount_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "VendorAccount" ADD CONSTRAINT "VendorAccount_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "AiAnalysis" ADD CONSTRAINT "AiAnalysis_entity_fk" FOREIGN KEY ("entityId","entityKind") REFERENCES "Entity"("id","kind");--> statement-breakpoint
ALTER TABLE "apikey" ADD CONSTRAINT "apikey_reference_id_user_id_fk" FOREIGN KEY ("reference_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_deviceId_Device_id_fk" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_entity_fk" FOREIGN KEY ("entityId","entityKind") REFERENCES "Entity"("id","kind");--> statement-breakpoint
ALTER TABLE "BrowserAgentCommand" ADD CONSTRAINT "BrowserAgentCommand_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserAgentCommand" ADD CONSTRAINT "BrowserAgentCommand_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserAgentCommand" ADD CONSTRAINT "BrowserAgentCommand_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserAgentCommand" ADD CONSTRAINT "BrowserAgentCommand_targetGrantId_BrowserCompanionGrant_id_fk" FOREIGN KEY ("targetGrantId") REFERENCES "BrowserCompanionGrant"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "BrowserAgentCommand" ADD CONSTRAINT "BrowserAgentCommand_claimedByGrantId_BrowserCompanionGrant_id_f" FOREIGN KEY ("claimedByGrantId") REFERENCES "BrowserCompanionGrant"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "BrowserCompanionGrant" ADD CONSTRAINT "BrowserCompanionGrant_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserCompanionGrant" ADD CONSTRAINT "BrowserCompanionGrant_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserMediaReservation" ADD CONSTRAINT "BrowserMediaReservation_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserMediaReservation" ADD CONSTRAINT "BrowserMediaReservation_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserMediaReservation" ADD CONSTRAINT "BrowserMediaReservation_grantId_BrowserCompanionGrant_id_fk" FOREIGN KEY ("grantId") REFERENCES "BrowserCompanionGrant"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserOrderLocator" ADD CONSTRAINT "BrowserOrderLocator_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserOrderLocator" ADD CONSTRAINT "BrowserOrderLocator_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserOrderLocator" ADD CONSTRAINT "BrowserOrderLocator_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "BrowserProductEvidence" ADD CONSTRAINT "BrowserProductEvidence_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserProductEvidence" ADD CONSTRAINT "BrowserProductEvidence_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserProductEvidence" ADD CONSTRAINT "BrowserProductEvidence_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD CONSTRAINT "BrowserRepairProposal_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD CONSTRAINT "BrowserRepairProposal_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD CONSTRAINT "BrowserRepairProposal_vendorAccountId_VendorAccount_id_fk" FOREIGN KEY ("vendorAccountId") REFERENCES "VendorAccount"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD CONSTRAINT "BrowserRepairProposal_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD CONSTRAINT "BrowserRepairProposal_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD CONSTRAINT "BrowserRepairProposal_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserRunScreenshot" ADD CONSTRAINT "BrowserRunScreenshot_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserRunScreenshot" ADD CONSTRAINT "BrowserRunScreenshot_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserRunScreenshot" ADD CONSTRAINT "BrowserRunScreenshot_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "DataException" ADD CONSTRAINT "DataException_entity_fk" FOREIGN KEY ("entityId","entityKind") REFERENCES "Entity"("id","kind");--> statement-breakpoint
ALTER TABLE "EntityAttachment" ADD CONSTRAINT "EntityAttachment_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES "Image"("id");--> statement-breakpoint
ALTER TABLE "EntityAttachment" ADD CONSTRAINT "EntityAttachment_entity_fk" FOREIGN KEY ("entityId","entityKind") REFERENCES "Entity"("id","kind");--> statement-breakpoint
ALTER TABLE "EntityExternalId" ADD CONSTRAINT "EntityExternalId_source_ExternalSource_slug_fk" FOREIGN KEY ("source") REFERENCES "ExternalSource"("slug") ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "EntityExternalId" ADD CONSTRAINT "EntityExternalId_entity_fk" FOREIGN KEY ("entityId","entityKind") REFERENCES "Entity"("id","kind");--> statement-breakpoint
ALTER TABLE "Entity" ADD CONSTRAINT "Entity_mergedIntoId_Entity_id_fk" FOREIGN KEY ("mergedIntoId") REFERENCES "Entity"("id");--> statement-breakpoint
ALTER TABLE "EntityLink" ADD CONSTRAINT "EntityLink_from_fk" FOREIGN KEY ("fromEntityId","fromKind") REFERENCES "Entity"("id","kind");--> statement-breakpoint
ALTER TABLE "EntityLink" ADD CONSTRAINT "EntityLink_to_fk" FOREIGN KEY ("toEntityId","toKind") REFERENCES "Entity"("id","kind");--> statement-breakpoint
ALTER TABLE "ExternalSource" ADD CONSTRAINT "ExternalSource_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "GoogleCalendarEvent" ADD CONSTRAINT "GoogleCalendarEvent_sourceId_GoogleCalendarSource_id_fk" FOREIGN KEY ("sourceId") REFERENCES "GoogleCalendarSource"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "GoogleCalendarOccurrence" ADD CONSTRAINT "GoogleCalendarOccurrence_sourceId_GoogleCalendarSource_id_fk" FOREIGN KEY ("sourceId") REFERENCES "GoogleCalendarSource"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "GoogleCalendarSource" ADD CONSTRAINT "GoogleCalendarSource_accountId_account_id_fk" FOREIGN KEY ("accountId") REFERENCES "account"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "GoogleCalendarSource" ADD CONSTRAINT "GoogleCalendarSource_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "GoogleCalendarSync" ADD CONSTRAINT "GoogleCalendarSync_sourceId_GoogleCalendarSource_id_fk" FOREIGN KEY ("sourceId") REFERENCES "GoogleCalendarSource"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "GoogleCalendarSyncReceipt" ADD CONSTRAINT "GoogleCalendarSyncReceipt_accountId_account_id_fk" FOREIGN KEY ("accountId") REFERENCES "account"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "GoogleCalendarSyncReceipt" ADD CONSTRAINT "GoogleCalendarSyncReceipt_sourceId_GoogleCalendarSource_id_fk" FOREIGN KEY ("sourceId") REFERENCES "GoogleCalendarSource"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ImageEvidence" ADD CONSTRAINT "ImageEvidence_entity_fk" FOREIGN KEY ("entityId","entityKind") REFERENCES "Entity"("id","kind");--> statement-breakpoint
ALTER TABLE "LedgerSourceClaim" ADD CONSTRAINT "LedgerSourceClaim_expenseId_Expense_id_fk" FOREIGN KEY ("expenseId") REFERENCES "Expense"("id");--> statement-breakpoint
ALTER TABLE "LedgerSourceClaim" ADD CONSTRAINT "LedgerSourceClaim_ledgerTransferId_LedgerTransfer_id_fk" FOREIGN KEY ("ledgerTransferId") REFERENCES "LedgerTransfer"("id");--> statement-breakpoint
ALTER TABLE "LedgerSourceClaim" ADD CONSTRAINT "LedgerSourceClaim_source_ExternalSource_slug_fk" FOREIGN KEY ("source") REFERENCES "ExternalSource"("slug") ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "MailHandlingReceipt" ADD CONSTRAINT "MailHandlingReceipt_runId_Run_id_fkey" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "MailHandlingReceipt" ADD CONSTRAINT "MailHandlingReceipt_emailId_Email_id_fkey" FOREIGN KEY ("emailId") REFERENCES "Email"("id");--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" ADD CONSTRAINT "MemberBrowserCompanionSettings_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "MemberBrowserCompanionSettings" ADD CONSTRAINT "MemberBrowserCompanionSettings_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_client_id_oauth_client_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id");--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_refresh_id_oauth_refresh_token_id_fk" FOREIGN KEY ("refresh_id") REFERENCES "oauth_refresh_token"("id");--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "oauth_client_resource" ADD CONSTRAINT "oauth_client_resource_client_id_oauth_client_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_client_resource" ADD CONSTRAINT "oauth_client_resource_resource_id_oauth_resource_identifier_fk" FOREIGN KEY ("resource_id") REFERENCES "oauth_resource"("identifier") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_consent" ADD CONSTRAINT "oauth_consent_client_id_oauth_client_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id");--> statement-breakpoint
ALTER TABLE "oauth_consent" ADD CONSTRAINT "oauth_consent_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_client_id_oauth_client_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id");--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "ParcelSyncReceipt" ADD CONSTRAINT "ParcelSyncReceipt_runId_Run_id_fkey" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "passkey" ADD CONSTRAINT "passkey_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "PhotoInventoryEvidence" ADD CONSTRAINT "PhotoInventoryEvidence_locationId_Location_id_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id");--> statement-breakpoint
ALTER TABLE "PhotoInventoryEvidence" ADD CONSTRAINT "PhotoInventoryEvidence_runId_Run_id_fkey" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "PublicManualPickup" ADD CONSTRAINT "PublicManualPickup_run_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "PublicManualPickup" ADD CONSTRAINT "PublicManualPickup_user_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "PublicManualPickup" ADD CONSTRAINT "PublicManualPickup_product_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "PublicManualPickupGrant" ADD CONSTRAINT "PublicManualPickupGrant_user_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "QualitySnapshot" ADD CONSTRAINT "QualitySnapshot_entity_fk" FOREIGN KEY ("entityId","kind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "SearchDocument" ADD CONSTRAINT "SearchDocument_entity_fk" FOREIGN KEY ("entityId","entityKind") REFERENCES "Entity"("id","kind");--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ShopSyncWindowReceipt" ADD CONSTRAINT "ShopSyncWindowReceipt_runId_Run_id_fkey" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "AiUsage" ADD CONSTRAINT "AiUsage_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "AiUsage" ADD CONSTRAINT "AiUsage_entity_fk" FOREIGN KEY ("entityId","entityKind") REFERENCES "Entity"("id","kind");--> statement-breakpoint
ALTER TABLE "CoachingCheckIn" ADD CONSTRAINT "CoachingCheckIn_programId_CoachingProgram_id_fk" FOREIGN KEY ("programId") REFERENCES "CoachingProgram"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "CoachingCheckIn" ADD CONSTRAINT "CoachingCheckIn_decidedByUserId_user_id_fk" FOREIGN KEY ("decidedByUserId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "CoachingCheckIn" ADD CONSTRAINT "CoachingCheckIn_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "CoachingDailyState" ADD CONSTRAINT "CoachingDailyState_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "CoachingDayReview" ADD CONSTRAINT "CoachingDayReview_reviewedByUserId_user_id_fk" FOREIGN KEY ("reviewedByUserId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "CoachingDayReview" ADD CONSTRAINT "CoachingDayReview_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "CoachingDiaryDay" ADD CONSTRAINT "CoachingDiaryDay_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "CoachingHistoryBatch" ADD CONSTRAINT "CoachingHistoryBatch_actorUserId_user_id_fk" FOREIGN KEY ("actorUserId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "CoachingHistoryBatch" ADD CONSTRAINT "CoachingHistoryBatch_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "CoachingHistoryRecord" ADD CONSTRAINT "CoachingHistoryRecord_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "CoachingProgram" ADD CONSTRAINT "CoachingProgram_memberId_LedgerParty_id_fk" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "HealthClientGrant" ADD CONSTRAINT "HealthClientGrant_memberId_LedgerParty_id_fkey" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "HealthConnection" ADD CONSTRAINT "HealthConnection_memberId_LedgerParty_id_fkey" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "HealthConnection" ADD CONSTRAINT "HealthConnection_installId_DeviceInstall_id_fkey" FOREIGN KEY ("installId") REFERENCES "DeviceInstall"("id");--> statement-breakpoint
ALTER TABLE "HealthCoverage" ADD CONSTRAINT "HealthCoverage_memberId_LedgerParty_id_fkey" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "HealthOrigin" ADD CONSTRAINT "HealthOrigin_streamId_HealthStream_id_fkey" FOREIGN KEY ("streamId") REFERENCES "HealthStream"("id");--> statement-breakpoint
ALTER TABLE "HealthReading" ADD CONSTRAINT "HealthReading_streamId_HealthStream_id_fkey" FOREIGN KEY ("streamId") REFERENCES "HealthStream"("id");--> statement-breakpoint
ALTER TABLE "HealthReadingPart" ADD CONSTRAINT "HealthReadingPart_streamId_HealthStream_id_fkey" FOREIGN KEY ("streamId") REFERENCES "HealthStream"("id");--> statement-breakpoint
ALTER TABLE "HealthStream" ADD CONSTRAINT "HealthStream_memberId_LedgerParty_id_fkey" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "DeviceMachineKey" ADD CONSTRAINT "DeviceMachineKey_deviceId_Device_id_fk" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ExpenseAttribution" ADD CONSTRAINT "ExpenseAttribution_expenseId_Expense_id_fk" FOREIGN KEY ("expenseId") REFERENCES "Expense"("id");--> statement-breakpoint
ALTER TABLE "ExpenseAttribution" ADD CONSTRAINT "ExpenseAttribution_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "FinancialEvidenceAlias" ADD CONSTRAINT "FinancialEvidenceAlias_source_ExternalSource_slug_fk" FOREIGN KEY ("source") REFERENCES "ExternalSource"("slug") ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "FinancialEvidenceAlias" ADD CONSTRAINT "FinancialEvidenceAlias_observationId_SourceTransactionRecord_id" FOREIGN KEY ("observationId") REFERENCES "SourceTransactionRecord"("id");--> statement-breakpoint
ALTER TABLE "FinancialEvidenceAlias" ADD CONSTRAINT "FinancialEvidenceAlias_eventId_SourceTransactionRecord_id_fk" FOREIGN KEY ("eventId") REFERENCES "SourceTransactionRecord"("id");--> statement-breakpoint
ALTER TABLE "FinancialEvidenceAlias" ADD CONSTRAINT "FinancialEvidenceAlias_historicalTransactionId_FinancialTransac" FOREIGN KEY ("historicalTransactionId") REFERENCES "FinancialTransaction"("id");--> statement-breakpoint
ALTER TABLE "FinancialTransactionAllocation" ADD CONSTRAINT "FinancialTransactionAllocation_transactionId_FinancialTransacti" FOREIGN KEY ("transactionId") REFERENCES "FinancialTransaction"("id");--> statement-breakpoint
ALTER TABLE "FinancialTransactionAllocation" ADD CONSTRAINT "FinancialTransactionAllocation_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id");--> statement-breakpoint
ALTER TABLE "TransactionImportRecord" ADD CONSTRAINT "TransactionImportRecord_importId_TransactionImport_id_fk" FOREIGN KEY ("importId") REFERENCES "TransactionImport"("id");--> statement-breakpoint
ALTER TABLE "TransactionImportRecord" ADD CONSTRAINT "TransactionImportRecord_statementRowId_SourceTransactionRecord_" FOREIGN KEY ("statementRowId") REFERENCES "SourceTransactionRecord"("id");--> statement-breakpoint
ALTER TABLE "MealFoodEntry" ADD CONSTRAINT "MealFoodEntry_mealId_Meal_id_fk" FOREIGN KEY ("mealId") REFERENCES "Meal"("id");--> statement-breakpoint
ALTER TABLE "MealFoodEntry" ADD CONSTRAINT "MealFoodEntry_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "MealFoodEntry" ADD CONSTRAINT "MealFoodEntry_ingredientId_Ingredient_id_fk" FOREIGN KEY ("ingredientId") REFERENCES "Ingredient"("id");--> statement-breakpoint
ALTER TABLE "MealFoodEntry" ADD CONSTRAINT "MealFoodEntry_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "MealRecipe" ADD CONSTRAINT "MealRecipe_mealId_Meal_id_fk" FOREIGN KEY ("mealId") REFERENCES "Meal"("id");--> statement-breakpoint
ALTER TABLE "MealRecipe" ADD CONSTRAINT "MealRecipe_recipeId_Recipe_id_fk" FOREIGN KEY ("recipeId") REFERENCES "Recipe"("id");--> statement-breakpoint
ALTER TABLE "MealRecipePortion" ADD CONSTRAINT "MealRecipePortion_mealRecipeId_MealRecipe_id_fk" FOREIGN KEY ("mealRecipeId") REFERENCES "MealRecipe"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "MealRecipePortion" ADD CONSTRAINT "MealRecipePortion_mealId_Meal_id_fk" FOREIGN KEY ("mealId") REFERENCES "Meal"("id");--> statement-breakpoint
ALTER TABLE "MealRecipePortion" ADD CONSTRAINT "MealRecipePortion_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "ProductConversionCoverage" ADD CONSTRAINT "ProductConversionCoverage_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ProductUnitMapping" ADD CONSTRAINT "ProductUnitMapping_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "RecipeSection" ADD CONSTRAINT "RecipeSection_recipeId_Recipe_id_fk" FOREIGN KEY ("recipeId") REFERENCES "Recipe"("id");--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD CONSTRAINT "RecipeSectionIngredient_recipeSectionId_RecipeSection_id_fk" FOREIGN KEY ("recipeSectionId") REFERENCES "RecipeSection"("id");--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD CONSTRAINT "RecipeSectionIngredient_ingredientId_Ingredient_id_fk" FOREIGN KEY ("ingredientId") REFERENCES "Ingredient"("id");--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredient" ADD CONSTRAINT "RecipeSectionIngredient_subRecipeId_Recipe_id_fk" FOREIGN KEY ("subRecipeId") REFERENCES "Recipe"("id");--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredientOption" ADD CONSTRAINT "RecipeSectionIngredientOption_recipeSectionIngredientId_RecipeS" FOREIGN KEY ("recipeSectionIngredientId") REFERENCES "RecipeSectionIngredient"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredientOption" ADD CONSTRAINT "RecipeSectionIngredientOption_ingredientId_Ingredient_id_fk" FOREIGN KEY ("ingredientId") REFERENCES "Ingredient"("id");--> statement-breakpoint
ALTER TABLE "RecipeSectionIngredientOption" ADD CONSTRAINT "RecipeSectionIngredientOption_subRecipeId_Recipe_id_fk" FOREIGN KEY ("subRecipeId") REFERENCES "Recipe"("id");--> statement-breakpoint
ALTER TABLE "ImportPreparedLine" ADD CONSTRAINT "ImportPreparedLine_preparedOrderId_ImportPreparedOrder_id_fk" FOREIGN KEY ("preparedOrderId") REFERENCES "ImportPreparedOrder"("id");--> statement-breakpoint
ALTER TABLE "ImportPreparedOrder" ADD CONSTRAINT "ImportPreparedOrder_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "ImportPreparedOrder" ADD CONSTRAINT "ImportPreparedOrder_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "ImportPreparedOrder" ADD CONSTRAINT "ImportPreparedOrder_targetPurchaseId_Purchase_id_fk" FOREIGN KEY ("targetPurchaseId") REFERENCES "Purchase"("id");--> statement-breakpoint
ALTER TABLE "ImportPreparedOrder" ADD CONSTRAINT "ImportPreparedOrder_primaryDocumentImageId_Image_id_fk" FOREIGN KEY ("primaryDocumentImageId") REFERENCES "Image"("id");--> statement-breakpoint
ALTER TABLE "ImportPreparedOrder" ADD CONSTRAINT "ImportPreparedOrder_screenshotImageId_Image_id_fk" FOREIGN KEY ("screenshotImageId") REFERENCES "Image"("id");--> statement-breakpoint
ALTER TABLE "ImportSourceClaim" ADD CONSTRAINT "ImportSourceClaim_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "ImportSourceClaim" ADD CONSTRAINT "ImportSourceClaim_vendorAccountId_VendorAccount_id_fk" FOREIGN KEY ("vendorAccountId") REFERENCES "VendorAccount"("id");--> statement-breakpoint
ALTER TABLE "ImportSourceClaim" ADD CONSTRAINT "ImportSourceClaim_canonicalClaimId_ImportSourceClaim_id_fk" FOREIGN KEY ("canonicalClaimId") REFERENCES "ImportSourceClaim"("id");--> statement-breakpoint
ALTER TABLE "ImportSourceClaim" ADD CONSTRAINT "ImportSourceClaim_firstRunId_Run_id_fk" FOREIGN KEY ("firstRunId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "ImportSourceClaim" ADD CONSTRAINT "ImportSourceClaim_lastRunId_Run_id_fk" FOREIGN KEY ("lastRunId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "ImportSourceOrder" ADD CONSTRAINT "ImportSourceOrder_sourceClaimId_ImportSourceClaim_id_fk" FOREIGN KEY ("sourceClaimId") REFERENCES "ImportSourceClaim"("id");--> statement-breakpoint
ALTER TABLE "ImportSourceOrder" ADD CONSTRAINT "ImportSourceOrder_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id");--> statement-breakpoint
ALTER TABLE "ImportSourceOrder" ADD CONSTRAINT "ImportSourceOrder_acceptedObservationId_SourceOrderObservation_" FOREIGN KEY ("acceptedObservationId") REFERENCES "SourceOrderObservation"("id");--> statement-breakpoint
ALTER TABLE "ImportSourceProduct" ADD CONSTRAINT "ImportSourceProduct_sourceOrderId_ImportSourceOrder_id_fk" FOREIGN KEY ("sourceOrderId") REFERENCES "ImportSourceOrder"("id");--> statement-breakpoint
ALTER TABLE "ImportSourceProduct" ADD CONSTRAINT "ImportSourceProduct_expenseId_Expense_id_fk" FOREIGN KEY ("expenseId") REFERENCES "Expense"("id");--> statement-breakpoint
ALTER TABLE "ImportSourceProduct" ADD CONSTRAINT "ImportSourceProduct_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "PurchasePaymentEvidence" ADD CONSTRAINT "PurchasePaymentEvidence_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id");--> statement-breakpoint
ALTER TABLE "PurchasePaymentEvidence" ADD CONSTRAINT "PurchasePaymentEvidence_sourceClaimId_ImportSourceClaim_id_fk" FOREIGN KEY ("sourceClaimId") REFERENCES "ImportSourceClaim"("id");--> statement-breakpoint
ALTER TABLE "PurchasePaymentEvidence" ADD CONSTRAINT "PurchasePaymentEvidence_orderObservationId_SourceOrderObservati" FOREIGN KEY ("orderObservationId") REFERENCES "SourceOrderObservation"("id");--> statement-breakpoint
ALTER TABLE "SourceOrderObservation" ADD CONSTRAINT "SourceOrderObservation_sourceClaimId_ImportSourceClaim_id_fk" FOREIGN KEY ("sourceClaimId") REFERENCES "ImportSourceClaim"("id");--> statement-breakpoint
ALTER TABLE "SourceOrderObservation" ADD CONSTRAINT "SourceOrderObservation_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "SourceOrderObservation" ADD CONSTRAINT "SourceOrderObservation_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES "Email"("id");--> statement-breakpoint
ALTER TABLE "SourceOrderObservation" ADD CONSTRAINT "SourceOrderObservation_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id");--> statement-breakpoint
ALTER TABLE "SourceOrderObservation" ADD CONSTRAINT "SourceOrderObservation_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "SourceOrderObservation" ADD CONSTRAINT "SourceOrderObservation_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "SourceOrderObservation" ADD CONSTRAINT "SourceOrderObservation_primaryDocumentImageId_Image_id_fk" FOREIGN KEY ("primaryDocumentImageId") REFERENCES "Image"("id");--> statement-breakpoint
ALTER TABLE "SourceOrderObservation" ADD CONSTRAINT "SourceOrderObservation_screenshotImageId_Image_id_fk" FOREIGN KEY ("screenshotImageId") REFERENCES "Image"("id");--> statement-breakpoint
ALTER TABLE "EmailCandidateObservation" ADD CONSTRAINT "EmailCandidateObservation_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES "Email"("id");--> statement-breakpoint
ALTER TABLE "EmailCandidateObservation" ADD CONSTRAINT "EmailCandidateObservation_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "EmailClassificationObservation" ADD CONSTRAINT "EmailClassificationObservation_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES "Email"("id");--> statement-breakpoint
ALTER TABLE "EmailClassificationObservation" ADD CONSTRAINT "EmailClassificationObservation_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "EmailClassificationObservation" ADD CONSTRAINT "EmailClassificationObservation_usageId_AiUsage_id_fk" FOREIGN KEY ("usageId") REFERENCES "AiUsage"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "EmailRetrievalFailure" ADD CONSTRAINT "EmailRetrievalFailure_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES "Email"("id");--> statement-breakpoint
ALTER TABLE "EmailRetrievalFailure" ADD CONSTRAINT "EmailRetrievalFailure_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "MailboxCursor" ADD CONSTRAINT "MailboxCursor_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "OrderMail" ADD CONSTRAINT "OrderMail_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "OrderMail" ADD CONSTRAINT "OrderMail_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "OrderMailAttachment" ADD CONSTRAINT "OrderMailAttachment_orderMailId_OrderMail_id_fk" FOREIGN KEY ("orderMailId") REFERENCES "OrderMail"("id");--> statement-breakpoint
ALTER TABLE "OrderMailAttachment" ADD CONSTRAINT "OrderMailAttachment_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES "Image"("id");--> statement-breakpoint
ALTER TABLE "OrderMailEvent" ADD CONSTRAINT "OrderMailEvent_orderMailId_OrderMail_id_fk" FOREIGN KEY ("orderMailId") REFERENCES "OrderMail"("id");--> statement-breakpoint
ALTER TABLE "EntityHiddenImage" ADD CONSTRAINT "EntityHiddenImage_entity_fk" FOREIGN KEY ("entityId","entityKind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "EntityHiddenImage" ADD CONSTRAINT "EntityHiddenImage_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES "Image"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "EntityImagePreference" ADD CONSTRAINT "EntityImagePreference_entity_fk" FOREIGN KEY ("entityId","entityKind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "EntityImagePreference" ADD CONSTRAINT "EntityImagePreference_coverImageId_Image_id_fk" FOREIGN KEY ("coverImageId") REFERENCES "Image"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ImageDerivative" ADD CONSTRAINT "ImageDerivative_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES "Image"("id");--> statement-breakpoint
ALTER TABLE "ImageProcessingEvent" ADD CONSTRAINT "ImageProcessingEvent_jobId_ImageProcessingJob_id_fk" FOREIGN KEY ("jobId") REFERENCES "ImageProcessingJob"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ImageProcessingSubmissionJob" ADD CONSTRAINT "ImageProcessingSubmissionJob_submissionId_ImageProcessingSubmis" FOREIGN KEY ("submissionId") REFERENCES "ImageProcessingSubmission"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ImageProcessingSubmissionJob" ADD CONSTRAINT "ImageProcessingSubmissionJob_jobId_ImageProcessingJob_id_fk" FOREIGN KEY ("jobId") REFERENCES "ImageProcessingJob"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ImageSighting" ADD CONSTRAINT "ImageSighting_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES "Image"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ImageSighting" ADD CONSTRAINT "ImageSighting_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "ImageSighting" ADD CONSTRAINT "ImageSighting_deviceId_Device_id_fk" FOREIGN KEY ("deviceId") REFERENCES "Device"("id");--> statement-breakpoint
ALTER TABLE "ImageSubject" ADD CONSTRAINT "ImageSubject_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES "Image"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ImageSubject" ADD CONSTRAINT "ImageSubject_subject_fk" FOREIGN KEY ("subjectEntityId","subjectEntityKind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ProductCatalogLookup" ADD CONSTRAINT "ProductCatalogLookup_productId_Entity_id_fk" FOREIGN KEY ("productId") REFERENCES "Entity"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ProductCoverLookup" ADD CONSTRAINT "ProductCoverLookup_productId_Entity_id_fk" FOREIGN KEY ("productId") REFERENCES "Entity"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ProductCoverLookup" ADD CONSTRAINT "ProductCoverLookup_imageId_Entity_id_fk" FOREIGN KEY ("imageId") REFERENCES "Entity"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "DeviceAlertDelivery" ADD CONSTRAINT "DeviceAlertDelivery_deviceId_DeviceInstall_id_fk" FOREIGN KEY ("deviceId") REFERENCES "DeviceInstall"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "PhotoGroupProposal" ADD CONSTRAINT "PhotoGroupProposal_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "PhotoGroupProposal" ADD CONSTRAINT "PhotoGroupProposal_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "PhotoGroupProposal" ADD CONSTRAINT "PhotoGroupProposal_productCreateBrandId_Vendor_id_fk" FOREIGN KEY ("productCreateBrandId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "PhotoGroupProposal" ADD CONSTRAINT "PhotoGroupProposal_inventoryLocationId_Location_id_fk" FOREIGN KEY ("inventoryLocationId") REFERENCES "Location"("id");--> statement-breakpoint
ALTER TABLE "PhotoGroupProposal" ADD CONSTRAINT "PhotoGroupProposal_inventoryOwnerPartyId_LedgerParty_id_fk" FOREIGN KEY ("inventoryOwnerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "PhotoGroupProposal" ADD CONSTRAINT "PhotoGroupProposal_productCreateCategoryId_fk" FOREIGN KEY ("productCreateCategoryId") REFERENCES "ProductCategory"("id");--> statement-breakpoint
ALTER TABLE "PhotoRunImage" ADD CONSTRAINT "PhotoRunImage_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "PhotoRunImage" ADD CONSTRAINT "PhotoRunImage_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES "Image"("id");--> statement-breakpoint
ALTER TABLE "RunControlEvent" ADD CONSTRAINT "RunControlEvent_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "RunOperation" ADD CONSTRAINT "RunOperation_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id");--> statement-breakpoint
ALTER TABLE "RunPushRegistration" ADD CONSTRAINT "RunPushRegistration_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "RunPushRegistration" ADD CONSTRAINT "RunPushRegistration_deviceId_DeviceInstall_id_fk" FOREIGN KEY ("deviceId") REFERENCES "DeviceInstall"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "RunStep" ADD CONSTRAINT "RunStep_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ShipmentItem" ADD CONSTRAINT "ShipmentItem_shipmentId_Shipment_id_fk" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ShipmentItem" ADD CONSTRAINT "ShipmentItem_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ShipmentItem" ADD CONSTRAINT "ShipmentItem_expenseId_Expense_id_fk" FOREIGN KEY ("expenseId") REFERENCES "Expense"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ShipmentObservation" ADD CONSTRAINT "ShipmentObservation_shipmentId_Shipment_id_fk" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id");--> statement-breakpoint
ALTER TABLE "ShipmentObservation" ADD CONSTRAINT "ShipmentObservation_sourceCaptureId_ShipmentSourceCapture_id_fk" FOREIGN KEY ("sourceCaptureId") REFERENCES "ShipmentSourceCapture"("id");--> statement-breakpoint
ALTER TABLE "ShipmentObservation" ADD CONSTRAINT "ShipmentObservation_sourcePackageId_ShipmentSourcePackage_id_fk" FOREIGN KEY ("sourcePackageId") REFERENCES "ShipmentSourcePackage"("id");--> statement-breakpoint
ALTER TABLE "ShipmentObservation" ADD CONSTRAINT "ShipmentObservation_supersededById_ShipmentObservation_id_fk" FOREIGN KEY ("supersededById") REFERENCES "ShipmentObservation"("id");--> statement-breakpoint
ALTER TABLE "ShipmentObservationCapture" ADD CONSTRAINT "ShipmentObservationCapture_observationId_ShipmentObservation_id" FOREIGN KEY ("observationId") REFERENCES "ShipmentObservation"("id");--> statement-breakpoint
ALTER TABLE "ShipmentObservationCapture" ADD CONSTRAINT "ShipmentObservationCapture_captureId_ShipmentSourceCapture_id_f" FOREIGN KEY ("captureId") REFERENCES "ShipmentSourceCapture"("id");--> statement-breakpoint
ALTER TABLE "ShipmentSourceCapture" ADD CONSTRAINT "ShipmentSourceCapture_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES "Email"("id");--> statement-breakpoint
ALTER TABLE "ShipmentSourceCapture" ADD CONSTRAINT "ShipmentSourceCapture_shopOrderId_ShopOrder_id_fk" FOREIGN KEY ("shopOrderId") REFERENCES "ShopOrder"("id");--> statement-breakpoint
ALTER TABLE "ShipmentSourceCapture" ADD CONSTRAINT "ShipmentSourceCapture_actorUserId_user_id_fk" FOREIGN KEY ("actorUserId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "ShipmentSourcePackage" ADD CONSTRAINT "ShipmentSourcePackage_shipmentId_Shipment_id_fk" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id");--> statement-breakpoint
ALTER TABLE "ShipmentTrackingLink" ADD CONSTRAINT "ShipmentTrackingLink_emailId_Email_id_fk" FOREIGN KEY ("emailId") REFERENCES "Email"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ShipmentTrackingLink" ADD CONSTRAINT "ShipmentTrackingLink_shipmentId_Shipment_id_fk" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ShipmentTrackingLink" ADD CONSTRAINT "ShipmentTrackingLink_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ShipmentTrackingRegistration" ADD CONSTRAINT "ShipmentTrackingRegistration_shipmentId_Shipment_id_fk" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "EmailReadSnapshot" ADD CONSTRAINT "EmailReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId","kind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ExpenseReadSnapshot" ADD CONSTRAINT "ExpenseReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId","kind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "InventoryReadSnapshot" ADD CONSTRAINT "InventoryReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId","kind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "LocationReadSnapshot" ADD CONSTRAINT "LocationReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId","kind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ProductReadSnapshot" ADD CONSTRAINT "ProductReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId","kind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ProjectReadSnapshot" ADD CONSTRAINT "ProjectReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId","kind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ShipmentReadSnapshot" ADD CONSTRAINT "ShipmentReadSnapshot_entityId_kind_Entity_id_kind_fk" FOREIGN KEY ("entityId","kind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint

-- Neon diagnostics are host-specific; local PostgreSQL has no neon extension.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'neon') THEN
    CREATE EXTENSION IF NOT EXISTS neon;
  ELSE
    RAISE NOTICE 'Skipping neon diagnostics: extension unavailable on this host';
  END IF;
END
$$;

-- Fresh-install system identity and Generic Brand with its indexed address.
INSERT INTO public."user" (id, name, email, email_verified, created_at, updated_at)
VALUES ('cubby-system', 'Cubby system', 'cubby-system@system.invalid', false, now(), now());

INSERT INTO public."Entity" (id, kind, shortcode)
VALUES (md5('cubby:vendor:generic-unbranded')::uuid, 'vendor', 'VEN-22222');

INSERT INTO public."Vendor" (id, shortcode, name, "systemKey")
SELECT id, shortcode, 'Generic / Unbranded', 'generic-unbranded'
FROM public."Entity" WHERE id = md5('cubby:vendor:generic-unbranded')::uuid;--> statement-breakpoint

CREATE OR REPLACE FUNCTION cubby_guard_generic_brand() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'Vendor' THEN
    IF OLD."systemKey" IS NOT NULL AND (TG_OP = 'DELETE' OR NEW IS DISTINCT FROM OLD) THEN
      RAISE EXCEPTION 'System Generic / Unbranded Brand cannot be changed, deleted or merged';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW."systemKey" IS DISTINCT FROM OLD."systemKey" THEN
      RAISE EXCEPTION 'Vendor system designation cannot be changed';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  -- includes-deleted: system designation forbids these roles even for a tombstoned identity.
  IF EXISTS (SELECT 1 FROM "Vendor" WHERE id = NEW."vendorId" AND "systemKey" = 'generic-unbranded') THEN
    RAISE EXCEPTION 'Generic / Unbranded may only be assigned as a Product Brand';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Vendor_protect_generic_brand" BEFORE UPDATE OR DELETE ON "Vendor"
FOR EACH ROW EXECUTE FUNCTION cubby_guard_generic_brand();
CREATE TRIGGER "Purchase_reject_generic_seller" BEFORE INSERT OR UPDATE OF "vendorId" ON "Purchase"
FOR EACH ROW EXECUTE FUNCTION cubby_guard_generic_brand();
CREATE TRIGGER "VendorAccount_reject_generic_seller" BEFORE INSERT OR UPDATE OF "vendorId" ON "VendorAccount"
FOR EACH ROW EXECUTE FUNCTION cubby_guard_generic_brand();
CREATE TRIGGER "ExternalSource_reject_generic_issuer" BEFORE INSERT OR UPDATE OF "vendorId" ON "ExternalSource"
FOR EACH ROW EXECUTE FUNCTION cubby_guard_generic_brand();


ALTER TABLE "Location" DROP CONSTRAINT IF EXISTS "Location_classification_type_productId_check";
ALTER TABLE "Location" ADD CONSTRAINT "Location_classification_type_productId_check" CHECK (("type" NOT IN ('furniture') OR "productId" IS NOT NULL));
ALTER TABLE "Expense" DROP CONSTRAINT IF EXISTS "Expense_classification_lineKind_productId_check";
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_classification_lineKind_productId_check" CHECK (("lineKind" NOT IN ('unclassified', 'tax', 'shipping', 'discount', 'fee', 'tip', 'other_adjustment') OR "productId" IS NULL));
ALTER TABLE "Expense" DROP CONSTRAINT IF EXISTS "Expense_classification_lineKind_spendingCategoryId_check";
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_classification_lineKind_spendingCategoryId_check" CHECK (("lineKind" NOT IN ('unclassified', 'tax', 'shipping', 'discount', 'fee', 'tip', 'other_adjustment') OR "spendingCategoryId" IS NULL));
ALTER TABLE "Expense" DROP CONSTRAINT IF EXISTS "Expense_classification_lineKind_projectId_check";
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_classification_lineKind_projectId_check" CHECK (("lineKind" NOT IN ('unclassified', 'tax', 'shipping', 'discount', 'fee', 'tip', 'other_adjustment') OR "projectId" IS NULL));
ALTER TABLE "Expense" DROP CONSTRAINT IF EXISTS "Expense_classification_lineBasis_productId_check";
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_classification_lineBasis_productId_check" CHECK (("lineBasis" NOT IN ('allocation') OR "productId" IS NULL));


CREATE OR REPLACE FUNCTION search_name_prefixes(names text[]) RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
  WITH prefixes AS MATERIALIZED (
    SELECT DISTINCT left(lower(value), 200) AS value
    FROM unnest(names) AS n(value)
    WHERE value IS NOT NULL AND value <> ''
    LIMIT 1025
  )
  SELECT CASE WHEN count(*) > 1024 THEN NULL
    ELSE array_to_tsvector(coalesce(array_agg(value), ARRAY[]::text[])) END
  FROM prefixes
$$;
CREATE INDEX IF NOT EXISTS "SearchDocument_name_prefix_gin_idx"
  ON "SearchDocument" USING gin(search_name_prefixes(aliases || keywords))
  WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "SearchDocument_name_prefix_overflow_idx"
  ON "SearchDocument" (id)
  WHERE "deletedAt" IS NULL AND search_name_prefixes(aliases || keywords) IS NULL;



CREATE OR REPLACE FUNCTION name_match_keys(names text[]) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
  SELECT coalesce(array_agg(lower(value)), ARRAY[]::text[]) FROM unnest(names) AS n(value)
$$;


CREATE OR REPLACE FUNCTION shipment_event_day(event jsonb) RETURNS date
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF event->>'timeBasis' = 'estimate' THEN RETURN NULL; END IF;
  IF event->'time'->>'kind' = 'instant' THEN
    RETURN ((event->'time'->>'value')::timestamptz AT TIME ZONE 'America/Los_Angeles')::date;
  ELSIF event->'time'->>'kind' IN ('date', 'local') AND
      event->'time'->>'value' ~ '^\d{4}-\d{2}-\d{2}($|T)' THEN
    RETURN left(event->'time'->>'value', 10)::date;
  END IF;
  RETURN NULL;
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION shipment_carrier_key(code text) RETURNS text
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE identities AS (
    SELECT id, "mergedIntoId" FROM "Entity" WHERE shortcode = code AND kind = 'vendor'
    UNION ALL
    SELECT e.id, e."mergedIntoId" FROM "Entity" e JOIN identities i ON e.id = i."mergedIntoId"
  ) SELECT id::text FROM identities WHERE "mergedIntoId" IS NULL LIMIT 1
$$;

-- Match the USPS package suffix without rewriting the label or original captures.
CREATE OR REPLACE FUNCTION shipment_tracking_key(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT regexp_replace(upper(regexp_replace(value, '[[:space:]]', '', 'g')),
    '^420[0-9]{5}(?:[0-9]{4})?(9[1-5](?:[0-9]{18,20}|[0-9]{24}))$', '\1');
$$;

CREATE OR REPLACE FUNCTION shipment_tracking_refs(p_id uuid) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'trackingNumber', shipment_tracking_key(r.number),
    'carrier', shipment_carrier_key(r.carrier))), '[]'::jsonb)
  FROM "Shipment" s LEFT JOIN "Vendor" v ON v.id = s."carrierId"
  CROSS JOIN LATERAL (
    SELECT s."trackingNumber" AS number, v.shortcode AS carrier
    UNION ALL
    SELECT ref->>'trackingNumber', ref->>'carrierId'
    FROM jsonb_array_elements(s."extraTrackingNumbers") ref
  ) r WHERE s.id = p_id AND nullif(regexp_replace(r.number, '[[:space:]]', '', 'g'), '') IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION shipment_identity_window(p_id uuid)
RETURNS TABLE(first_day date, last_day date) LANGUAGE sql STABLE AS $$
  SELECT coalesce(min(shipment_event_day(o.event)), min(n.day)),
    coalesce(max(shipment_event_day(o.event)), max(n.day))
  FROM "ShipmentObservation" o
  JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
  LEFT JOIN "Email" e ON e.id = c."emailId"
  CROSS JOIN LATERAL (SELECT CASE
    WHEN c.source->>'kind' = 'email' THEN (e."receivedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::date
    WHEN c.source->>'kind' IN ('sms_export', 'sms_message') THEN shipment_event_day(jsonb_build_object('time', c.source->'sentAt'))
    END AS day) n
  WHERE o."shipmentId" = p_id AND o."supersededById" IS NULL
$$;

CREATE OR REPLACE FUNCTION shipment_identity_candidates(p_refs jsonb, p_first date, p_last date)
RETURNS TABLE(id uuid, shortcode text, purchase_id uuid, first_day date, last_day date, carrier_conflict boolean)
LANGUAGE sql STABLE AS $$
  SELECT s.id, s.shortcode, s."purchaseId", w.first_day, w.last_day,
    bool_or(a->>'carrier' IS NOT NULL AND b->>'carrier' IS NOT NULL AND a->>'carrier' <> b->>'carrier')
      AND NOT coalesce(bool_or(a->>'carrier' = b->>'carrier'), false)
  FROM "Shipment" s
  CROSS JOIN LATERAL shipment_identity_window(s.id) w
  CROSS JOIN LATERAL jsonb_array_elements(shipment_tracking_refs(s.id)) a
  CROSS JOIN jsonb_array_elements(p_refs) b
  WHERE s."deletedAt" IS NULL AND a->>'trackingNumber' = shipment_tracking_key(b->>'trackingNumber')
    AND (p_first IS NULL OR w.first_day IS NULL OR
      (p_first <= w.last_day + 60 AND w.first_day <= p_last + 60))
  GROUP BY s.id, s.shortcode, s."purchaseId", w.first_day, w.last_day
$$;

CREATE OR REPLACE FUNCTION shipment_identity_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('shipment-evidence-intake', 0));
  -- Advisory locks alone cannot refresh REPEATABLE READ snapshots. Updating a
  -- shared row forces stale snapshots to abort instead of admitting duplicates.
  IF current_setting('cubby.shipment_identity_locked', true) IS DISTINCT FROM txid_current()::text THEN
    INSERT INTO "ShipmentIdentityLock" (key, revision) VALUES ('tracking', 1)
      ON CONFLICT (key) DO UPDATE SET revision = "ShipmentIdentityLock".revision + 1;
    PERFORM set_config('cubby.shipment_identity_locked', txid_current()::text, true);
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION shipment_identity_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE p_id uuid; ids uuid[]; refs jsonb; w record; other record;
BEGIN
  -- Metadata edits and unchanged replays cannot introduce another identity.
  -- Legacy evidence remains correctable without freezing Purchase/purpose/notes.
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'Shipment' THEN
      IF (NEW."carrierId", NEW."trackingNumber", NEW."extraTrackingNumbers", NEW."deletedAt")
        IS NOT DISTINCT FROM (OLD."carrierId", OLD."trackingNumber", OLD."extraTrackingNumbers", OLD."deletedAt") THEN RETURN NULL; END IF;
    ELSIF (NEW.event, NEW."shipmentId", NEW."supersededById")
      IS NOT DISTINCT FROM (OLD.event, OLD."shipmentId", OLD."supersededById") THEN RETURN NULL;
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'Shipment' THEN ids := ARRAY[NEW.id];
  ELSIF TG_OP = 'UPDATE' THEN ids := ARRAY[NEW."shipmentId", OLD."shipmentId"];
  ELSIF TG_OP = 'DELETE' THEN ids := ARRAY[OLD."shipmentId"];
  ELSE ids := ARRAY[NEW."shipmentId"]; END IF;
  FOR p_id IN SELECT DISTINCT value FROM unnest(ids) value
  LOOP
    IF NOT EXISTS (SELECT 1 FROM "Shipment" s WHERE s.id = p_id AND s."deletedAt" IS NULL) THEN CONTINUE; END IF;
    refs := shipment_tracking_refs(p_id);
    IF jsonb_array_length(refs) = 0 THEN CONTINUE; END IF;
    SELECT * INTO w FROM shipment_identity_window(p_id);
    IF w.first_day IS NULL OR w.last_day - w.first_day > 60 THEN
      RAISE EXCEPTION 'Shipment tracking identity requires source-event dates within 60 days'
        USING ERRCODE = '23514', CONSTRAINT = 'Shipment_tracking_period_check';
    END IF;
    SELECT * INTO other FROM shipment_identity_candidates(refs, w.first_day, w.last_day)
      WHERE id <> p_id AND NOT carrier_conflict LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'Shipment tracking identity conflicts with %; resolve or merge its retained evidence', other.shortcode
        USING ERRCODE = '23505', CONSTRAINT = 'Shipment_tracking_period_unique';
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS "Shipment_identity_lock" ON "Shipment";
CREATE TRIGGER "Shipment_identity_lock" BEFORE INSERT OR UPDATE OR DELETE ON "Shipment"
  FOR EACH ROW EXECUTE FUNCTION shipment_identity_lock();
DROP TRIGGER IF EXISTS "ShipmentObservation_identity_lock" ON "ShipmentObservation";
CREATE TRIGGER "ShipmentObservation_identity_lock" BEFORE INSERT OR UPDATE OR DELETE ON "ShipmentObservation"
  FOR EACH ROW EXECUTE FUNCTION shipment_identity_lock();
DROP TRIGGER IF EXISTS "Shipment_tracking_period_unique" ON "Shipment";
CREATE CONSTRAINT TRIGGER "Shipment_tracking_period_unique" AFTER INSERT OR UPDATE ON "Shipment"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shipment_identity_check();
DROP TRIGGER IF EXISTS "ShipmentObservation_tracking_period_unique" ON "ShipmentObservation";
CREATE CONSTRAINT TRIGGER "ShipmentObservation_tracking_period_unique" AFTER INSERT OR UPDATE OR DELETE ON "ShipmentObservation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shipment_identity_check();


ALTER TABLE "Decision" DROP CONSTRAINT IF EXISTS "Decision_retired_link_shape_check";
ALTER TABLE "Decision" ADD CONSTRAINT "Decision_retired_link_shape_check" CHECK (
  "subject" NOT LIKE 'connection/%'
  AND NOT ("subject" LIKE 'emailEvent:%' AND "field" = 'purchaseId')
  AND NOT ("subject" LIKE 'email:%' AND "field" = 'purchaseId')
  AND ("field" NOT LIKE 'link:%' OR split_part("field", ':', 3) <> '')
) NOT VALID;



CREATE FUNCTION cubby_move_order_scope_keys(moves jsonb) RETURNS void
LANGUAGE plpgsql AS $order_move$
BEGIN
CREATE TEMP TABLE order_scope_move ON COMMIT DROP AS
SELECT * FROM jsonb_to_recordset(moves)
  AS mapping(old_key text, tuple_key text, mapping_class text, new_key text)
WHERE old_key <> new_key;
CREATE UNIQUE INDEX ON order_scope_move (old_key);
CREATE UNIQUE INDEX ON order_scope_move (new_key);
ANALYZE order_scope_move;
CREATE TEMP TABLE order_key_move ON COMMIT DROP AS
SELECT prefix || old_key AS old_key, prefix || new_key AS new_key
FROM order_scope_move
CROSS JOIN unnest(ARRAY[
  '', 'purchaseEvent:', 'decision:', 'decision:purchaseEvent:',
  'scope-decision:purchaseEvent:', 'drift:purchaseEvent:',
  'decision:drift:purchaseEvent:', 'owned:purchaseEvent:', 'binding:event:',
  'baseline:empty:purchaseEvent:', 'binding:event:baseline:empty:purchaseEvent:'
]) AS prefix
WHERE old_key <> new_key
UNION ALL
SELECT '["purchaseEvent",' || to_json(old_key)::text || ']',
       '["purchaseEvent",' || to_json(new_key)::text || ']'
FROM order_scope_move WHERE old_key <> new_key;
CREATE UNIQUE INDEX ON order_key_move (old_key);
ANALYZE order_key_move;
CREATE OR REPLACE FUNCTION pg_temp.order_rekey_text(value text) RETURNS text
LANGUAGE sql STABLE STRICT AS $$
  SELECT coalesce((SELECT m.new_key FROM pg_temp.order_key_move m WHERE m.old_key = value), value)
$$;
-- Rewrite references in live inputs, preserving list order, receipts and history.
CREATE OR REPLACE FUNCTION pg_temp.order_rekey_json(value jsonb) RETURNS jsonb
LANGUAGE sql STABLE STRICT AS $$
  SELECT CASE jsonb_typeof(value)
    WHEN 'string' THEN to_jsonb(pg_temp.order_rekey_text(value #>> '{}'))
    WHEN 'array' THEN coalesce((
      SELECT jsonb_agg(pg_temp.order_rekey_json(entry) ORDER BY ord)
      FROM jsonb_array_elements(value) WITH ORDINALITY items(entry, ord)
    ), '[]'::jsonb)
    WHEN 'object' THEN coalesce((
      SELECT jsonb_object_agg(key, pg_temp.order_rekey_json(entry))
      FROM jsonb_each(value) fields(key, entry)
    ), '{}'::jsonb)
    ELSE value END
$$;
UPDATE "SourceOrderObservation" o SET "factKeys" = ARRAY(
  SELECT DISTINCT pg_temp.order_rekey_text(fact.key) FROM unnest(o."factKeys") AS fact(key) ORDER BY 1)
WHERE o."factKeys" && ARRAY(SELECT old_key FROM order_key_move);
UPDATE "Decision" d SET subject = least(pg_temp.order_rekey_text(d.subject),
    coalesce(pg_temp.order_rekey_text(d.other), pg_temp.order_rekey_text(d.subject))),
  other = CASE WHEN d.other IS NOT NULL THEN greatest(pg_temp.order_rekey_text(d.subject), pg_temp.order_rekey_text(d.other)) END,
  slot = CASE WHEN d.other IS NOT NULL THEN greatest(pg_temp.order_rekey_text(d.subject), pg_temp.order_rekey_text(d.other))
    ELSE pg_temp.order_rekey_text(d.slot) END,
  field = pg_temp.order_rekey_text(d.field),
  "proposalHash" = pg_temp.order_rekey_text(d."proposalHash"),
  value = pg_temp.order_rekey_json(d.value)
FROM (
  SELECT d.id FROM "Decision" d JOIN order_key_move m ON m.old_key = d.subject
  UNION
  SELECT d.id FROM "Decision" d JOIN order_key_move m ON m.old_key = d.other
) affected
WHERE d.id = affected.id;
-- A Sweep stores a closed roster, plus the scope addresses already visited.
-- Carry its roster in the existing order so its numeric cursor stays valid.
CREATE TEMP TABLE order_sweep_run ON COMMIT DROP AS
SELECT id, input, pg_temp.order_rekey_json(input) AS successor
FROM "Run" WHERE purpose = 'sweep' AND status IN ('queued', 'running', 'paused', 'paused_auth');
CREATE TEMP TABLE order_sweep_step ON COMMIT DROP AS
SELECT s."runId", s.key, s.cursor, pg_temp.order_rekey_json(s.cursor) AS successor
FROM "RunStep" s JOIN order_sweep_run r ON r.id = s."runId"
WHERE s.key = 'reconcile_records' AND jsonb_typeof(s.cursor) = 'object';
UPDATE "Run" r SET input = move.successor FROM order_sweep_run move
WHERE r.id = move.id AND r.input IS DISTINCT FROM move.successor;
UPDATE "RunStep" s SET cursor = move.successor FROM order_sweep_step move
WHERE s."runId" = move."runId" AND s.key = move.key AND s.cursor IS DISTINCT FROM move.successor;
-- Read the canonical discovery roster while the accepted occurrence keeps its
-- own keys. Merchant payment lookups can follow the surviving Vendor while
-- accepted payment scopes retain their independent bank bindings.
UPDATE "SourceOrderObservation" o SET "factKeys" = ARRAY(
  SELECT DISTINCT fact.key FROM (
    SELECT unnest(o."factKeys")
    UNION ALL
    SELECT m.tuple_key FROM order_scope_move m
    WHERE m.mapping_class = 'keyed' AND m.new_key <> m.tuple_key AND o."factKeys" @> ARRAY[m.new_key]
    UNION ALL
    SELECT 'payment:order:' || substr(m.tuple_key, length('order:vendor:') + 1) FROM order_scope_move m
    WHERE m.mapping_class = 'keyed' AND o."factKeys" @> ARRAY[m.new_key]
  ) AS fact(key) ORDER BY 1)
WHERE o."factKeys" && ARRAY(SELECT new_key FROM order_scope_move WHERE mapping_class = 'keyed');
DROP TABLE order_sweep_step, order_sweep_run, order_key_move, order_scope_move;
END
$order_move$;
CREATE FUNCTION cubby_normalized_order_id("orderId" text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $order_id$
  SELECT upper(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace("orderId", '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){0,3}(?:id|no\.?|number|num)[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*[:#][\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*', '', 'i'), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*(?:[A-Za-z][A-Za-z.]*[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+){1,3}#[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*', '', 'i'), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$', '', 'g'), '^#+', ''), '^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$', '', 'g') COLLATE "und-x-icu")
$order_id$;
CREATE FUNCTION cubby_guard_purchase_order_identity() RETURNS trigger LANGUAGE plpgsql AS $identity$
DECLARE
  printed text := cubby_normalized_order_id(NEW."orderId");
BEGIN
  IF NEW."deletedAt" IS NOT NULL OR NEW."vendorId" IS NULL OR nullif(printed, '') IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."deletedAt" IS NULL AND OLD."vendorId" = NEW."vendorId"
    AND cubby_normalized_order_id(OLD."orderId") = printed THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT FROM "Purchase" self WHERE self.id = NEW.id AND self."deletedAt" IS NULL
      AND self."vendorId" = NEW."vendorId" AND cubby_normalized_order_id(self."orderId") = printed
  ) THEN
    RETURN NEW;
  END IF;
  -- A VOLATILE trigger reads a fresh snapshot after the lock at READ COMMITTED.
  -- Reject a stale-snapshot transaction before it can admit a second identity.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Order identity writes require read committed' USING ERRCODE = 'serialization_failure';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('vendor-order:' || NEW."vendorId" || ':' || printed, 0));
  IF EXISTS (
    SELECT FROM "Purchase" p WHERE p."vendorId" = NEW."vendorId" AND p.id <> NEW.id
      AND p."orderId" IS NOT NULL AND p."deletedAt" IS NULL
      AND md5(cubby_normalized_order_id(p."orderId")) = md5(printed)
      AND cubby_normalized_order_id(p."orderId") = printed
  ) AND NOT EXISTS (
    SELECT FROM "Purchase" p JOIN LATERAL (
      SELECT d.kind, d."actorKind" FROM "Decision" d
      WHERE d.channel = 'identity'
        AND d.subject = least('purchase:' || p.id, 'purchase:' || NEW.id)
        AND d.slot = greatest('purchase:' || p.id, 'purchase:' || NEW.id)
      ORDER BY d.at DESC, d.id DESC LIMIT 1
    ) choice ON choice.kind = 'distinct' AND choice."actorKind" = 'member'
    WHERE p."vendorId" = NEW."vendorId" AND p.id <> NEW.id
      AND p."orderId" IS NOT NULL AND p."deletedAt" IS NULL
      AND md5(cubby_normalized_order_id(p."orderId")) = md5(printed)
      AND cubby_normalized_order_id(p."orderId") = printed
  ) THEN
    RAISE EXCEPTION 'This Vendor and printed order ID already have a Purchase'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'Purchase_vendor_order_identity';
  END IF;
  RETURN NEW;
END
$identity$;
CREATE CONSTRAINT TRIGGER "Purchase_vendor_order_identity" AFTER INSERT OR UPDATE ON "Purchase"
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cubby_guard_purchase_order_identity();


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

CREATE OR REPLACE TRIGGER "AiAnalysis_derived_capture_insert" AFTER INSERT ON "AiAnalysis" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
CREATE OR REPLACE TRIGGER "AiAnalysis_derived_capture_update" AFTER UPDATE ON "AiAnalysis" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
CREATE OR REPLACE TRIGGER "AiAnalysis_derived_capture_delete" AFTER DELETE ON "AiAnalysis" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');

CREATE OR REPLACE TRIGGER "Cookbook_derived_capture_insert" AFTER INSERT ON "Cookbook" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "Cookbook_derived_capture_update" AFTER UPDATE ON "Cookbook" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "Cookbook_derived_capture_delete" AFTER DELETE ON "Cookbook" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');

CREATE OR REPLACE TRIGGER "DataException_derived_capture_insert" AFTER INSERT ON "DataException" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
CREATE OR REPLACE TRIGGER "DataException_derived_capture_update" AFTER UPDATE ON "DataException" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
CREATE OR REPLACE TRIGGER "DataException_derived_capture_delete" AFTER DELETE ON "DataException" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');

CREATE OR REPLACE TRIGGER "Decision_derived_capture_insert" AFTER INSERT ON "Decision" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"value.emailId","value.eventId","value.purchaseId"}');
CREATE OR REPLACE TRIGGER "Decision_derived_capture_update" AFTER UPDATE ON "Decision" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"value.emailId","value.eventId","value.purchaseId"}');
CREATE OR REPLACE TRIGGER "Decision_derived_capture_delete" AFTER DELETE ON "Decision" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"value.emailId","value.eventId","value.purchaseId"}');

CREATE OR REPLACE TRIGGER "Device_derived_capture_insert" AFTER INSERT ON "Device" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "Device_derived_capture_update" AFTER UPDATE ON "Device" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "Device_derived_capture_delete" AFTER DELETE ON "Device" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');

CREATE OR REPLACE TRIGGER "Email_derived_capture_insert" AFTER INSERT ON "Email" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
CREATE OR REPLACE TRIGGER "Email_derived_capture_update" AFTER UPDATE ON "Email" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
CREATE OR REPLACE TRIGGER "Email_derived_capture_delete" AFTER DELETE ON "Email" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');

CREATE OR REPLACE TRIGGER "EmailCandidateObservation_derived_capture_insert" AFTER INSERT ON "EmailCandidateObservation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');
CREATE OR REPLACE TRIGGER "EmailCandidateObservation_derived_capture_update" AFTER UPDATE ON "EmailCandidateObservation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');
CREATE OR REPLACE TRIGGER "EmailCandidateObservation_derived_capture_delete" AFTER DELETE ON "EmailCandidateObservation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');

CREATE OR REPLACE TRIGGER "EmailClassificationObservation_derived_capture_insert" AFTER INSERT ON "EmailClassificationObservation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');
CREATE OR REPLACE TRIGGER "EmailClassificationObservation_derived_capture_update" AFTER UPDATE ON "EmailClassificationObservation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');
CREATE OR REPLACE TRIGGER "EmailClassificationObservation_derived_capture_delete" AFTER DELETE ON "EmailClassificationObservation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"emailId"}');

CREATE OR REPLACE TRIGGER "EntityAttachment_derived_capture_insert" AFTER INSERT ON "EntityAttachment" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId","imageId"}');
CREATE OR REPLACE TRIGGER "EntityAttachment_derived_capture_update" AFTER UPDATE ON "EntityAttachment" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId","imageId"}');
CREATE OR REPLACE TRIGGER "EntityAttachment_derived_capture_delete" AFTER DELETE ON "EntityAttachment" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId","imageId"}');

CREATE OR REPLACE TRIGGER "EntityExternalId_derived_capture_insert" AFTER INSERT ON "EntityExternalId" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
CREATE OR REPLACE TRIGGER "EntityExternalId_derived_capture_update" AFTER UPDATE ON "EntityExternalId" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');
CREATE OR REPLACE TRIGGER "EntityExternalId_derived_capture_delete" AFTER DELETE ON "EntityExternalId" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}');

CREATE OR REPLACE TRIGGER "EntityLink_derived_capture_insert" AFTER INSERT ON "EntityLink" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"fromEntityId","toEntityId"}');
CREATE OR REPLACE TRIGGER "EntityLink_derived_capture_update" AFTER UPDATE ON "EntityLink" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"fromEntityId","toEntityId"}');
CREATE OR REPLACE TRIGGER "EntityLink_derived_capture_delete" AFTER DELETE ON "EntityLink" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"fromEntityId","toEntityId"}');

CREATE OR REPLACE TRIGGER "Expense_derived_capture_insert" AFTER INSERT ON "Expense" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId","projectId","purchaseId"}');
CREATE OR REPLACE TRIGGER "Expense_derived_capture_update" AFTER UPDATE ON "Expense" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId","projectId","purchaseId"}');
CREATE OR REPLACE TRIGGER "Expense_derived_capture_delete" AFTER DELETE ON "Expense" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId","projectId","purchaseId"}');

CREATE OR REPLACE TRIGGER "ExpenseAttribution_derived_capture_insert" AFTER INSERT ON "ExpenseAttribution" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"expenseId"}');
CREATE OR REPLACE TRIGGER "ExpenseAttribution_derived_capture_update" AFTER UPDATE ON "ExpenseAttribution" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"expenseId"}');
CREATE OR REPLACE TRIGGER "ExpenseAttribution_derived_capture_delete" AFTER DELETE ON "ExpenseAttribution" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"expenseId"}');

CREATE OR REPLACE TRIGGER "FinancialAccount_derived_capture_insert" AFTER INSERT ON "FinancialAccount" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId","providerVendorId"}');
CREATE OR REPLACE TRIGGER "FinancialAccount_derived_capture_update" AFTER UPDATE ON "FinancialAccount" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId","providerVendorId"}');
CREATE OR REPLACE TRIGGER "FinancialAccount_derived_capture_delete" AFTER DELETE ON "FinancialAccount" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId","providerVendorId"}');

CREATE OR REPLACE TRIGGER "FinancialEvidenceAlias_derived_capture_insert" AFTER INSERT ON "FinancialEvidenceAlias" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"historicalTransactionId"}');
CREATE OR REPLACE TRIGGER "FinancialEvidenceAlias_derived_capture_update" AFTER UPDATE ON "FinancialEvidenceAlias" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"historicalTransactionId"}');
CREATE OR REPLACE TRIGGER "FinancialEvidenceAlias_derived_capture_delete" AFTER DELETE ON "FinancialEvidenceAlias" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"historicalTransactionId"}');

CREATE OR REPLACE TRIGGER "FinancialTransaction_derived_capture_insert" AFTER INSERT ON "FinancialTransaction" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerTransferId"}');
CREATE OR REPLACE TRIGGER "FinancialTransaction_derived_capture_update" AFTER UPDATE ON "FinancialTransaction" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerTransferId"}');
CREATE OR REPLACE TRIGGER "FinancialTransaction_derived_capture_delete" AFTER DELETE ON "FinancialTransaction" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerTransferId"}');

CREATE OR REPLACE TRIGGER "FinancialTransactionAllocation_derived_capture_insert" AFTER INSERT ON "FinancialTransactionAllocation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId","transactionId"}');
CREATE OR REPLACE TRIGGER "FinancialTransactionAllocation_derived_capture_update" AFTER UPDATE ON "FinancialTransactionAllocation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId","transactionId"}');
CREATE OR REPLACE TRIGGER "FinancialTransactionAllocation_derived_capture_delete" AFTER DELETE ON "FinancialTransactionAllocation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId","transactionId"}');

CREATE OR REPLACE TRIGGER "GardenEntry_derived_capture_insert" AFTER INSERT ON "GardenEntry" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "GardenEntry_derived_capture_update" AFTER UPDATE ON "GardenEntry" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "GardenEntry_derived_capture_delete" AFTER DELETE ON "GardenEntry" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "Image_derived_capture_insert" AFTER INSERT ON "Image" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Image_derived_capture_update" AFTER UPDATE ON "Image" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Image_derived_capture_delete" AFTER DELETE ON "Image" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "ImageDerivative_derived_capture_insert" AFTER INSERT ON "ImageDerivative" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"imageId"}');
CREATE OR REPLACE TRIGGER "ImageDerivative_derived_capture_update" AFTER UPDATE ON "ImageDerivative" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"imageId"}');
CREATE OR REPLACE TRIGGER "ImageDerivative_derived_capture_delete" AFTER DELETE ON "ImageDerivative" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"imageId"}');

CREATE OR REPLACE TRIGGER "ImageProcessingJob_derived_capture_insert" AFTER INSERT ON "ImageProcessingJob" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "ImageProcessingJob_derived_capture_update" AFTER UPDATE ON "ImageProcessingJob" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "ImageProcessingJob_derived_capture_delete" AFTER DELETE ON "ImageProcessingJob" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "ImageSighting_derived_capture_insert" AFTER INSERT ON "ImageSighting" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"imageId"}', '{}', '{"imageId"}');
CREATE OR REPLACE TRIGGER "ImageSighting_derived_capture_update" AFTER UPDATE ON "ImageSighting" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"imageId"}', '{}', '{"imageId"}');
CREATE OR REPLACE TRIGGER "ImageSighting_derived_capture_delete" AFTER DELETE ON "ImageSighting" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"imageId"}', '{}', '{"imageId"}');

CREATE OR REPLACE TRIGGER "ImportSourceClaim_derived_capture_insert" AFTER INSERT ON "ImportSourceClaim" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId"}');
CREATE OR REPLACE TRIGGER "ImportSourceClaim_derived_capture_update" AFTER UPDATE ON "ImportSourceClaim" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId"}');
CREATE OR REPLACE TRIGGER "ImportSourceClaim_derived_capture_delete" AFTER DELETE ON "ImportSourceClaim" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ledgerPartyId"}');

CREATE OR REPLACE TRIGGER "ImportSourceOrder_derived_capture_insert" AFTER INSERT ON "ImportSourceOrder" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId","sourceClaimId"}');
CREATE OR REPLACE TRIGGER "ImportSourceOrder_derived_capture_update" AFTER UPDATE ON "ImportSourceOrder" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId","sourceClaimId"}');
CREATE OR REPLACE TRIGGER "ImportSourceOrder_derived_capture_delete" AFTER DELETE ON "ImportSourceOrder" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId","sourceClaimId"}');

CREATE OR REPLACE TRIGGER "ImportSourceProduct_derived_capture_insert" AFTER INSERT ON "ImportSourceProduct" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId","sourceOrderId"}');
CREATE OR REPLACE TRIGGER "ImportSourceProduct_derived_capture_update" AFTER UPDATE ON "ImportSourceProduct" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId","sourceOrderId"}');
CREATE OR REPLACE TRIGGER "ImportSourceProduct_derived_capture_delete" AFTER DELETE ON "ImportSourceProduct" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId","sourceOrderId"}');

CREATE OR REPLACE TRIGGER "Ingredient_derived_capture_insert" AFTER INSERT ON "Ingredient" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Ingredient_derived_capture_update" AFTER UPDATE ON "Ingredient" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Ingredient_derived_capture_delete" AFTER DELETE ON "Ingredient" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "InventoryEntry_derived_capture_insert" AFTER INSERT ON "InventoryEntry" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"locationId","productId"}');
CREATE OR REPLACE TRIGGER "InventoryEntry_derived_capture_update" AFTER UPDATE ON "InventoryEntry" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"locationId","productId"}');
CREATE OR REPLACE TRIGGER "InventoryEntry_derived_capture_delete" AFTER DELETE ON "InventoryEntry" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"locationId","productId"}');

CREATE OR REPLACE TRIGGER "LedgerParty_derived_capture_insert" AFTER INSERT ON "LedgerParty" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "LedgerParty_derived_capture_update" AFTER UPDATE ON "LedgerParty" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "LedgerParty_derived_capture_delete" AFTER DELETE ON "LedgerParty" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "LedgerTransfer_derived_capture_insert" AFTER INSERT ON "LedgerTransfer" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "LedgerTransfer_derived_capture_update" AFTER UPDATE ON "LedgerTransfer" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "LedgerTransfer_derived_capture_delete" AFTER DELETE ON "LedgerTransfer" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "Location_derived_capture_insert" AFTER INSERT ON "Location" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentId","productId"}');
CREATE OR REPLACE TRIGGER "Location_derived_capture_update" AFTER UPDATE ON "Location" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentId","productId"}');
CREATE OR REPLACE TRIGGER "Location_derived_capture_delete" AFTER DELETE ON "Location" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentId","productId"}');

CREATE OR REPLACE TRIGGER "Meal_derived_capture_insert" AFTER INSERT ON "Meal" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Meal_derived_capture_update" AFTER UPDATE ON "Meal" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Meal_derived_capture_delete" AFTER DELETE ON "Meal" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "MealFoodEntry_derived_capture_insert" AFTER INSERT ON "MealFoodEntry" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"amountUnit","amountValue","deletedAt","intakeIntent","mealId","nutrients","productId"}', '{}', '{"mealId","productId"}');
CREATE OR REPLACE TRIGGER "MealFoodEntry_derived_capture_update" AFTER UPDATE ON "MealFoodEntry" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"amountUnit","amountValue","deletedAt","intakeIntent","mealId","nutrients","productId"}', '{}', '{"mealId","productId"}');
CREATE OR REPLACE TRIGGER "MealFoodEntry_derived_capture_delete" AFTER DELETE ON "MealFoodEntry" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"amountUnit","amountValue","deletedAt","intakeIntent","mealId","nutrients","productId"}', '{}', '{"mealId","productId"}');

CREATE OR REPLACE TRIGGER "MealRecipe_derived_capture_insert" AFTER INSERT ON "MealRecipe" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"mealId","recipeId"}');
CREATE OR REPLACE TRIGGER "MealRecipe_derived_capture_update" AFTER UPDATE ON "MealRecipe" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"mealId","recipeId"}');
CREATE OR REPLACE TRIGGER "MealRecipe_derived_capture_delete" AFTER DELETE ON "MealRecipe" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"mealId","recipeId"}');

CREATE OR REPLACE TRIGGER "MealRecipePortion_derived_capture_insert" AFTER INSERT ON "MealRecipePortion" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","mealId","mealRecipeId"}', '{}', '{"mealId"}');
CREATE OR REPLACE TRIGGER "MealRecipePortion_derived_capture_update" AFTER UPDATE ON "MealRecipePortion" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","mealId","mealRecipeId"}', '{}', '{"mealId"}');
CREATE OR REPLACE TRIGGER "MealRecipePortion_derived_capture_delete" AFTER DELETE ON "MealRecipePortion" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","mealId","mealRecipeId"}', '{}', '{"mealId"}');

CREATE OR REPLACE TRIGGER "OrderMail_derived_capture_insert" AFTER INSERT ON "OrderMail" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "OrderMail_derived_capture_update" AFTER UPDATE ON "OrderMail" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "OrderMail_derived_capture_delete" AFTER DELETE ON "OrderMail" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "OrderMailAttachment_derived_capture_insert" AFTER INSERT ON "OrderMailAttachment" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
CREATE OR REPLACE TRIGGER "OrderMailAttachment_derived_capture_update" AFTER UPDATE ON "OrderMailAttachment" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
CREATE OR REPLACE TRIGGER "OrderMailAttachment_derived_capture_delete" AFTER DELETE ON "OrderMailAttachment" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');

CREATE OR REPLACE TRIGGER "OrderMailEvent_derived_capture_insert" AFTER INSERT ON "OrderMailEvent" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
CREATE OR REPLACE TRIGGER "OrderMailEvent_derived_capture_update" AFTER UPDATE ON "OrderMailEvent" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');
CREATE OR REPLACE TRIGGER "OrderMailEvent_derived_capture_delete" AFTER DELETE ON "OrderMailEvent" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"orderMailId"}');

CREATE OR REPLACE TRIGGER "PhotoGroupProposal_derived_capture_insert" AFTER INSERT ON "PhotoGroupProposal" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"productId","state"}', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "PhotoGroupProposal_derived_capture_update" AFTER UPDATE ON "PhotoGroupProposal" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"productId","state"}', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "PhotoGroupProposal_derived_capture_delete" AFTER DELETE ON "PhotoGroupProposal" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"productId","state"}', '{}', '{"productId"}');

CREATE OR REPLACE TRIGGER "PhotoRunImage_derived_capture_insert" AFTER INSERT ON "PhotoRunImage" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"runId"}');
CREATE OR REPLACE TRIGGER "PhotoRunImage_derived_capture_update" AFTER UPDATE ON "PhotoRunImage" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"runId"}');
CREATE OR REPLACE TRIGGER "PhotoRunImage_derived_capture_delete" AFTER DELETE ON "PhotoRunImage" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"runId"}');

CREATE OR REPLACE TRIGGER "Plant_derived_capture_insert" AFTER INSERT ON "Plant" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Plant_derived_capture_update" AFTER UPDATE ON "Plant" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Plant_derived_capture_delete" AFTER DELETE ON "Plant" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "Planting_derived_capture_insert" AFTER INSERT ON "Planting" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"plantId","sourceProductId"}');
CREATE OR REPLACE TRIGGER "Planting_derived_capture_update" AFTER UPDATE ON "Planting" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"plantId","sourceProductId"}');
CREATE OR REPLACE TRIGGER "Planting_derived_capture_delete" AFTER DELETE ON "Planting" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"plantId","sourceProductId"}');

CREATE OR REPLACE TRIGGER "Product_derived_capture_insert" AFTER INSERT ON "Product" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"brandId","categoryId","growsPlantId","ingredientId"}');
CREATE OR REPLACE TRIGGER "Product_derived_capture_update" AFTER UPDATE ON "Product" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"brandId","categoryId","growsPlantId","ingredientId"}');
CREATE OR REPLACE TRIGGER "Product_derived_capture_delete" AFTER DELETE ON "Product" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"brandId","categoryId","growsPlantId","ingredientId"}');

CREATE OR REPLACE TRIGGER "ProductCategory_derived_capture_insert" AFTER INSERT ON "ProductCategory" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "ProductCategory_derived_capture_update" AFTER UPDATE ON "ProductCategory" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "ProductCategory_derived_capture_delete" AFTER DELETE ON "ProductCategory" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "ProductUnitMapping_derived_capture_insert" AFTER INSERT ON "ProductUnitMapping" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "ProductUnitMapping_derived_capture_update" AFTER UPDATE ON "ProductUnitMapping" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');
CREATE OR REPLACE TRIGGER "ProductUnitMapping_derived_capture_delete" AFTER DELETE ON "ProductUnitMapping" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');

CREATE OR REPLACE TRIGGER "Project_derived_capture_insert" AFTER INSERT ON "Project" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentProjectId"}');
CREATE OR REPLACE TRIGGER "Project_derived_capture_update" AFTER UPDATE ON "Project" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentProjectId"}');
CREATE OR REPLACE TRIGGER "Project_derived_capture_delete" AFTER DELETE ON "Project" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentProjectId"}');

CREATE OR REPLACE TRIGGER "Purchase_derived_capture_insert" AFTER INSERT ON "Purchase" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"defaultProjectId","vendorId"}');
CREATE OR REPLACE TRIGGER "Purchase_derived_capture_update" AFTER UPDATE ON "Purchase" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"defaultProjectId","vendorId"}');
CREATE OR REPLACE TRIGGER "Purchase_derived_capture_delete" AFTER DELETE ON "Purchase" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"defaultProjectId","vendorId"}');

CREATE OR REPLACE TRIGGER "PurchasePaymentEvidence_derived_capture_insert" AFTER INSERT ON "PurchasePaymentEvidence" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');
CREATE OR REPLACE TRIGGER "PurchasePaymentEvidence_derived_capture_update" AFTER UPDATE ON "PurchasePaymentEvidence" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');
CREATE OR REPLACE TRIGGER "PurchasePaymentEvidence_derived_capture_delete" AFTER DELETE ON "PurchasePaymentEvidence" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');

CREATE OR REPLACE TRIGGER "Recipe_derived_capture_insert" AFTER INSERT ON "Recipe" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"cookbookId"}');
CREATE OR REPLACE TRIGGER "Recipe_derived_capture_update" AFTER UPDATE ON "Recipe" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"cookbookId"}');
CREATE OR REPLACE TRIGGER "Recipe_derived_capture_delete" AFTER DELETE ON "Recipe" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"cookbookId"}');

CREATE OR REPLACE TRIGGER "RecipeSection_derived_capture_insert" AFTER INSERT ON "RecipeSection" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"recipeId"}');
CREATE OR REPLACE TRIGGER "RecipeSection_derived_capture_update" AFTER UPDATE ON "RecipeSection" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"recipeId"}');
CREATE OR REPLACE TRIGGER "RecipeSection_derived_capture_delete" AFTER DELETE ON "RecipeSection" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"recipeId"}');

CREATE OR REPLACE TRIGGER "RecipeSectionIngredient_derived_capture_insert" AFTER INSERT ON "RecipeSectionIngredient" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ingredientId","recipeSectionId"}');
CREATE OR REPLACE TRIGGER "RecipeSectionIngredient_derived_capture_update" AFTER UPDATE ON "RecipeSectionIngredient" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ingredientId","recipeSectionId"}');
CREATE OR REPLACE TRIGGER "RecipeSectionIngredient_derived_capture_delete" AFTER DELETE ON "RecipeSectionIngredient" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"ingredientId","recipeSectionId"}');

CREATE OR REPLACE TRIGGER "RecipeSectionIngredientOption_derived_capture_insert" AFTER INSERT ON "RecipeSectionIngredientOption" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"recipeSectionIngredientId"}');
CREATE OR REPLACE TRIGGER "RecipeSectionIngredientOption_derived_capture_update" AFTER UPDATE ON "RecipeSectionIngredientOption" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"recipeSectionIngredientId"}');
CREATE OR REPLACE TRIGGER "RecipeSectionIngredientOption_derived_capture_delete" AFTER DELETE ON "RecipeSectionIngredientOption" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"recipeSectionIngredientId"}');

CREATE OR REPLACE TRIGGER "Run_derived_capture_insert" AFTER INSERT ON "Run" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"input.sources[*].orderMailId"}');
CREATE OR REPLACE TRIGGER "Run_derived_capture_update" AFTER UPDATE ON "Run" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"input.sources[*].orderMailId"}');
CREATE OR REPLACE TRIGGER "Run_derived_capture_delete" AFTER DELETE ON "Run" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"input.sources[*].orderMailId"}');

CREATE OR REPLACE TRIGGER "RunOperation_derived_capture_insert" AFTER INSERT ON "RunOperation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"runId"}');
CREATE OR REPLACE TRIGGER "RunOperation_derived_capture_update" AFTER UPDATE ON "RunOperation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"runId"}');
CREATE OR REPLACE TRIGGER "RunOperation_derived_capture_delete" AFTER DELETE ON "RunOperation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"runId"}');

CREATE OR REPLACE TRIGGER "Shipment_derived_capture_insert" AFTER INSERT ON "Shipment" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Shipment_derived_capture_update" AFTER UPDATE ON "Shipment" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Shipment_derived_capture_delete" AFTER DELETE ON "Shipment" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "ShipmentObservation_derived_capture_insert" AFTER INSERT ON "ShipmentObservation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"shipmentId"}');
CREATE OR REPLACE TRIGGER "ShipmentObservation_derived_capture_update" AFTER UPDATE ON "ShipmentObservation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"shipmentId"}');
CREATE OR REPLACE TRIGGER "ShipmentObservation_derived_capture_delete" AFTER DELETE ON "ShipmentObservation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"shipmentId"}');

CREATE OR REPLACE TRIGGER "SourceOrderObservation_derived_capture_insert" AFTER INSERT ON "SourceOrderObservation" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');
CREATE OR REPLACE TRIGGER "SourceOrderObservation_derived_capture_update" AFTER UPDATE ON "SourceOrderObservation" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');
CREATE OR REPLACE TRIGGER "SourceOrderObservation_derived_capture_delete" AFTER DELETE ON "SourceOrderObservation" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"purchaseId"}');

CREATE OR REPLACE TRIGGER "SourceTransactionRecord_derived_capture_insert" AFTER INSERT ON "SourceTransactionRecord" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"acceptedTransactionId"}');
CREATE OR REPLACE TRIGGER "SourceTransactionRecord_derived_capture_update" AFTER UPDATE ON "SourceTransactionRecord" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"acceptedTransactionId"}');
CREATE OR REPLACE TRIGGER "SourceTransactionRecord_derived_capture_delete" AFTER DELETE ON "SourceTransactionRecord" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"acceptedTransactionId"}');

CREATE OR REPLACE TRIGGER "SpendingCategory_derived_capture_insert" AFTER INSERT ON "SpendingCategory" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "SpendingCategory_derived_capture_update" AFTER UPDATE ON "SpendingCategory" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "SpendingCategory_derived_capture_delete" AFTER DELETE ON "SpendingCategory" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "Task_derived_capture_insert" AFTER INSERT ON "Task" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentTaskId","projectId","subjectProductId"}');
CREATE OR REPLACE TRIGGER "Task_derived_capture_update" AFTER UPDATE ON "Task" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentTaskId","projectId","subjectProductId"}');
CREATE OR REPLACE TRIGGER "Task_derived_capture_delete" AFTER DELETE ON "Task" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"parentTaskId","projectId","subjectProductId"}');

CREATE OR REPLACE TRIGGER "TransactionImport_derived_capture_insert" AFTER INSERT ON "TransactionImport" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "TransactionImport_derived_capture_update" AFTER UPDATE ON "TransactionImport" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "TransactionImport_derived_capture_delete" AFTER DELETE ON "TransactionImport" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "Vendor_derived_capture_insert" AFTER INSERT ON "Vendor" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Vendor_derived_capture_update" AFTER UPDATE ON "Vendor" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "Vendor_derived_capture_delete" AFTER DELETE ON "Vendor" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

CREATE OR REPLACE TRIGGER "VendorAccount_derived_capture_insert" AFTER INSERT ON "VendorAccount" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "VendorAccount_derived_capture_update" AFTER UPDATE ON "VendorAccount" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
CREATE OR REPLACE TRIGGER "VendorAccount_derived_capture_delete" AFTER DELETE ON "VendorAccount" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');--> statement-breakpoint

CREATE OR REPLACE VIEW "ProductCostView" AS SELECT p.id AS "entityId", 'product'::text AS kind,
  v.value, (v.value->>'amount')::double precision AS "sortNumber", NULL::text AS "sortText", NULL::timestamp AS "sortDate",
  CASE WHEN v.value IS NULL THEN '{"outcome":{"kind":"empty","reason":"unset"},"provenance":{"kind":"computed"}}'::jsonb
  ELSE '{"outcome":{"kind":"value"},"provenance":{"kind":"computed"}}'::jsonb END AS "decidedBy",
  (now() AT TIME ZONE 'UTC') AS "computedAt"
  FROM "Product" p JOIN "Entity" identity ON identity.id = p.id AND identity.kind = 'product'
  CROSS JOIN LATERAL (SELECT CASE WHEN count(*) > 0 THEN jsonb_build_object(
    'kind'::text, 'service_charge'::text,
    'amount', round(avg(e."costMinor") / 100, 2)::double precision,
    'chargeCount', count(*)::int, 'chargeTotal', (sum(e."costMinor") / 100.0)::double precision,
    'latestCharge', ((array_agg(e."costMinor" ORDER BY e."date" DESC, e."id" DESC) FILTER (WHERE e."date" IS NOT NULL))[1] / 100.0)::double precision) END AS value
    FROM "Expense" e WHERE e."productId" = p.id AND ("e"."deletedAt" is null) AND e."future" = false AND e."costMinor" > 0) v
  WHERE ("p"."deletedAt" is null) AND ("identity"."deletedAt" is null) AND COALESCE((SELECT COALESCE("r1"."categoryId" IN (
    WITH RECURSIVE "ih0s" AS (
      SELECT "ih0n"."id", 0 AS ih_depth, ARRAY["ih0n"."id"] AS ih_visited
      FROM "ProductCategory" "ih0n"
      WHERE "ih0n"."feature" IS NOT NULL AND "ih0n"."feature" IN ('software', 'services') AND "ih0n"."deletedAt" IS NULL
      UNION ALL
      SELECT "ih0n"."id", "ih0s"."ih_depth" + 1, "ih0s"."ih_visited" || "ih0n"."id"
      FROM "ih0s" JOIN "ProductCategory" "ih0n" ON "ih0n"."parentId" = "ih0s"."id"
      WHERE NOT "ih0n"."feature" IS NOT NULL AND "ih0s"."ih_depth" < 2
        AND array_position("ih0s"."ih_visited", "ih0n"."id") IS NULL AND "ih0n"."deletedAt" IS NULL
    ) SELECT "id" FROM "ih0s"), false) FROM "Product" "r1" WHERE ("r1"."id" = p.id) AND ("r1"."deletedAt" IS NULL) LIMIT 1), false);
CREATE OR REPLACE VIEW "ProjectStartDateView" AS SELECT "Project".id AS "entityId", 'project'::text AS kind,
    to_jsonb(d.value::text) AS value, d.value::timestamp AS "sortDate", NULL::double precision AS "sortNumber", NULL::text AS "sortText",
    jsonb_build_object('outcome', CASE WHEN d.value IS NULL THEN '{"kind":"empty","reason":"unset"}'::jsonb ELSE '{"kind":"value"}'::jsonb END,
      'provenance'::text, CASE WHEN "Project"."startDate" IS NULL THEN '{"kind":"computed"}'::jsonb ELSE '{"kind":"own","ownership":{"kind":"record"}}'::jsonb END) AS "decidedBy",
    d."computedAt" AS "computedAt"
    FROM "Project" JOIN "Entity" identity ON identity.id = "Project".id AND identity.kind = 'project'
    JOIN (
  SELECT p.id AS "entityId",
    coalesce(p."startDate", (s.rollups #>> '{dateWindow,derivedStart}')::date) AS value,
    CASE WHEN p."startDate" IS NOT NULL THEN now() AT TIME ZONE 'UTC'
      ELSE s."rollupsComputedAt" END AS "computedAt"
  FROM "Project" p LEFT JOIN "ProjectReadSnapshot" s ON s."entityId" = p.id
  WHERE ("p"."deletedAt" is null)) d ON d."entityId" = "Project".id
    WHERE ("Project"."deletedAt" is null) AND ("identity"."deletedAt" is null);--> statement-breakpoint

INSERT INTO "DerivedWrite" ("table", op) VALUES ('sweep:purchase.dataQuality', 'sweep'), ('sweep:meal.dataQuality', 'sweep');

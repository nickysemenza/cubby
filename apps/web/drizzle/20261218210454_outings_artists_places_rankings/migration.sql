CREATE TABLE "Artist" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "Outing" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'concert' NOT NULL,
	"startDate" date NOT NULL,
	"endDate" date,
	"placeId" uuid,
	"projectId" uuid,
	"publicSlug" text,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "Outing_date_range_check" CHECK ("endDate" IS NULL OR "endDate" >= "startDate")
);
--> statement-breakpoint
CREATE TABLE "Place" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'venue' NOT NULL,
	"parentPlaceId" uuid,
	"city" text,
	"region" text,
	"country" text,
	"address" text,
	"latitude" double precision,
	"longitude" double precision,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "OutingAttendance" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"outingId" uuid NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"tier" text,
	"rating" numeric(3,1),
	"review" text,
	"publishToSite" boolean DEFAULT false NOT NULL,
	"historicalTicketPriceCents" integer,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "OutingAttendance_tier_check" CHECK ("tier" IS NULL OR "tier" IN ('ga', 'vip')),
	CONSTRAINT "OutingAttendance_rating_check" CHECK ("rating" IS NULL OR ("rating" >= 1.0 AND "rating" <= 10.0)),
	CONSTRAINT "OutingAttendance_historicalTicketPriceCents_check" CHECK ("historicalTicketPriceCents" IS NULL OR "historicalTicketPriceCents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "OutingSet" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"outingId" uuid NOT NULL,
	"date" text NOT NULL,
	"sortOrder" integer DEFAULT 0 NOT NULL,
	"setType" text DEFAULT 'live' NOT NULL,
	"stage" text,
	"placeOverrideId" uuid,
	"placeholderLabel" text,
	"publicSlug" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "OutingSet_setType_check" CHECK ("setType" IN ('live', 'dj', 'comedy')),
	CONSTRAINT "OutingSet_sortOrder_check" CHECK ("sortOrder" >= 0)
);
--> statement-breakpoint
CREATE TABLE "OutingSetArtist" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"outingSetId" uuid NOT NULL,
	"artistId" uuid NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "OutingSetArtist_position_check" CHECK ("position" >= 0)
);
--> statement-breakpoint
CREATE TABLE "OutingSetAttendance" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"outingSetId" uuid NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"rating" numeric(3,1),
	"notes" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "OutingSetAttendance_rating_check" CHECK ("rating" IS NULL OR ("rating" >= 1.0 AND "rating" <= 10.0))
);
--> statement-breakpoint
CREATE TABLE "RankingComparison" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ledgerPartyId" uuid NOT NULL,
	"scope" text NOT NULL,
	"outingSetAId" uuid,
	"outingSetBId" uuid,
	"recipeAId" uuid,
	"recipeBId" uuid,
	"outcome" text NOT NULL,
	"isRecheck" boolean DEFAULT false NOT NULL,
	"idempotencyKey" text NOT NULL,
	"createdAt" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updatedAt" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"voidedAt" timestamp,
	CONSTRAINT "RankingComparison_scope_check" CHECK ("scope" IN ('outing_sets:shows', 'recipes')),
	CONSTRAINT "RankingComparison_outcome_check" CHECK ("outcome" IN ('a', 'b', 'draw', 'skip')),
	CONSTRAINT "RankingComparison_scope_targets_check" CHECK ((("scope" = 'outing_sets:shows' AND "outingSetAId" IS NOT NULL AND "outingSetBId" IS NOT NULL AND "outingSetAId" <> "outingSetBId" AND "recipeAId" IS NULL AND "recipeBId" IS NULL) OR ("scope" = 'recipes' AND "recipeAId" IS NOT NULL AND "recipeBId" IS NOT NULL AND "recipeAId" <> "recipeBId" AND "outingSetAId" IS NULL AND "outingSetBId" IS NULL)))
);
--> statement-breakpoint
ALTER TABLE "Expense" ADD COLUMN "outingId" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "Artist_shortcode_unique" ON "Artist" ("shortcode");--> statement-breakpoint
CREATE INDEX "Artist_name_idx" ON "Artist" ("name");--> statement-breakpoint
CREATE INDEX "Expense_outingId_idx" ON "Expense" ("outingId");--> statement-breakpoint
CREATE UNIQUE INDEX "Outing_shortcode_unique" ON "Outing" ("shortcode");--> statement-breakpoint
CREATE INDEX "Outing_startDate_idx" ON "Outing" ("startDate");--> statement-breakpoint
CREATE INDEX "Outing_placeId_idx" ON "Outing" ("placeId");--> statement-breakpoint
CREATE INDEX "Outing_projectId_idx" ON "Outing" ("projectId");--> statement-breakpoint
CREATE UNIQUE INDEX "Outing_publicSlug_key" ON "Outing" ("publicSlug") WHERE "deletedAt" IS NULL AND "publicSlug" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "Place_shortcode_unique" ON "Place" ("shortcode");--> statement-breakpoint
CREATE INDEX "Place_name_idx" ON "Place" ("name");--> statement-breakpoint
CREATE INDEX "Place_parentPlaceId_idx" ON "Place" ("parentPlaceId");--> statement-breakpoint
CREATE UNIQUE INDEX "OutingAttendance_outingId_ledgerPartyId_key" ON "OutingAttendance" ("outingId","ledgerPartyId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "OutingAttendance_ledgerPartyId_idx" ON "OutingAttendance" ("ledgerPartyId");--> statement-breakpoint
CREATE UNIQUE INDEX "OutingSet_publicSlug_key" ON "OutingSet" ("publicSlug") WHERE "deletedAt" IS NULL AND "publicSlug" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "OutingSet_outingId_sortOrder_idx" ON "OutingSet" ("outingId","sortOrder");--> statement-breakpoint
CREATE INDEX "OutingSet_date_idx" ON "OutingSet" ("date");--> statement-breakpoint
CREATE INDEX "OutingSet_placeOverrideId_idx" ON "OutingSet" ("placeOverrideId");--> statement-breakpoint
CREATE UNIQUE INDEX "OutingSetArtist_outingSetId_position_key" ON "OutingSetArtist" ("outingSetId","position") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "OutingSetArtist_outingSetId_artistId_key" ON "OutingSetArtist" ("outingSetId","artistId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "OutingSetArtist_artistId_idx" ON "OutingSetArtist" ("artistId");--> statement-breakpoint
CREATE UNIQUE INDEX "OutingSetAttendance_outingSetId_ledgerPartyId_key" ON "OutingSetAttendance" ("outingSetId","ledgerPartyId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "OutingSetAttendance_ledgerPartyId_idx" ON "OutingSetAttendance" ("ledgerPartyId");--> statement-breakpoint
CREATE UNIQUE INDEX "RankingComparison_ledgerPartyId_idempotencyKey_key" ON "RankingComparison" ("ledgerPartyId","idempotencyKey");--> statement-breakpoint
CREATE INDEX "RankingComparison_party_scope_createdAt_idx" ON "RankingComparison" ("ledgerPartyId","scope","createdAt");--> statement-breakpoint
CREATE INDEX "RankingComparison_outingSetAId_idx" ON "RankingComparison" ("outingSetAId");--> statement-breakpoint
CREATE INDEX "RankingComparison_outingSetBId_idx" ON "RankingComparison" ("outingSetBId");--> statement-breakpoint
CREATE INDEX "RankingComparison_recipeAId_idx" ON "RankingComparison" ("recipeAId");--> statement-breakpoint
CREATE INDEX "RankingComparison_recipeBId_idx" ON "RankingComparison" ("recipeBId");--> statement-breakpoint
ALTER TABLE "Artist" ADD CONSTRAINT "Artist_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_outingId_Outing_id_fk" FOREIGN KEY ("outingId") REFERENCES "Outing"("id");--> statement-breakpoint
ALTER TABLE "Outing" ADD CONSTRAINT "Outing_placeId_Place_id_fk" FOREIGN KEY ("placeId") REFERENCES "Place"("id");--> statement-breakpoint
ALTER TABLE "Outing" ADD CONSTRAINT "Outing_projectId_Project_id_fk" FOREIGN KEY ("projectId") REFERENCES "Project"("id");--> statement-breakpoint
ALTER TABLE "Outing" ADD CONSTRAINT "Outing_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Place" ADD CONSTRAINT "Place_parentPlaceId_Place_id_fk" FOREIGN KEY ("parentPlaceId") REFERENCES "Place"("id");--> statement-breakpoint
ALTER TABLE "Place" ADD CONSTRAINT "Place_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "OutingAttendance" ADD CONSTRAINT "OutingAttendance_outingId_Outing_id_fk" FOREIGN KEY ("outingId") REFERENCES "Outing"("id");--> statement-breakpoint
ALTER TABLE "OutingAttendance" ADD CONSTRAINT "OutingAttendance_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "OutingSet" ADD CONSTRAINT "OutingSet_outingId_Outing_id_fk" FOREIGN KEY ("outingId") REFERENCES "Outing"("id");--> statement-breakpoint
ALTER TABLE "OutingSet" ADD CONSTRAINT "OutingSet_placeOverrideId_Place_id_fk" FOREIGN KEY ("placeOverrideId") REFERENCES "Place"("id");--> statement-breakpoint
ALTER TABLE "OutingSetArtist" ADD CONSTRAINT "OutingSetArtist_outingSetId_OutingSet_id_fk" FOREIGN KEY ("outingSetId") REFERENCES "OutingSet"("id");--> statement-breakpoint
ALTER TABLE "OutingSetArtist" ADD CONSTRAINT "OutingSetArtist_artistId_Artist_id_fk" FOREIGN KEY ("artistId") REFERENCES "Artist"("id");--> statement-breakpoint
ALTER TABLE "OutingSetAttendance" ADD CONSTRAINT "OutingSetAttendance_outingSetId_OutingSet_id_fk" FOREIGN KEY ("outingSetId") REFERENCES "OutingSet"("id");--> statement-breakpoint
ALTER TABLE "OutingSetAttendance" ADD CONSTRAINT "OutingSetAttendance_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "RankingComparison" ADD CONSTRAINT "RankingComparison_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "RankingComparison" ADD CONSTRAINT "RankingComparison_outingSetAId_OutingSet_id_fk" FOREIGN KEY ("outingSetAId") REFERENCES "OutingSet"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "RankingComparison" ADD CONSTRAINT "RankingComparison_outingSetBId_OutingSet_id_fk" FOREIGN KEY ("outingSetBId") REFERENCES "OutingSet"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "RankingComparison" ADD CONSTRAINT "RankingComparison_recipeAId_Recipe_id_fk" FOREIGN KEY ("recipeAId") REFERENCES "Recipe"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "RankingComparison" ADD CONSTRAINT "RankingComparison_recipeBId_Recipe_id_fk" FOREIGN KEY ("recipeBId") REFERENCES "Recipe"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "EntityExternalId" DROP CONSTRAINT "EntityExternalId_kind_check", ADD CONSTRAINT "EntityExternalId_kind_check" CHECK (("entityKind", "kind") IN (('product', 'asin'), ('product', 'retailer_sku'), ('product', 'internet_number'), ('product', 'item_number'), ('product', 'catalog_number'), ('product', 'manufacturer_part'), ('product', 'gtin_14'), ('purchase', 'platform_order_id'), ('purchase', 'order_status_token'), ('purchase', 'invoice_number'), ('vendor', 'shopify_domain'), ('vendor', 'shopify_shop_id'), ('vendor', 'platform_shop_id'), ('project', 'folder'), ('artist', 'spotify_artist_id'), ('artist', 'musicbrainz_mbid')));--> statement-breakpoint
ALTER TABLE "EntityExternalId" DROP CONSTRAINT "EntityExternalId_primary_check", ADD CONSTRAINT "EntityExternalId_primary_check" CHECK (CASE WHEN "kind" IN ('asin', 'retailer_sku', 'internet_number', 'item_number', 'catalog_number', 'manufacturer_part', 'gtin_14', 'folder', 'spotify_artist_id', 'musicbrainz_mbid') THEN "isPrimary" IS NOT NULL ELSE "isPrimary" IS NULL END);--> statement-breakpoint
ALTER TABLE "Entity" DROP CONSTRAINT "Entity_kind_check", ADD CONSTRAINT "Entity_kind_check" CHECK ("kind" IN ('product', 'recipe', 'ingredient', 'cookbook', 'location', 'inventory', 'meal', 'ledgerParty', 'ledgerTransfer', 'project', 'task', 'vendor', 'purchase', 'financialAccount', 'financialTransaction', 'expense', 'image', 'planting', 'gardenEntry', 'vendorAccount', 'productCategory', 'run', 'device', 'deviceInstall', 'plant', 'spendingCategory', 'email', 'imageJob', 'sourceTransactionRecord', 'transactionImport', 'shipment', 'shopOrder', 'wishlistItem', 'artist', 'place', 'outing'));--> statement-breakpoint
ALTER TABLE "Entity" DROP CONSTRAINT "Entity_shortcode_prefix_check", ADD CONSTRAINT "Entity_shortcode_prefix_check" CHECK ("shortcode" IS NULL OR CASE "kind" WHEN 'product' THEN "shortcode" LIKE 'PRD-%' WHEN 'recipe' THEN "shortcode" LIKE 'RCP-%' WHEN 'ingredient' THEN "shortcode" LIKE 'ING-%' WHEN 'cookbook' THEN "shortcode" LIKE 'CKB-%' WHEN 'location' THEN "shortcode" LIKE 'LOC-%' WHEN 'inventory' THEN "shortcode" LIKE 'INV-%' WHEN 'meal' THEN "shortcode" LIKE 'MEL-%' WHEN 'ledgerParty' THEN "shortcode" LIKE 'LPY-%' WHEN 'ledgerTransfer' THEN "shortcode" LIKE 'LTR-%' WHEN 'project' THEN "shortcode" LIKE 'PRJ-%' WHEN 'task' THEN "shortcode" LIKE 'TSK-%' WHEN 'vendor' THEN "shortcode" LIKE 'VEN-%' WHEN 'purchase' THEN "shortcode" LIKE 'PUR-%' WHEN 'financialAccount' THEN "shortcode" LIKE 'FAC-%' WHEN 'financialTransaction' THEN "shortcode" LIKE 'FTX-%' WHEN 'expense' THEN "shortcode" LIKE 'EXP-%' WHEN 'image' THEN "shortcode" LIKE 'IMG-%' WHEN 'planting' THEN "shortcode" LIKE 'PLT-%' WHEN 'gardenEntry' THEN "shortcode" LIKE 'GDE-%' WHEN 'vendorAccount' THEN "shortcode" LIKE 'VACCT-%' WHEN 'productCategory' THEN "shortcode" LIKE 'CAT-%' WHEN 'run' THEN "shortcode" LIKE 'RUN-%' WHEN 'device' THEN "shortcode" LIKE 'DEV-%' WHEN 'deviceInstall' THEN "shortcode" LIKE 'DVI-%' WHEN 'plant' THEN "shortcode" LIKE 'PLANT-%' WHEN 'spendingCategory' THEN "shortcode" LIKE 'SPC-%' WHEN 'email' THEN "shortcode" LIKE 'EML-%' WHEN 'imageJob' THEN "shortcode" LIKE 'IPR-%' WHEN 'sourceTransactionRecord' THEN "shortcode" LIKE 'STR-%' WHEN 'transactionImport' THEN "shortcode" LIKE 'TIM-%' WHEN 'shipment' THEN "shortcode" LIKE 'SHIP-%' WHEN 'shopOrder' THEN "shortcode" LIKE 'SHO-%' WHEN 'wishlistItem' THEN "shortcode" LIKE 'WSH-%' WHEN 'artist' THEN "shortcode" LIKE 'ART-%' WHEN 'place' THEN "shortcode" LIKE 'PLC-%' WHEN 'outing' THEN "shortcode" LIKE 'OUT-%' ELSE false END);--> statement-breakpoint
ALTER TABLE "EntityLink" DROP CONSTRAINT "EntityLink_kind_check", ADD CONSTRAINT "EntityLink_kind_check" CHECK (("kind", "fromKind", "toKind") IN (('purchaseProduct', 'purchase', 'product'), ('purchasePaymentAccount', 'purchase', 'financialAccount'), ('projectTool', 'project', 'product'), ('gardenEntryPlanting', 'gardenEntry', 'planting'), ('productComponent', 'product', 'product'), ('taskDependency', 'task', 'task'), ('projectDependency', 'project', 'project'), ('artistMember', 'artist', 'artist'), ('productArtist', 'product', 'artist')));--> statement-breakpoint
ALTER TABLE "EntityLink" DROP CONSTRAINT "EntityLink_no_self_check", ADD CONSTRAINT "EntityLink_no_self_check" CHECK ("kind" NOT IN ('productComponent', 'taskDependency', 'projectDependency', 'artistMember') OR "fromEntityId" <> "toEntityId");--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Artist_derived_capture_insert" AFTER INSERT ON "Artist" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Artist_derived_capture_update" AFTER UPDATE ON "Artist" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Artist_derived_capture_delete" AFTER DELETE ON "Artist" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Expense_derived_capture_insert" AFTER INSERT ON "Expense" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"outingId","productId","projectId","purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Expense_derived_capture_update" AFTER UPDATE ON "Expense" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"outingId","productId","projectId","purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Expense_derived_capture_delete" AFTER DELETE ON "Expense" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"outingId","productId","projectId","purchaseId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Outing_derived_capture_insert" AFTER INSERT ON "Outing" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Outing_derived_capture_update" AFTER UPDATE ON "Outing" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Outing_derived_capture_delete" AFTER DELETE ON "Outing" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "OutingAttendance_derived_capture_insert" AFTER INSERT ON "OutingAttendance" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","historicalTicketPriceCents","outingId"}', '{}', '{"outingId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "OutingAttendance_derived_capture_update" AFTER UPDATE ON "OutingAttendance" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","historicalTicketPriceCents","outingId"}', '{}', '{"outingId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "OutingAttendance_derived_capture_delete" AFTER DELETE ON "OutingAttendance" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('{"deletedAt","historicalTicketPriceCents","outingId"}', '{}', '{"outingId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Place_derived_capture_insert" AFTER INSERT ON "Place" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Place_derived_capture_update" AFTER UPDATE ON "Place" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Place_derived_capture_delete" AFTER DELETE ON "Place" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');
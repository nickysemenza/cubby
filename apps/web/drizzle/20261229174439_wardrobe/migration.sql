CREATE TABLE "InventorySet" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"name" text NOT NULL,
	"authorMemberId" uuid NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	"authorUserId" text NOT NULL,
	"inspirationImageId" uuid,
	"revision" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ProductFit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"authorUserId" text NOT NULL,
	"memberId" uuid NOT NULL,
	"productId" uuid NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"deletedAt" timestamp with time zone,
	"verdict" text NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	CONSTRAINT "ProductFit_verdict_check" CHECK ("verdict" IN ('fits', 'tooSmall', 'tooLarge', 'afterAlterations'))
);
--> statement-breakpoint
CREATE TABLE "ProductUse" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"authorUserId" text NOT NULL,
	"memberId" uuid NOT NULL,
	"productId" uuid NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"deletedAt" timestamp with time zone,
	"localDate" date NOT NULL
);
--> statement-breakpoint
ALTER TABLE "Image" ADD COLUMN "wardrobeUploadUserId" text;--> statement-breakpoint
CREATE INDEX "Image_wardrobeUploadUserId_idx" ON "Image" ("wardrobeUploadUserId");--> statement-breakpoint
CREATE UNIQUE INDEX "InventorySet_shortcode_unique" ON "InventorySet" ("shortcode");--> statement-breakpoint
CREATE INDEX "InventorySet_authorMemberId_idx" ON "InventorySet" ("authorMemberId");--> statement-breakpoint
CREATE INDEX "InventorySet_authorUserId_idx" ON "InventorySet" ("authorUserId");--> statement-breakpoint
CREATE INDEX "InventorySet_inspirationImageId_idx" ON "InventorySet" ("inspirationImageId");--> statement-breakpoint
CREATE UNIQUE INDEX "ProductFit_live_member_product_key" ON "ProductFit" ("memberId","productId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "ProductFit_member_idx" ON "ProductFit" ("memberId");--> statement-breakpoint
CREATE INDEX "ProductFit_product_idx" ON "ProductFit" ("productId");--> statement-breakpoint
CREATE INDEX "ProductFit_author_idx" ON "ProductFit" ("authorUserId");--> statement-breakpoint
CREATE UNIQUE INDEX "ProductUse_live_member_product_date_key" ON "ProductUse" ("memberId","productId","localDate") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "ProductUse_member_idx" ON "ProductUse" ("memberId");--> statement-breakpoint
CREATE INDEX "ProductUse_product_idx" ON "ProductUse" ("productId");--> statement-breakpoint
CREATE INDEX "ProductUse_author_idx" ON "ProductUse" ("authorUserId");--> statement-breakpoint
ALTER TABLE "Image" ADD CONSTRAINT "Image_wardrobeUploadUserId_user_id_fk" FOREIGN KEY ("wardrobeUploadUserId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "InventorySet" ADD CONSTRAINT "InventorySet_authorMemberId_LedgerParty_id_fk" FOREIGN KEY ("authorMemberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "InventorySet" ADD CONSTRAINT "InventorySet_authorUserId_user_id_fk" FOREIGN KEY ("authorUserId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "InventorySet" ADD CONSTRAINT "InventorySet_inspirationImageId_Image_id_fk" FOREIGN KEY ("inspirationImageId") REFERENCES "Image"("id");--> statement-breakpoint
ALTER TABLE "InventorySet" ADD CONSTRAINT "InventorySet_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "ProductFit" ADD CONSTRAINT "ProductFit_authorUserId_user_id_fkey" FOREIGN KEY ("authorUserId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "ProductFit" ADD CONSTRAINT "ProductFit_memberId_LedgerParty_id_fkey" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "ProductFit" ADD CONSTRAINT "ProductFit_productId_Product_id_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "ProductUse" ADD CONSTRAINT "ProductUse_authorUserId_user_id_fkey" FOREIGN KEY ("authorUserId") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "ProductUse" ADD CONSTRAINT "ProductUse_memberId_LedgerParty_id_fkey" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "ProductUse" ADD CONSTRAINT "ProductUse_productId_Product_id_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "Entity" DROP CONSTRAINT "Entity_kind_check", ADD CONSTRAINT "Entity_kind_check" CHECK ("kind" IN ('product', 'recipe', 'ingredient', 'cookbook', 'location', 'inventory', 'meal', 'ledgerParty', 'ledgerTransfer', 'project', 'task', 'vendor', 'purchase', 'financialAccount', 'financialTransaction', 'expense', 'image', 'planting', 'gardenEntry', 'vendorAccount', 'productCategory', 'run', 'device', 'deviceInstall', 'plant', 'spendingCategory', 'email', 'imageJob', 'sourceTransactionRecord', 'transactionImport', 'shipment', 'shopOrder', 'wishlistItem', 'artist', 'place', 'outing', 'inventorySet'));--> statement-breakpoint
ALTER TABLE "Entity" DROP CONSTRAINT "Entity_shortcode_prefix_check", ADD CONSTRAINT "Entity_shortcode_prefix_check" CHECK ("shortcode" IS NULL OR CASE "kind" WHEN 'product' THEN "shortcode" LIKE 'PRD-%' WHEN 'recipe' THEN "shortcode" LIKE 'RCP-%' WHEN 'ingredient' THEN "shortcode" LIKE 'ING-%' WHEN 'cookbook' THEN "shortcode" LIKE 'CKB-%' WHEN 'location' THEN "shortcode" LIKE 'LOC-%' WHEN 'inventory' THEN "shortcode" LIKE 'INV-%' WHEN 'meal' THEN "shortcode" LIKE 'MEL-%' WHEN 'ledgerParty' THEN "shortcode" LIKE 'LPY-%' WHEN 'ledgerTransfer' THEN "shortcode" LIKE 'LTR-%' WHEN 'project' THEN "shortcode" LIKE 'PRJ-%' WHEN 'task' THEN "shortcode" LIKE 'TSK-%' WHEN 'vendor' THEN "shortcode" LIKE 'VEN-%' WHEN 'purchase' THEN "shortcode" LIKE 'PUR-%' WHEN 'financialAccount' THEN "shortcode" LIKE 'FAC-%' WHEN 'financialTransaction' THEN "shortcode" LIKE 'FTX-%' WHEN 'expense' THEN "shortcode" LIKE 'EXP-%' WHEN 'image' THEN "shortcode" LIKE 'IMG-%' WHEN 'planting' THEN "shortcode" LIKE 'PLT-%' WHEN 'gardenEntry' THEN "shortcode" LIKE 'GDE-%' WHEN 'vendorAccount' THEN "shortcode" LIKE 'VACCT-%' WHEN 'productCategory' THEN "shortcode" LIKE 'CAT-%' WHEN 'run' THEN "shortcode" LIKE 'RUN-%' WHEN 'device' THEN "shortcode" LIKE 'DEV-%' WHEN 'deviceInstall' THEN "shortcode" LIKE 'DVI-%' WHEN 'plant' THEN "shortcode" LIKE 'PLANT-%' WHEN 'spendingCategory' THEN "shortcode" LIKE 'SPC-%' WHEN 'email' THEN "shortcode" LIKE 'EML-%' WHEN 'imageJob' THEN "shortcode" LIKE 'IPR-%' WHEN 'sourceTransactionRecord' THEN "shortcode" LIKE 'STR-%' WHEN 'transactionImport' THEN "shortcode" LIKE 'TIM-%' WHEN 'shipment' THEN "shortcode" LIKE 'SHIP-%' WHEN 'shopOrder' THEN "shortcode" LIKE 'SHO-%' WHEN 'wishlistItem' THEN "shortcode" LIKE 'WSH-%' WHEN 'artist' THEN "shortcode" LIKE 'ART-%' WHEN 'place' THEN "shortcode" LIKE 'PLC-%' WHEN 'outing' THEN "shortcode" LIKE 'OUT-%' WHEN 'inventorySet' THEN "shortcode" LIKE 'SET-%' ELSE false END);--> statement-breakpoint
ALTER TABLE "EntityLink" DROP CONSTRAINT "EntityLink_kind_check", ADD CONSTRAINT "EntityLink_kind_check" CHECK (("kind", "fromKind", "toKind") IN (('inventorySetProduct', 'inventorySet', 'product'), ('purchaseProduct', 'purchase', 'product'), ('purchasePaymentAccount', 'purchase', 'financialAccount'), ('projectTool', 'project', 'product'), ('gardenEntryPlanting', 'gardenEntry', 'planting'), ('productComponent', 'product', 'product'), ('taskDependency', 'task', 'task'), ('projectDependency', 'project', 'project'), ('artistMember', 'artist', 'artist'), ('productArtist', 'product', 'artist')));--> statement-breakpoint
CREATE OR REPLACE TRIGGER "DataException_derived_capture_update" AFTER UPDATE ON "DataException" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}', '{"artist","cookbook","device","deviceInstall","email","expense","financialAccount","financialTransaction","gardenEntry","image","imageJob","ingredient","inventory","inventorySet","ledgerParty","ledgerTransfer","location","meal","outing","place","plant","planting","product","productCategory","project","purchase","recipe","run","shipment","shopOrder","sourceTransactionRecord","spendingCategory","task","transactionImport","vendor","vendorAccount","wishlistItem"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "InventorySet_derived_capture_insert" AFTER INSERT ON "InventorySet" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "InventorySet_derived_capture_update" AFTER UPDATE ON "InventorySet" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "InventorySet_derived_capture_delete" AFTER DELETE ON "InventorySet" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{}');

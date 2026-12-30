CREATE TABLE "Price" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"productId" uuid NOT NULL,
	"vendorId" uuid,
	"seenOn" date NOT NULL,
	"priceMinor" bigint NOT NULL,
	"amountValue" double precision NOT NULL,
	"amountUnit" text NOT NULL,
	"estimated" boolean DEFAULT false NOT NULL,
	"sourceUrl" text,
	"note" text,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "Price_priceMinor_positive" CHECK ("priceMinor" > 0),
	CONSTRAINT "Price_amountValue_positive" CHECK ("amountValue" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "Price_shortcode_unique" ON "Price" ("shortcode");--> statement-breakpoint
CREATE INDEX "Price_productId_seenOn_idx" ON "Price" ("productId","seenOn");--> statement-breakpoint
CREATE INDEX "Price_vendorId_idx" ON "Price" ("vendorId");--> statement-breakpoint
ALTER TABLE "Price" ADD CONSTRAINT "Price_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id");--> statement-breakpoint
ALTER TABLE "Price" ADD CONSTRAINT "Price_vendorId_Vendor_id_fk" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id");--> statement-breakpoint
ALTER TABLE "Price" ADD CONSTRAINT "Price_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "Entity" DROP CONSTRAINT "Entity_kind_check", ADD CONSTRAINT "Entity_kind_check" CHECK ("kind" IN ('product', 'recipe', 'ingredient', 'cookbook', 'location', 'inventory', 'meal', 'ledgerParty', 'ledgerTransfer', 'project', 'task', 'vendor', 'purchase', 'financialAccount', 'financialTransaction', 'expense', 'image', 'planting', 'gardenEntry', 'vendorAccount', 'productCategory', 'run', 'device', 'deviceInstall', 'plant', 'spendingCategory', 'email', 'imageJob', 'sourceTransactionRecord', 'transactionImport', 'shipment', 'shopOrder', 'wishlistItem', 'artist', 'place', 'outing', 'inventorySet', 'price'));--> statement-breakpoint
ALTER TABLE "Entity" DROP CONSTRAINT "Entity_shortcode_prefix_check", ADD CONSTRAINT "Entity_shortcode_prefix_check" CHECK ("shortcode" IS NULL OR CASE "kind" WHEN 'product' THEN "shortcode" LIKE 'PRD-%' WHEN 'recipe' THEN "shortcode" LIKE 'RCP-%' WHEN 'ingredient' THEN "shortcode" LIKE 'ING-%' WHEN 'cookbook' THEN "shortcode" LIKE 'CKB-%' WHEN 'location' THEN "shortcode" LIKE 'LOC-%' WHEN 'inventory' THEN "shortcode" LIKE 'INV-%' WHEN 'meal' THEN "shortcode" LIKE 'MEL-%' WHEN 'ledgerParty' THEN "shortcode" LIKE 'LPY-%' WHEN 'ledgerTransfer' THEN "shortcode" LIKE 'LTR-%' WHEN 'project' THEN "shortcode" LIKE 'PRJ-%' WHEN 'task' THEN "shortcode" LIKE 'TSK-%' WHEN 'vendor' THEN "shortcode" LIKE 'VEN-%' WHEN 'purchase' THEN "shortcode" LIKE 'PUR-%' WHEN 'financialAccount' THEN "shortcode" LIKE 'FAC-%' WHEN 'financialTransaction' THEN "shortcode" LIKE 'FTX-%' WHEN 'expense' THEN "shortcode" LIKE 'EXP-%' WHEN 'image' THEN "shortcode" LIKE 'IMG-%' WHEN 'planting' THEN "shortcode" LIKE 'PLT-%' WHEN 'gardenEntry' THEN "shortcode" LIKE 'GDE-%' WHEN 'vendorAccount' THEN "shortcode" LIKE 'VACCT-%' WHEN 'productCategory' THEN "shortcode" LIKE 'CAT-%' WHEN 'run' THEN "shortcode" LIKE 'RUN-%' WHEN 'device' THEN "shortcode" LIKE 'DEV-%' WHEN 'deviceInstall' THEN "shortcode" LIKE 'DVI-%' WHEN 'plant' THEN "shortcode" LIKE 'PLANT-%' WHEN 'spendingCategory' THEN "shortcode" LIKE 'SPC-%' WHEN 'email' THEN "shortcode" LIKE 'EML-%' WHEN 'imageJob' THEN "shortcode" LIKE 'IPR-%' WHEN 'sourceTransactionRecord' THEN "shortcode" LIKE 'STR-%' WHEN 'transactionImport' THEN "shortcode" LIKE 'TIM-%' WHEN 'shipment' THEN "shortcode" LIKE 'SHIP-%' WHEN 'shopOrder' THEN "shortcode" LIKE 'SHO-%' WHEN 'wishlistItem' THEN "shortcode" LIKE 'WSH-%' WHEN 'artist' THEN "shortcode" LIKE 'ART-%' WHEN 'place' THEN "shortcode" LIKE 'PLC-%' WHEN 'outing' THEN "shortcode" LIKE 'OUT-%' WHEN 'inventorySet' THEN "shortcode" LIKE 'SET-%' WHEN 'price' THEN "shortcode" LIKE 'PRC-%' ELSE false END);--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Price_derived_capture_insert" AFTER INSERT ON "Price" REFERENCING NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Price_derived_capture_update" AFTER UPDATE ON "Price" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "Price_derived_capture_delete" AFTER DELETE ON "Price" REFERENCING OLD TABLE AS derived_old FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"productId"}');--> statement-breakpoint
CREATE OR REPLACE TRIGGER "DataException_derived_capture_update" AFTER UPDATE ON "DataException" REFERENCING OLD TABLE AS derived_old NEW TABLE AS derived_new FOR EACH STATEMENT EXECUTE FUNCTION derived_capture('*', '{}', '{"entityId"}', '{"artist","cookbook","device","deviceInstall","email","expense","financialAccount","financialTransaction","gardenEntry","image","imageJob","ingredient","inventory","inventorySet","ledgerParty","ledgerTransfer","location","meal","outing","place","plant","planting","price","product","productCategory","project","purchase","recipe","run","shipment","shopOrder","sourceTransactionRecord","spendingCategory","task","transactionImport","vendor","vendorAccount","wishlistItem"}');
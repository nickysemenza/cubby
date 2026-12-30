CREATE TABLE "Color" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"shortcode" text NOT NULL,
	"brandId" uuid,
	"name" text NOT NULL,
	"nameKey" text NOT NULL,
	"family" text NOT NULL,
	"secondaryFamily" text,
	"hex" text,
	"secondaryHex" text,
	"source" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "Color_nameKey_check" CHECK ("nameKey" <> ''),
	CONSTRAINT "Color_family_check" CHECK ("family" IN ('Black', 'Gray', 'White', 'Cream', 'Beige', 'Brown', 'Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Navy', 'Purple', 'Pink', 'Gold', 'Silver')),
	CONSTRAINT "Color_secondaryFamily_check" CHECK ("secondaryFamily" IS NULL OR "secondaryFamily" IN ('Black', 'Gray', 'White', 'Cream', 'Beige', 'Brown', 'Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Navy', 'Purple', 'Pink', 'Gold', 'Silver')),
	CONSTRAINT "Color_source_check" CHECK ("source" IN ('manufacturer', 'photo', 'ai', 'member')),
	CONSTRAINT "Color_hex_check" CHECK (("hex" IS NULL OR "hex" ~ '^#[0-9A-F]{6}$') AND ("secondaryHex" IS NULL OR ("hex" IS NOT NULL AND "secondaryHex" ~ '^#[0-9A-F]{6}$')))
);
--> statement-breakpoint
ALTER TABLE "Product" ADD COLUMN "secondaryColorSwatchHex" text;--> statement-breakpoint
CREATE UNIQUE INDEX "Color_shortcode_uidx" ON "Color" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "Color_live_brand_name_uidx" ON "Color" ("brandId","nameKey") WHERE "deletedAt" IS NULL AND "brandId" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "Color_live_word_uidx" ON "Color" ("nameKey") WHERE "deletedAt" IS NULL AND "brandId" IS NULL;--> statement-breakpoint
CREATE INDEX "Color_brandId_idx" ON "Color" ("brandId");--> statement-breakpoint
ALTER TABLE "Color" ADD CONSTRAINT "Color_brandId_Vendor_id_fk" FOREIGN KEY ("brandId") REFERENCES "Vendor"("id");
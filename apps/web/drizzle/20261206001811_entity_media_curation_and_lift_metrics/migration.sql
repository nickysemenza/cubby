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
CREATE TABLE "ImageSubject" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"imageId" uuid NOT NULL,
	"subjectEntityId" uuid NOT NULL,
	"subjectEntityKind" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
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
ALTER TABLE "ImageDerivative" ADD COLUMN "maskMetrics" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "EntityHiddenImage_entity_image_key" ON "EntityHiddenImage" ("entityId","imageId");--> statement-breakpoint
CREATE INDEX "EntityHiddenImage_image_idx" ON "EntityHiddenImage" ("imageId");--> statement-breakpoint
CREATE UNIQUE INDEX "EntityImagePreference_entity_key" ON "EntityImagePreference" ("entityId");--> statement-breakpoint
CREATE UNIQUE INDEX "ImageSubject_image_subject_key" ON "ImageSubject" ("imageId","subjectEntityId");--> statement-breakpoint
CREATE INDEX "ImageSubject_subject_idx" ON "ImageSubject" ("subjectEntityId","subjectEntityKind");--> statement-breakpoint
CREATE UNIQUE INDEX "ShipmentItem_shipment_product_key" ON "ShipmentItem" ("shipmentId","productId");--> statement-breakpoint
CREATE INDEX "ShipmentItem_shipment_idx" ON "ShipmentItem" ("shipmentId");--> statement-breakpoint
ALTER TABLE "EntityHiddenImage" ADD CONSTRAINT "EntityHiddenImage_entity_fk" FOREIGN KEY ("entityId","entityKind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "EntityHiddenImage" ADD CONSTRAINT "EntityHiddenImage_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES "Image"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "EntityImagePreference" ADD CONSTRAINT "EntityImagePreference_entity_fk" FOREIGN KEY ("entityId","entityKind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "EntityImagePreference" ADD CONSTRAINT "EntityImagePreference_coverImageId_Image_id_fk" FOREIGN KEY ("coverImageId") REFERENCES "Image"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ImageSubject" ADD CONSTRAINT "ImageSubject_imageId_Image_id_fk" FOREIGN KEY ("imageId") REFERENCES "Image"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ImageSubject" ADD CONSTRAINT "ImageSubject_subject_fk" FOREIGN KEY ("subjectEntityId","subjectEntityKind") REFERENCES "Entity"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ShipmentItem" ADD CONSTRAINT "ShipmentItem_shipmentId_Shipment_id_fk" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ShipmentItem" ADD CONSTRAINT "ShipmentItem_productId_Product_id_fk" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ShipmentItem" ADD CONSTRAINT "ShipmentItem_expenseId_Expense_id_fk" FOREIGN KEY ("expenseId") REFERENCES "Expense"("id") ON DELETE SET NULL;
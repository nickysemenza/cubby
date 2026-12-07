LOCK TABLE "Run" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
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
CREATE TABLE "DeviceMachineKey" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"deviceId" uuid NOT NULL,
	"machineKey" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "Entity" DROP CONSTRAINT "Entity_kind_check", ADD CONSTRAINT "Entity_kind_check" CHECK ("kind" IN ('product', 'recipe', 'ingredient', 'cookbook', 'location', 'inventory', 'meal', 'ledgerParty', 'ledgerTransfer', 'project', 'task', 'vendor', 'purchase', 'financialAccount', 'financialTransaction', 'expense', 'image', 'planting', 'gardenEntry', 'vendorAccount', 'productCategory', 'run', 'device', 'deviceInstall', 'plant', 'spendingCategory', 'email', 'imageJob', 'sourceTransactionRecord', 'transactionImport', 'shipment', 'sourceOccurrence', 'shopOrder'));--> statement-breakpoint
ALTER TABLE "Entity" DROP CONSTRAINT "Entity_shortcode_prefix_check", ADD CONSTRAINT "Entity_shortcode_prefix_check" CHECK ("shortcode" IS NULL OR CASE "kind" WHEN 'product' THEN "shortcode" LIKE 'PRD-%' WHEN 'recipe' THEN "shortcode" LIKE 'RCP-%' WHEN 'ingredient' THEN "shortcode" LIKE 'ING-%' WHEN 'cookbook' THEN "shortcode" LIKE 'CKB-%' WHEN 'location' THEN "shortcode" LIKE 'LOC-%' WHEN 'inventory' THEN "shortcode" LIKE 'INV-%' WHEN 'meal' THEN "shortcode" LIKE 'MEL-%' WHEN 'ledgerParty' THEN "shortcode" LIKE 'LPY-%' WHEN 'ledgerTransfer' THEN "shortcode" LIKE 'LTR-%' WHEN 'project' THEN "shortcode" LIKE 'PRJ-%' WHEN 'task' THEN "shortcode" LIKE 'TSK-%' WHEN 'vendor' THEN "shortcode" LIKE 'VEN-%' WHEN 'purchase' THEN "shortcode" LIKE 'PUR-%' WHEN 'financialAccount' THEN "shortcode" LIKE 'FAC-%' WHEN 'financialTransaction' THEN "shortcode" LIKE 'FTX-%' WHEN 'expense' THEN "shortcode" LIKE 'EXP-%' WHEN 'image' THEN "shortcode" LIKE 'IMG-%' WHEN 'planting' THEN "shortcode" LIKE 'PLT-%' WHEN 'gardenEntry' THEN "shortcode" LIKE 'GDE-%' WHEN 'vendorAccount' THEN "shortcode" LIKE 'VACCT-%' WHEN 'productCategory' THEN "shortcode" LIKE 'CAT-%' WHEN 'run' THEN "shortcode" LIKE 'RUN-%' WHEN 'device' THEN "shortcode" LIKE 'DEV-%' WHEN 'deviceInstall' THEN "shortcode" LIKE 'DVI-%' WHEN 'plant' THEN "shortcode" LIKE 'PLANT-%' WHEN 'spendingCategory' THEN "shortcode" LIKE 'SPC-%' WHEN 'email' THEN "shortcode" LIKE 'EML-%' WHEN 'imageJob' THEN "shortcode" LIKE 'IPR-%' WHEN 'sourceTransactionRecord' THEN "shortcode" LIKE 'STR-%' WHEN 'transactionImport' THEN "shortcode" LIKE 'TIM-%' WHEN 'shipment' THEN "shortcode" LIKE 'SHIP-%' WHEN 'sourceOccurrence' THEN "shortcode" LIKE 'SOC-%' WHEN 'shopOrder' THEN "shortcode" LIKE 'SHO-%' ELSE false END);--> statement-breakpoint
CREATE UNIQUE INDEX "DeviceInstall_shortcode_unique" ON "DeviceInstall" ("shortcode");--> statement-breakpoint
CREATE UNIQUE INDEX "DeviceInstall_installationId_key" ON "DeviceInstall" ("installationId") WHERE "deletedAt" IS NULL;--> statement-breakpoint
CREATE INDEX "DeviceInstall_deviceId_idx" ON "DeviceInstall" ("deviceId");--> statement-breakpoint
CREATE UNIQUE INDEX "DeviceMachineKey_machineKey_key" ON "DeviceMachineKey" ("machineKey");--> statement-breakpoint
CREATE INDEX "DeviceMachineKey_deviceId_idx" ON "DeviceMachineKey" ("deviceId");--> statement-breakpoint
ALTER TABLE "DeviceInstall" ADD CONSTRAINT "DeviceInstall_deviceId_Device_id_fk" FOREIGN KEY ("deviceId") REFERENCES "Device"("id");--> statement-breakpoint
ALTER TABLE "DeviceInstall" ADD CONSTRAINT "DeviceInstall_entity_identity_fk" FOREIGN KEY ("id","shortcode") REFERENCES "Entity"("id","shortcode");--> statement-breakpoint
ALTER TABLE "DeviceMachineKey" ADD CONSTRAINT "DeviceMachineKey_deviceId_Device_id_fk" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "DeviceAlertDelivery" DROP CONSTRAINT "DeviceAlertDelivery_deviceId_Device_id_fk";--> statement-breakpoint
ALTER TABLE "RunPushRegistration" DROP CONSTRAINT "RunPushRegistration_deviceId_Device_id_fk";--> statement-breakpoint
DO $$
DECLARE
	rec RECORD;
	install_id uuid;
	install_code text;
	chars CONSTANT text := '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
	hash_hex text;
	i int;
BEGIN
	FOR rec IN SELECT * FROM "Device" ORDER BY "createdAt", "id" LOOP
		install_id := gen_random_uuid();
		IF rec."shortcode" ~ '^DEV-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4,}$' THEN
			install_code := 'DVI-' || substring(rec."shortcode" FROM 5);
		ELSE
			hash_hex := md5(rec."id"::text);
			install_code := 'DVI-';
			FOR i IN 0..4 LOOP
				install_code := install_code || substr(chars, (get_byte(decode(substr(hash_hex, i * 2 + 1, 2), 'hex'), 0) % 31) + 1, 1);
			END LOOP;
		END IF;

		INSERT INTO "Entity" ("id", "kind", "shortcode", "createdAt", "deletedAt", "mergedIntoId")
		VALUES (install_id, 'deviceInstall', install_code, rec."createdAt", rec."deletedAt", NULL);

		INSERT INTO "DeviceInstall" (
			"id",
			"shortcode",
			"deviceId",
			"installationId",
			"bundle",
			"appVersion",
			"osVersion",
			"lastSeenAt",
			"automaticWork",
			"remotePaused",
			"appleIntelligenceAvailable",
			"backgroundAlerts",
			"pushRegistration",
			"pushLastError",
			"createdAt",
			"updatedAt",
			"deletedAt"
		) VALUES (
			install_id,
			install_code,
			rec."id",
			rec."installationId",
			NULL,
			rec."appVersion",
			rec."osVersion",
			rec."lastSeenAt",
			rec."automaticWork",
			rec."remotePaused",
			rec."appleIntelligenceAvailable",
			rec."backgroundAlerts",
			rec."pushRegistration",
			rec."pushLastError",
			rec."createdAt",
			rec."updatedAt",
			rec."deletedAt"
		);
	END LOOP;
END $$;--> statement-breakpoint
UPDATE "DeviceAlertDelivery" AS t
SET "deviceId" = di."id"
FROM "DeviceInstall" AS di
WHERE t."deviceId" = di."deviceId";--> statement-breakpoint
UPDATE "RunPushRegistration" AS t
SET "deviceId" = di."id"
FROM "DeviceInstall" AS di
WHERE t."deviceId" = di."deviceId";--> statement-breakpoint
UPDATE "Run" AS t
SET "deviceId" = di."id"
FROM "DeviceInstall" AS di
WHERE t."deviceId" = di."deviceId";--> statement-breakpoint
ALTER TABLE "DeviceAlertDelivery" ADD CONSTRAINT "DeviceAlertDelivery_deviceId_DeviceInstall_id_fk" FOREIGN KEY ("deviceId") REFERENCES "DeviceInstall"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "RunPushRegistration" ADD CONSTRAINT "RunPushRegistration_deviceId_DeviceInstall_id_fk" FOREIGN KEY ("deviceId") REFERENCES "DeviceInstall"("id") ON DELETE CASCADE;--> statement-breakpoint
DROP INDEX "Device_installationId_key";--> statement-breakpoint
ALTER TABLE "Device" DROP COLUMN "backgroundAlerts";--> statement-breakpoint
ALTER TABLE "Device" DROP COLUMN "pushRegistration";--> statement-breakpoint
ALTER TABLE "Device" DROP COLUMN "pushLastError";--> statement-breakpoint
ALTER TABLE "Device" DROP COLUMN "installationId";--> statement-breakpoint
ALTER TABLE "Device" DROP COLUMN "appVersion";--> statement-breakpoint
ALTER TABLE "Device" DROP COLUMN "osVersion";--> statement-breakpoint
ALTER TABLE "Device" DROP COLUMN "lastSeenAt";--> statement-breakpoint
ALTER TABLE "Device" DROP COLUMN "automaticWork";--> statement-breakpoint
ALTER TABLE "Device" DROP COLUMN "remotePaused";--> statement-breakpoint
ALTER TABLE "Device" DROP COLUMN "appleIntelligenceAvailable";

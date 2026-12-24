CREATE TABLE "UtilityBill" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"vendorAccountId" uuid NOT NULL,
	"statementDate" date NOT NULL,
	"dueDate" date,
	"amountMinor" bigint NOT NULL,
	"purchaseId" uuid,
	"lines" jsonb NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "UtilityDay" (
	"stream" text,
	"date" date,
	"value" double precision NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "UtilityDay_pkey" PRIMARY KEY("stream","date"),
	CONSTRAINT "UtilityDay_stream_check" CHECK ("stream" IN ('electricity', 'electricity_peak', 'gas', 'water')),
	CONSTRAINT "UtilityDay_value_check" CHECK ("value" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "UtilityBill_account_statement_uidx" ON "UtilityBill" ("vendorAccountId","statementDate");--> statement-breakpoint
CREATE INDEX "UtilityBill_purchase_idx" ON "UtilityBill" ("purchaseId");--> statement-breakpoint
ALTER TABLE "UtilityBill" ADD CONSTRAINT "UtilityBill_vendorAccount_fk" FOREIGN KEY ("vendorAccountId") REFERENCES "VendorAccount"("id");--> statement-breakpoint
ALTER TABLE "UtilityBill" ADD CONSTRAINT "UtilityBill_purchase_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id");
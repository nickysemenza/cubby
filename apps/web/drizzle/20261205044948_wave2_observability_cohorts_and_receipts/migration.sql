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
ALTER TABLE "LedgerParty" ADD COLUMN "activitySeenAt" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "ShopSyncWindowReceipt_run_window_key" ON "ShopSyncWindowReceipt" ("runId","windowFrom","windowTo");--> statement-breakpoint
ALTER TABLE "ShopSyncWindowReceipt" ADD CONSTRAINT "ShopSyncWindowReceipt_runId_Run_id_fkey" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE SET NULL;
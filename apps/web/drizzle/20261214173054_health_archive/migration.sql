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
	"connectedAt" timestamp DEFAULT now() NOT NULL,
	"revokedAt" timestamp,
	CONSTRAINT "HealthConnection_pkey" PRIMARY KEY("memberId","generation")
);
--> statement-breakpoint
CREATE TABLE "HealthCoverage" (
	"memberId" uuid,
	"type" text,
	"checkedAt" timestamp NOT NULL,
	"complete" boolean NOT NULL,
	CONSTRAINT "HealthCoverage_pkey" PRIMARY KEY("memberId","type")
);
--> statement-breakpoint
CREATE TABLE "HealthSample" (
	"memberId" uuid,
	"type" text,
	"uuid" uuid,
	"start" timestamp,
	"end" timestamp,
	"source" text,
	"unit" text,
	"value" double precision,
	"detail" text,
	"parts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "HealthSample_pkey" PRIMARY KEY("memberId","type","uuid")
);
--> statement-breakpoint
CREATE TABLE "HealthSamplePart" (
	"memberId" uuid,
	"type" text,
	"uuid" uuid,
	"index" integer,
	"data" text NOT NULL,
	CONSTRAINT "HealthSamplePart_pkey" PRIMARY KEY("memberId","type","uuid","index")
);
--> statement-breakpoint
CREATE INDEX "HealthConnection_install" ON "HealthConnection" ("installId");--> statement-breakpoint
CREATE INDEX "HealthSample_time" ON "HealthSample" ("memberId","type","start","uuid");--> statement-breakpoint
ALTER TABLE "HealthClientGrant" ADD CONSTRAINT "HealthClientGrant_memberId_LedgerParty_id_fkey" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "HealthConnection" ADD CONSTRAINT "HealthConnection_memberId_LedgerParty_id_fkey" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "HealthConnection" ADD CONSTRAINT "HealthConnection_installId_DeviceInstall_id_fkey" FOREIGN KEY ("installId") REFERENCES "DeviceInstall"("id");--> statement-breakpoint
ALTER TABLE "HealthCoverage" ADD CONSTRAINT "HealthCoverage_memberId_LedgerParty_id_fkey" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "HealthSample" ADD CONSTRAINT "HealthSample_memberId_LedgerParty_id_fkey" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "HealthSamplePart" ADD CONSTRAINT "HealthSamplePart_memberId_LedgerParty_id_fkey" FOREIGN KEY ("memberId") REFERENCES "LedgerParty"("id");
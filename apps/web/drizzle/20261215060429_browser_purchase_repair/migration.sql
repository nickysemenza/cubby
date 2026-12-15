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
CREATE TABLE "BrowserRepairProposal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runId" uuid NOT NULL,
	"purchaseId" uuid NOT NULL,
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
	CONSTRAINT "BrowserRepairProposal_status_check" CHECK ("status" IN ('proposed', 'approved', 'rejected', 'applied', 'expired')),
	CONSTRAINT "BrowserRepairProposal_proposalHash_check" CHECK ("proposalHash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "BrowserRepairProposal_approvalHash_check" CHECK ("approvalHash" IS NULL OR "approvalHash" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "BrowserCaptureCoordination" ADD COLUMN "claimToken" uuid;--> statement-breakpoint
CREATE INDEX "BrowserAgentCommand_member_status_idx" ON "BrowserAgentCommand" ("ledgerPartyId","status","expiresAt");--> statement-breakpoint
CREATE INDEX "BrowserAgentCommand_runId_idx" ON "BrowserAgentCommand" ("runId");--> statement-breakpoint
CREATE INDEX "BrowserAgentCommand_claimedByGrantId_idx" ON "BrowserAgentCommand" ("claimedByGrantId");--> statement-breakpoint
CREATE INDEX "BrowserRepairProposal_runId_idx" ON "BrowserRepairProposal" ("runId");--> statement-breakpoint
CREATE INDEX "BrowserRepairProposal_purchaseId_idx" ON "BrowserRepairProposal" ("purchaseId");--> statement-breakpoint
CREATE INDEX "BrowserRepairProposal_ledgerPartyId_idx" ON "BrowserRepairProposal" ("ledgerPartyId");--> statement-breakpoint
ALTER TABLE "BrowserAgentCommand" ADD CONSTRAINT "BrowserAgentCommand_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserAgentCommand" ADD CONSTRAINT "BrowserAgentCommand_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserAgentCommand" ADD CONSTRAINT "BrowserAgentCommand_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserAgentCommand" ADD CONSTRAINT "BrowserAgentCommand_claimedByGrantId_BrowserCompanionGrant_id_f" FOREIGN KEY ("claimedByGrantId") REFERENCES "BrowserCompanionGrant"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD CONSTRAINT "BrowserRepairProposal_runId_Run_id_fk" FOREIGN KEY ("runId") REFERENCES "Run"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD CONSTRAINT "BrowserRepairProposal_purchaseId_Purchase_id_fk" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD CONSTRAINT "BrowserRepairProposal_ledgerPartyId_LedgerParty_id_fk" FOREIGN KEY ("ledgerPartyId") REFERENCES "LedgerParty"("id");--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" ADD CONSTRAINT "BrowserRepairProposal_userId_user_id_fk" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "Run" DROP CONSTRAINT "Run_import_party_check", ADD CONSTRAINT "Run_import_party_check" CHECK ("purpose" NOT IN ('account_sync', 'mail_import', 'purchase_validation', 'product_enrichment', 'photo_inventory', 'purchase_repair', 'mail_discovery') OR ("ledgerPartyId" IS NOT NULL AND "actorLedgerPartyShortcode" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "Run" DROP CONSTRAINT "Run_purpose_check", ADD CONSTRAINT "Run_purpose_check" CHECK ("purpose" IN ('shop_sync', 'account_sync', 'mail_import', 'purchase_validation', 'product_enrichment', 'agent_work', 'member_session', 'photo_inventory', 'purchase_repair', 'ai_suggest', 'ai_refresh', 'background', 'file_import', 'mail_search', 'mail_discovery', 'mail_reclassify', 'connection_discovery', 'maintenance', 'derived_refresh', 'sweep'));
ALTER TABLE "BrowserCompanionGrant" DROP CONSTRAINT "BrowserCompanionGrant_tokenHash_check";--> statement-breakpoint
DROP INDEX "BrowserCompanionGrant_tokenHash_key";--> statement-breakpoint
ALTER TABLE "BrowserAgentCommand" ADD COLUMN "targetGrantId" uuid;--> statement-breakpoint
ALTER TABLE "BrowserCompanionGrant" ADD COLUMN "installationId" uuid;--> statement-breakpoint
-- cubby:contract Better Auth session-cookie auth replaces bearer tokenHash in this Worker under the non-graceful deployment default
ALTER TABLE "BrowserCompanionGrant" DROP COLUMN "tokenHash";--> statement-breakpoint
CREATE INDEX "BrowserAgentCommand_targetGrantId_idx" ON "BrowserAgentCommand" ("targetGrantId");--> statement-breakpoint
CREATE UNIQUE INDEX "BrowserCompanionGrant_member_installation_key" ON "BrowserCompanionGrant" ("userId","ledgerPartyId","installationId") WHERE ("installationId" is not null);--> statement-breakpoint
ALTER TABLE "BrowserAgentCommand" ADD CONSTRAINT "BrowserAgentCommand_targetGrantId_BrowserCompanionGrant_id_fk" FOREIGN KEY ("targetGrantId") REFERENCES "BrowserCompanionGrant"("id") ON DELETE SET NULL;
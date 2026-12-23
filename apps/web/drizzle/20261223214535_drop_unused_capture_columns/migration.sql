-- cubby:contract nothing writes it; the previous Worker still reads it on repair Runs, so apply after this Worker serves
DROP TABLE "BrowserRunScreenshot";--> statement-breakpoint
-- cubby:contract no feature reads or writes this table; apply after this Worker serves
DROP TABLE "MemberBrowserCompanionSettings";--> statement-breakpoint
ALTER TABLE "BrowserOrderLocator" DROP CONSTRAINT "BrowserOrderLocator_lineLinkProposals_check";--> statement-breakpoint
ALTER TABLE "BrowserRepairProposal" DROP CONSTRAINT "BrowserRepairProposal_approvalHash_check";--> statement-breakpoint
DROP INDEX "EmailClassificationObservation_evaluation_idx";--> statement-breakpoint
-- cubby:contract nothing uses it; the previous Worker still names it in reads and inserts, so apply after this Worker serves
ALTER TABLE "BrowserOrderLocator" DROP COLUMN "fingerprintedAt";--> statement-breakpoint
-- cubby:contract nothing uses it; the previous Worker still names it in reads and inserts, so apply after this Worker serves
ALTER TABLE "BrowserOrderLocator" DROP COLUMN "lineLinkProposals";--> statement-breakpoint
-- cubby:contract nothing uses it; the previous Worker still names it in reads and inserts, so apply after this Worker serves
ALTER TABLE "BrowserRepairProposal" DROP COLUMN "approvalHash";--> statement-breakpoint
-- cubby:contract nothing uses it; the previous Worker still names it in reads and inserts, so apply after this Worker serves
ALTER TABLE "BrowserRepairProposal" DROP COLUMN "decisionNote";--> statement-breakpoint
-- cubby:contract nothing uses it; the previous Worker still names it in reads and inserts, so apply after this Worker serves
ALTER TABLE "BrowserRepairProposal" DROP COLUMN "applyOperationId";--> statement-breakpoint
-- cubby:contract nothing uses it; the previous Worker still names it in reads and inserts, so apply after this Worker serves
ALTER TABLE "BrowserRepairProposal" DROP COLUMN "decidedAt";--> statement-breakpoint
-- cubby:contract nothing uses it; the previous Worker still names it in reads and inserts, so apply after this Worker serves
ALTER TABLE "BrowserRepairProposal" DROP COLUMN "appliedAt";--> statement-breakpoint
-- cubby:contract ids of a table that is gone; the previous Worker still names it in reads and inserts, so apply after this Worker serves
ALTER TABLE "EmailClassificationObservation" DROP COLUMN "evaluationId";--> statement-breakpoint
-- cubby:contract nothing uses it; the previous Worker still names it in inserts, so apply after this Worker serves
ALTER TABLE "MailboxCursor" DROP COLUMN "admissionVersion";

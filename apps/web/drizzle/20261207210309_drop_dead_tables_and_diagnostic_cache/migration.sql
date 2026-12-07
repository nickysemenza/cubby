DROP TABLE "SourceObservationAnnotation";--> statement-breakpoint
DROP TABLE "EmailFinancialAssociation";--> statement-breakpoint
DROP TABLE "EmailReview";--> statement-breakpoint
DROP TABLE "Suggestion";--> statement-breakpoint
DROP TABLE "PassEffectReceipt";--> statement-breakpoint
ALTER TABLE "ProjectReadSnapshot" DROP COLUMN "workDiagnosticFacts";--> statement-breakpoint
ALTER TABLE "ProjectReadSnapshot" DROP COLUMN "workDiagnosticFactsDecision";--> statement-breakpoint
ALTER TABLE "ProjectReadSnapshot" DROP COLUMN "workDiagnosticFactsComputedAt";--> statement-breakpoint
ALTER TABLE "ProjectReadSnapshot" DROP COLUMN "workDiagnosticFactsSort";
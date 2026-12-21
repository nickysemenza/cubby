CREATE TABLE "ProjectReportDraft" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"projectId" uuid NOT NULL,
	"kind" text NOT NULL,
	"revision" integer NOT NULL,
	"content" jsonb NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	"deletedAt" timestamp,
	CONSTRAINT "ProjectReportDraft_kind_check" CHECK ("kind" IN ('outline', 'estimate'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "ProjectReportDraft_project_kind_revision_uidx" ON "ProjectReportDraft" ("projectId","kind","revision");--> statement-breakpoint
ALTER TABLE "ProjectReportDraft" ADD CONSTRAINT "ProjectReportDraft_project_fk" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE;
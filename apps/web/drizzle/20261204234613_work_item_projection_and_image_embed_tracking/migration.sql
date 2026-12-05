CREATE TABLE "WorkItem" (
	"scopeKind" text,
	"scopeKey" text,
	"gapIndex" integer,
	"entity" text NOT NULL,
	"entityId" uuid NOT NULL,
	"shortcode" text NOT NULL,
	"stage" text NOT NULL,
	"severity" integer NOT NULL,
	"workClass" text NOT NULL,
	"gapKind" text NOT NULL,
	"holdKind" text,
	"actor" text,
	"cluster" text NOT NULL,
	"firstGap" text NOT NULL,
	"since" text NOT NULL,
	"memberPartyId" uuid,
	"memberScoped" boolean DEFAULT false NOT NULL,
	"isPublishedQuality" boolean DEFAULT false NOT NULL,
	"isGroupAnswer" boolean DEFAULT false NOT NULL,
	"hasActions" boolean DEFAULT false NOT NULL,
	"isWorkKey" boolean DEFAULT false NOT NULL,
	"gap" jsonb NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "WorkItem_pkey" PRIMARY KEY("scopeKind","scopeKey","gapIndex"),
	CONSTRAINT "WorkItem_stage_check" CHECK ("stage" IN ('ended', 'stuck', 'working', 'needs_you', 'waiting', 'done')),
	CONSTRAINT "WorkItem_workClass_check" CHECK ("workClass" IN ('member_hold', 'evidence_wait', 'agent_work'))
);
--> statement-breakpoint
ALTER TABLE "Image" ADD COLUMN "photoEmbedFailedAt" timestamp;--> statement-breakpoint
ALTER TABLE "Image" ADD COLUMN "photoEmbedAttempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "WorkItem_needs_you_idx" ON "WorkItem" ("since","entity","shortcode","cluster") WHERE "workClass" = 'member_hold' AND "actor" = 'you' AND "holdKind" IS NOT NULL AND "hasActions";--> statement-breakpoint
CREATE INDEX "WorkItem_class_reconciler_idx" ON "WorkItem" ("workClass","scopeKind","gapKind","since");--> statement-breakpoint
CREATE INDEX "WorkItem_entity_idx" ON "WorkItem" ("entity","entityId");--> statement-breakpoint
CREATE INDEX "WorkItem_cluster_idx" ON "WorkItem" ("cluster","since","entity","shortcode");--> statement-breakpoint
CREATE INDEX "WorkItem_member_idx" ON "WorkItem" ("memberPartyId","workClass") WHERE "memberPartyId" IS NOT NULL;
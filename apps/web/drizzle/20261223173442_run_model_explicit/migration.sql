ALTER TABLE "Run" ALTER COLUMN "coordinatorModel" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "Run" ALTER COLUMN "coordinatorModel" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "Run" ADD CONSTRAINT "Run_agent_model_check" CHECK ("purpose" NOT IN ('mail_import', 'photo_inventory', 'purchase_repair') OR "coordinatorModel" IS NOT NULL);
ALTER TABLE "AuditLog" ADD COLUMN "clientName" text;--> statement-breakpoint
ALTER TABLE "SourceOrderObservation" ADD COLUMN "route" text;--> statement-breakpoint
ALTER TABLE "SourceOrderObservation" ADD CONSTRAINT "SourceOrderObservation_route_check" CHECK ("route" IN ('order_export', 'browser_capture', 'pi_browser_read', 'agent_page', 'message_receipt'));
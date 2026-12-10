CREATE TABLE "MessageIntakeReceipt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"externalKey" text NOT NULL,
	"userId" text NOT NULL,
	"ledgerPartyId" uuid NOT NULL,
	"channel" text NOT NULL,
	"sender" text NOT NULL,
	"receivedAt" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"domain" text,
	"parserStage" text,
	"entityRefsJson" jsonb DEFAULT '[]' NOT NULL,
	"summary" text,
	"pendingContent" text,
	"retainedSnippet" text,
	"error" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"completedAt" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "MessageIntakeReceipt_externalKey_key" ON "MessageIntakeReceipt" ("externalKey");--> statement-breakpoint
CREATE INDEX "MessageIntakeReceipt_createdAt_idx" ON "MessageIntakeReceipt" ("createdAt");--> statement-breakpoint
CREATE INDEX "MessageIntakeReceipt_status_createdAt_idx" ON "MessageIntakeReceipt" ("status","createdAt");--> statement-breakpoint
CREATE INDEX "MessageIntakeReceipt_entityRefsJson_gin_idx" ON "MessageIntakeReceipt" USING gin ("entityRefsJson" jsonb_path_ops);--> statement-breakpoint
-- Live message-intake texts (`sms_message`) date a Shipment's identity window like SMS exports.
CREATE OR REPLACE FUNCTION shipment_identity_window(p_id uuid)
RETURNS TABLE(first_day date, last_day date) LANGUAGE sql STABLE AS $$
  SELECT coalesce(min(shipment_event_day(o.event)), min(n.day)),
    coalesce(max(shipment_event_day(o.event)), max(n.day))
  FROM "ShipmentObservation" o
  JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
  LEFT JOIN "Email" e ON e.id = c."emailId"
  CROSS JOIN LATERAL (SELECT CASE
    WHEN c.source->>'kind' = 'email' THEN (e."receivedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::date
    WHEN c.source->>'kind' IN ('sms_export', 'sms_message') THEN shipment_event_day(jsonb_build_object('time', c.source->'sentAt'))
    END AS day) n
  WHERE o."shipmentId" = p_id AND o."supersededById" IS NULL
$$;

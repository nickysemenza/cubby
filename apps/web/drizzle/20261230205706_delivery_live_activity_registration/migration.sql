CREATE TABLE "DeliveryLiveActivityRegistration" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"deviceId" uuid NOT NULL,
	"userId" text NOT NULL,
	"sessionId" text NOT NULL,
	"generation" uuid NOT NULL,
	"apnsEnvironment" text NOT NULL,
	"appIdentity" text NOT NULL,
	"pushToStartToken" text,
	"activityToken" text,
	"activitySessionId" text,
	"activityState" text DEFAULT 'idle' NOT NULL,
	"retiredSessionIds" text[] DEFAULT '{}'::text[] NOT NULL,
	"startRequestedAt" timestamp,
	"dismissedStateKey" text,
	"lastStateKey" text,
	"lastSentAt" timestamp,
	"lastError" text,
	"nextAttemptAt" timestamp,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"updatedAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "DeliveryLiveActivityRegistration_state_check" CHECK ("activityState" IN ('idle', 'starting', 'active', 'dismissed')),
	CONSTRAINT "DeliveryLiveActivityRegistration_environment_check" CHECK ("apnsEnvironment" IN ('development', 'production')),
	CONSTRAINT "DeliveryLiveActivityRegistration_app_identity_check" CHECK ("appIdentity" IN ('production', 'development'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "DeliveryLiveActivityRegistration_device_key" ON "DeliveryLiveActivityRegistration" ("deviceId");--> statement-breakpoint
CREATE INDEX "DeliveryLiveActivityRegistration_next_attempt_idx" ON "DeliveryLiveActivityRegistration" ("nextAttemptAt") WHERE "nextAttemptAt" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "DeliveryLiveActivityRegistration" ADD CONSTRAINT "DeliveryLiveActivityRegistration_deviceId_DeviceInstall_id_fk" FOREIGN KEY ("deviceId") REFERENCES "DeviceInstall"("id") ON DELETE CASCADE;
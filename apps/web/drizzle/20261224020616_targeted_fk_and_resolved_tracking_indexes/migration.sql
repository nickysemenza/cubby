CREATE INDEX "Email_resolvedTracking_receivedAt_live_idx" ON "Email" ("receivedAt" DESC NULLS LAST) WHERE "deletedAt" IS NULL AND "structuredSignals" ? 'resolvedTracking';--> statement-breakpoint
CREATE INDEX "AuditLog_runId_idx" ON "AuditLog" ("runId");--> statement-breakpoint
CREATE INDEX "AuditLog_userId_idx" ON "AuditLog" ("userId");--> statement-breakpoint
CREATE INDEX "AuditLog_deviceId_idx" ON "AuditLog" ("deviceId");--> statement-breakpoint
CREATE INDEX "AuditLog_entityId_idx" ON "AuditLog" ("entityId");--> statement-breakpoint
CREATE INDEX "MailHandlingReceipt_emailId_idx" ON "MailHandlingReceipt" ("emailId");--> statement-breakpoint
CREATE INDEX "ImportPreparedOrder_primaryDocumentImageId_idx" ON "ImportPreparedOrder" ("primaryDocumentImageId");--> statement-breakpoint
CREATE INDEX "ImportPreparedOrder_screenshotImageId_idx" ON "ImportPreparedOrder" ("screenshotImageId");--> statement-breakpoint
CREATE INDEX "SourceOrderObservation_primaryDocumentImageId_idx" ON "SourceOrderObservation" ("primaryDocumentImageId");--> statement-breakpoint
CREATE INDEX "SourceOrderObservation_screenshotImageId_idx" ON "SourceOrderObservation" ("screenshotImageId");--> statement-breakpoint
CREATE INDEX "OrderMailAttachment_imageId_idx" ON "OrderMailAttachment" ("imageId");--> statement-breakpoint
CREATE INDEX "EntityImagePreference_coverImageId_idx" ON "EntityImagePreference" ("coverImageId");
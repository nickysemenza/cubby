LOCK TABLE "ScopeDep" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- In-flight applications can publish old field dependencies during deployment.
DELETE FROM "ScopeDep"
WHERE "scopeKind" = 'fields' AND key ~ '^(column|table):';

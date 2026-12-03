LOCK TABLE "ScopeDirty", "ScopeState" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
UPDATE "ScopeDirty" dirty
SET attempts = 0, seq = dirty.seq + 1, "availableAt" = now(),
    "claimToken" = NULL, "claimDeadline" = NULL, "waitCause" = NULL,
    "lastError" = NULL, "updatedAt" = now()
FROM "ScopeState" state
CROSS JOIN LATERAL (
  SELECT CASE WHEN pg_input_is_valid(state.error, 'jsonb')
    THEN state.error::jsonb #>> '{causes,0,message}' END AS message
) cause
WHERE dirty."scopeKind" = 'emailState'
  AND state."scopeKind" = dirty."scopeKind" AND state."scopeKey" = dirty."scopeKey"
  AND dirty.attempts >= 5 AND NOT coalesce(dirty."claimDeadline" > now(), false)
  AND state.stage = 'stuck' AND state."errorClass" = 'failed' AND state."mergedIntoKey" IS NULL
  AND (CASE WHEN pg_input_is_valid(state.error, 'jsonb')
    THEN state.error::jsonb #>> '{causes,0,name}' END) = 'ZodError'
  AND CASE WHEN pg_input_is_valid(cause.message, 'jsonb') THEN
    jsonb_path_exists(cause.message::jsonb,
      '$[*] ? (@.code == "invalid_format" && @.format == "uuid" && (@.path[0] == "decisionId" || @.path[0] == "purchaseId" || @.path[0] == "vendorId" || @.path[0] == "eventId"))')
    ELSE false END;

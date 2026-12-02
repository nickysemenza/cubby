-- Mail and Pi planning are owned by the shared mail check. Keep the old step
-- ledger, including all completed outcomes and errors.
UPDATE "RunStep" st
SET "state" = 'done',
    "pausedReason" = NULL,
    "pausedUntil" = NULL,
    "meta" = coalesce(st."meta", '{}'::jsonb) || '{"retired": true}'::jsonb,
    "endedAt" = coalesce(st."endedAt", now()),
    "updatedAt" = now()
FROM "Run" r
WHERE st."runId" = r.id
  AND r.purpose = 'maintenance'
  AND st.key = 'mail-discovery'
  AND st."state" IN ('queued', 'running', 'waiting', 'paused');

LOCK TABLE "Entity", "KeyRev", "RecordKey", "ScopeDep", "ScopeDirty", "Shipment" IN SHARE ROW EXCLUSIVE MODE;

-- Existing shipment projections are the baseline; adoption publishes ownership
-- without scheduling a reconciliation for every unchanged projection.
CREATE TEMP TABLE shipment_adoption_keys ON COMMIT DROP AS
WITH adopted AS (
  INSERT INTO "RecordKey" ("scopeKind", "scopeKey", entity, "naturalKey", "entityId", minted)
  SELECT 'shipment', s.id::text, 'shipment', 'legacy:' || s.id, s.id, false
  FROM "Shipment" s JOIN "Entity" e ON e.id = s.id AND e.kind = 'shipment'
  WHERE s."deletedAt" IS NULL AND e."deletedAt" IS NULL AND e."mergedIntoId" IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM "RecordKey" k WHERE k.entity = 'shipment' AND k."entityId" = s.id
    )
  RETURNING "scopeKind", "scopeKey", entity, "entityId"
)
SELECT 'owner:' || entity || ':' || "entityId" AS key FROM adopted
UNION
SELECT 'owned:' || "scopeKind" || ':' || "scopeKey" AS key FROM adopted;

INSERT INTO "KeyRev" (key, rev)
SELECT key, 1 FROM shipment_adoption_keys ORDER BY key
ON CONFLICT (key) DO UPDATE SET rev = "KeyRev".rev + 1;

-- Wake registered consumers of changed ownership, preserving active claims.
WITH lanes(kind, lane) AS (VALUES
  ('fields', 'catalog'), ('connections', 'catalog'),
  ('emailState', 'money'), ('shipment', 'money'), ('transferPair', 'money'),
  ('purchaseEvent', 'money'), ('bankEvent', 'money')
), targets AS (
  SELECT DISTINCT d."scopeKind", d."scopeKey", lanes.lane
  FROM "ScopeDep" d JOIN shipment_adoption_keys k ON k.key = d.key
  JOIN lanes ON lanes.kind = d."scopeKind"
)
INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, seq, reason, "availableAt", routine)
SELECT "scopeKind", "scopeKey", lane, 1, 'shipment ownership adopted', now(), true
FROM targets ORDER BY "scopeKind", "scopeKey"
ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET
  seq = "ScopeDirty".seq + 1,
  reason = excluded.reason,
  routine = "ScopeDirty".routine AND excluded.routine,
  attempts = 0,
  "availableAt" = LEAST("ScopeDirty"."availableAt", now()),
  "waitCause" = NULL,
  "updatedAt" = now();

-- Wave C2d-2: Retire the three Entity_kind_count_* triggers and functions now
-- that Wave C2d-1 (app-owned EntityKindCountDelta maintenance behind
-- entity-identity-writer.ts) is deployed live with zero count drift.
DROP TRIGGER IF EXISTS "Entity_kind_count_insert" ON "Entity";
DROP TRIGGER IF EXISTS "Entity_kind_count_delete" ON "Entity";
DROP TRIGGER IF EXISTS "Entity_kind_count_update" ON "Entity";

DROP FUNCTION IF EXISTS entity_kind_count_on_insert();
DROP FUNCTION IF EXISTS entity_kind_count_on_delete();
DROP FUNCTION IF EXISTS entity_kind_count_on_update();

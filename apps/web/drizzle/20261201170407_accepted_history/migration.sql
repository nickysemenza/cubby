LOCK TABLE "Drift", "Pass", "ScopeDirty", "ScopeState" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DROP TRIGGER "ScopeState_invalidate_sweep_insert" ON "ScopeState";--> statement-breakpoint
DROP TRIGGER "ScopeState_invalidate_sweep_update" ON "ScopeState";--> statement-breakpoint
DROP TRIGGER "ScopeDirty_invalidate_sweep_delete" ON "ScopeDirty";--> statement-breakpoint
DROP TRIGGER "ScopeDirty_invalidate_sweep_update" ON "ScopeDirty";--> statement-breakpoint
DROP TRIGGER "ScopeDirty_invalidate_sweep_truncate" ON "ScopeDirty";--> statement-breakpoint
DROP TRIGGER "Drift_invalidate_sweep_delete" ON "Drift";--> statement-breakpoint
DROP TRIGGER "Drift_invalidate_sweep_update" ON "Drift";--> statement-breakpoint
DROP TRIGGER "Drift_invalidate_sweep_truncate" ON "Drift";--> statement-breakpoint
DROP FUNCTION cubby_begin_sweep_check(jsonb, uuid);--> statement-breakpoint
DROP FUNCTION cubby_invalidate_sweep_check();--> statement-breakpoint
DROP INDEX "ScopeState_rules_idx";--> statement-breakpoint
CREATE SCHEMA IF NOT EXISTS archive;--> statement-breakpoint

CREATE TABLE archive."AcceptedHistoryDrift" AS
SELECT d.*, s.gaps AS "previousGaps"
FROM "Drift" d LEFT JOIN "ScopeState" s USING ("scopeKind", "scopeKey");--> statement-breakpoint
CREATE TABLE archive."AcceptedHistoryPass" AS
SELECT * FROM "Pass" WHERE name IN ('version.sweep', 'drift.reclassify');--> statement-breakpoint

-- Retire only actions tied to an archived hash. A different action on
-- the same gap, a source wait, and an independently dirty scope all survive.
WITH cleaned AS (
  SELECT s."scopeKind", s."scopeKey", coalesce((
    SELECT jsonb_agg(jsonb_set(gap.value, '{actions}', actions.kept) ORDER BY gap.position)
    FROM jsonb_array_elements(s.gaps) WITH ORDINALITY gap(value, position)
    CROSS JOIN LATERAL (
      SELECT coalesce(jsonb_agg(action.value ORDER BY action.position), '[]'::jsonb) AS kept
      FROM jsonb_array_elements(gap.value->'actions') WITH ORDINALITY action(value, position)
      WHERE NOT (
        action.value @> jsonb_build_object(
          'subject', 'drift:' || d."scopeKind" || ':' || d."scopeKey",
          'field', 'approval',
          'value', jsonb_build_object('proposalHash', d."proposalHash")
        )
      )
    ) actions
    WHERE NOT (gap.value->>'input' = 'Cubby''s check that the change keeps recorded money'
      AND gap.value->>'actor' = 'cubby')
      AND (gap.value->>'input' <> 'approval of the change to accepted records'
        OR actions.kept <> '[]'::jsonb)
  ), '[]'::jsonb) AS gaps
  FROM "ScopeState" s JOIN archive."AcceptedHistoryDrift" d USING ("scopeKind", "scopeKey")
)
UPDATE "ScopeState" s SET gaps = c.gaps,
  "nextActor" = c.gaps->0->>'actor',
  "firstGap" = c.gaps->0->>'input',
  stage = CASE
    WHEN s.stage IN ('ended', 'stuck') THEN s.stage
    WHEN EXISTS (SELECT 1 FROM "ScopeDirty" d
      WHERE (d."scopeKind", d."scopeKey") = (s."scopeKind", s."scopeKey")) THEN 'working'
    WHEN c.gaps->0->>'actor' = 'you' OR c.gaps->0->>'kind' = 'decision' THEN 'needs_you'
    WHEN c.gaps = '[]'::jsonb THEN 'done'
    ELSE 'waiting'
  END
FROM cleaned c WHERE (s."scopeKind", s."scopeKey") = (c."scopeKind", c."scopeKey");--> statement-breakpoint

DELETE FROM "Drift";--> statement-breakpoint
DELETE FROM "Pass" WHERE name IN ('version.sweep', 'drift.reclassify');--> statement-breakpoint
ALTER TABLE "Pass" ADD CONSTRAINT "Pass_retired_name_check" CHECK ("name" NOT IN ('version.sweep', 'drift.reclassify'));--> statement-breakpoint
ALTER TABLE "ScopeState" DROP COLUMN "deferredAsks";

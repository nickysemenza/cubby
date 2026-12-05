import { resolveStage, type KernelGap } from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type { ScopeRef } from "~/server/kernel/define";
import { syncWorkItemsForScopes } from "~/server/kernel/work-item-projection";
export const RESEARCH_DUPLICATE_SCOPE = "researchDuplicate";

export const researchDuplicateScope = (subject: string, other: string) => ({
  kind: RESEARCH_DUPLICATE_SCOPE,
  key: [subject, other].sort().join("|"),
});

export const livePublishedPair = (kind: SQL, key: SQL) => sql`(
  ${kind} <> ${RESEARCH_DUPLICATE_SCOPE} OR NOT EXISTS (
    SELECT FROM (VALUES (split_part(${key}, '|', 1)), (split_part(${key}, '|', 2))) AS pair(ref)
    WHERE NOT EXISTS (SELECT FROM "Entity" e
      WHERE e.id = CASE WHEN pg_input_is_valid(split_part(pair.ref, ':', 2), ${"uuid"})
        THEN split_part(pair.ref, ':', 2)::uuid END
        AND e.kind = split_part(pair.ref, ':', 1) AND ${notDeleted("e")} AND e."mergedIntoId" IS NULL)
  ))`;

/** Publish a producer-owned Work gap without claiming the record. */
export async function publishWorkGap(
  db: Database,
  scope: ScopeRef,
  gap: KernelGap | null,
): Promise<void> {
  const q = repositoryQueries(db);
  if (!gap) {
    await q.execute(sql`DELETE FROM "ScopeState"
      WHERE "scopeKind" = ${scope.kind} AND "scopeKey" = ${scope.key}
        AND rules = 'work-publication'`);
    await syncWorkItemsForScopes(q, [scope]);
    return;
  }
  await q.execute(sql`
    INSERT INTO "ScopeState"
      ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
    VALUES (${scope.kind}, ${scope.key}, 1, 'work-publication',
      ${resolveStage({ ended: false, working: false, stuck: false, gaps: [gap] })},
      ${gap.actor}, ${gap.input}, jsonb_build_array(${JSON.stringify(gap)}::jsonb), now())
    ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET
      stage = excluded.stage, "nextActor" = excluded."nextActor", "firstGap" = excluded."firstGap",
      gaps = jsonb_build_array(excluded.gaps->0 || jsonb_build_object('since',
        CASE WHEN "ScopeState"."firstGap" = excluded."firstGap"
          THEN coalesce("ScopeState".gaps->0->>'since', excluded.gaps->0->>'since')
          ELSE excluded.gaps->0->>'since' END)),
      "reconciledAt" = excluded."reconciledAt"
    WHERE "ScopeState".rules = 'work-publication' AND "ScopeState"."mergedIntoKey" IS NULL
  `);
  await syncWorkItemsForScopes(q, [scope]);
}

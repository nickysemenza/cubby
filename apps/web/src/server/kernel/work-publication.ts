import type { KernelGap } from "@cubby/schemas/kernel/stage";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type { ScopeRef } from "~/server/kernel/define";
import { STAGE } from "~/server/kernel/vocab";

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
    return;
  }
  await q.execute(sql`
    INSERT INTO "ScopeState"
      ("scopeKind", "scopeKey", version, rules, stage, "nextActor", "firstGap", gaps, "reconciledAt")
    VALUES (${scope.kind}, ${scope.key}, 1, 'work-publication', ${STAGE.waiting},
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
}

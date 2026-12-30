import { type SQL, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";

import { searchTagsLateralSql } from "../../src/server/generic/search/repo/search-tags";
import { retryingLockContention } from "./lock-contention";

const BATCH_ROWS = 1_000;

const tagsDiffer = (alias: SQL): SQL =>
  sql`(${alias}."nameTags", ${alias}."noteTags") IS DISTINCT FROM (name_tags."nameTags", note_tags."noteTags")`;

/**
 * Give every live document the tags its text calls for. A Worker from before
 * the columns leaves them empty on a new document and out of date on an edited
 * one, so every row is recomputed and only the ones that differ are locked and
 * written. Each batch commits alone and locks in the writer's order, so it runs
 * beside live traffic. Returns how many documents it changed.
 */
export async function refreshSearchTags(
  db: Pick<NodePgDatabase, "execute">,
): Promise<number> {
  let after = {
    entityKind: "",
    entityId: "00000000-0000-0000-0000-000000000000",
  };
  let changed = 0;
  for (;;) {
    const { rows } = await retryingLockContention(() =>
      db.execute<Record<string, unknown>>(sql`
        WITH page AS MATERIALIZED (
          SELECT d.id, d."entityKind", d."entityId"
          FROM "SearchDocument" d
          WHERE d."deletedAt" IS NULL
            AND (d."entityKind", d."entityId") > (${after.entityKind}, ${after.entityId}::uuid)
          ORDER BY d."entityKind", d."entityId"
          LIMIT ${BATCH_ROWS}
        ), stale AS MATERIALIZED (
          SELECT d.id FROM page JOIN "SearchDocument" d ON d.id = page.id
          ${searchTagsLateralSql("d")}
          WHERE ${tagsDiffer(sql`d`)}
        ), locked AS MATERIALIZED (
          -- Reads the latest version, so a concurrent edit is never overwritten.
          SELECT d.* FROM "SearchDocument" d
          WHERE d.id IN (SELECT id FROM stale) AND d."deletedAt" IS NULL
          ORDER BY d."entityKind", d."entityId"
          FOR NO KEY UPDATE
        ), written AS (
          UPDATE "SearchDocument" d
          SET "nameTags" = tags."nameTags", "noteTags" = tags."noteTags"
          FROM (
            SELECT locked.id, name_tags."nameTags", note_tags."noteTags"
            FROM locked ${searchTagsLateralSql("locked")}
            WHERE ${tagsDiffer(sql`locked`)}
          ) tags
          WHERE d.id = tags.id
          RETURNING d.id
        )
        SELECT "entityKind", "entityId",
          (SELECT count(*) FROM written)::int AS changed
        FROM page ORDER BY "entityKind" DESC, "entityId" DESC LIMIT 1`),
    );
    const last = z
      .object({
        entityKind: z.string(),
        entityId: z.string(),
        changed: z.number(),
      })
      .optional()
      .parse(rows[0]);
    if (!last) return changed;
    changed += last.changed;
    after = last;
  }
}

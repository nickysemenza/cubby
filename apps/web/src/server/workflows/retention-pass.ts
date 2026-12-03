import { sql } from "drizzle-orm";
import { z } from "zod";

import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { definePass } from "~/server/kernel/api";
import { passPageLimit } from "~/server/kernel/context";

const IMAGE_EVENT_PAGE_SIZE = 2_000;
const PASS_LIMIT = 2_000;
const imageEventPruneCursor = z.object({
  occurredAt: z.iso.datetime(),
  id: z.uuid(),
});

/** Prune expired execution history and keep answers, decisions, evidence, Run history, latest attempt receipts and unfinished work. */
export const retentionPass = definePass({
  name: "retention",
  async run(db, cursor, claim) {
    const { refileUnregisteredImageAsks, withdrawUnassignedDeviceImageAsks } =
      await import("~/server/domains/image-processing/repo/image-processing");
    const repairLimit = passPageLimit(8);
    const withdrawn = await withdrawUnassignedDeviceImageAsks(db, repairLimit);
    if (withdrawn === repairLimit) return { cursor, done: false };
    const repaired = await refileUnregisteredImageAsks(db, repairLimit);
    if (repaired === repairLimit) return { cursor, done: false };
    const { readImageEventPrunePage, pruneImageProcessingEvents } =
      await import("~/server/domains/image-processing/repo/image-processing-history");
    const after = imageEventPruneCursor.safeParse(cursor).data ?? null;
    const page =
      cursor === "passes"
        ? { ids: [], next: null }
        : await readImageEventPrunePage(
            db,
            after,
            passPageLimit(IMAGE_EVENT_PAGE_SIZE),
          );
    const limit = passPageLimit(PASS_LIMIT);
    const morePasses =
      !page.next &&
      (await claim.fenced(async (tx) => {
        const deleted = await repositoryQueries(tx).execute<{
          pruned: number;
        }>(sql`
          WITH doomed AS (
            SELECT name, key FROM "Pass"
            WHERE ("doneAt" IS NOT NULL AND "updatedAt" < now() - interval '8 days')
              OR ("cancelledAt" IS NOT NULL AND "updatedAt" < now() - interval '14 days')
            LIMIT ${limit} FOR UPDATE SKIP LOCKED
          ) DELETE FROM "Pass" p USING doomed d WHERE p.name = d.name AND p.key = d.key RETURNING 1`);
        return deleted.rows.length === limit;
      }));
    return {
      cursor: page.next ?? (morePasses ? "passes" : null),
      done: !page.next && !morePasses,
      async publish(tx) {
        await pruneImageProcessingEvents(tx, page.ids);
      },
    };
  },
});

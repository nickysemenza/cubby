import { z } from "zod";

import { passPageLimit } from "~/server/kernel/context";
import { definePass } from "~/server/kernel/declare";

const IMAGE_EVENT_PAGE_SIZE = 500;
const imageEventPruneCursor = z.object({
  occurredAt: z.iso.datetime(),
  id: z.uuid(),
});

/** Prune expired image processing events while keeping answers, decisions, evidence, Run history, latest attempt receipts and unfinished work. */
export const retentionPass = definePass({
  name: "retention",
  gateLane: "media",
  async run(db, cursor) {
    const { refileUnregisteredImageAsks } =
      await import("~/server/domains/image-processing/repo/image-processing");
    const repairLimit = passPageLimit(8);
    const repaired = await refileUnregisteredImageAsks(db, repairLimit);
    if (repaired === repairLimit) return { cursor, done: false };
    const { readImageEventPrunePage, pruneImageProcessingEvents } =
      await import("~/server/domains/image-processing/repo/image-processing-history");
    const after = imageEventPruneCursor.safeParse(cursor).data ?? null;
    const page = await readImageEventPrunePage(
      db,
      after,
      passPageLimit(IMAGE_EVENT_PAGE_SIZE),
    );
    if (page.next || page.ids.length > 0) {
      return {
        cursor: page.next,
        done: page.next === null,
        async publish(tx) {
          await pruneImageProcessingEvents(tx, page.ids);
        },
      };
    }
    return {
      cursor: null,
      done: true,
    };
  },
});

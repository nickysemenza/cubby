import type { RunId } from "@cubby/schemas/identifiers";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run, runOperation } from "~/server/db/schema";
import { insertOperation } from "~/server/domains/run/repo/run-operation";

const offeredPage = z.object({
  claim: z.string(),
  generation: z.string(),
  images: z.array(z.string()),
  boundary: z
    .object({ groupKey: z.string(), updatedAt: z.string() })
    .nullable(),
});
const kind = "offered_photo_page";

/** Only the byte-bounded first remaining page can authorize a write. */
export async function recordOfferedPhotoPage(
  db: Database,
  runId: RunId,
  generation: string,
  page: {
    runId: string;
    images: { id: string }[];
    boundaryGroup: { groupKey: string; updatedAt: string } | null;
  },
) {
  await withTransactionDatabase(db, async (database) => {
    const q = getDb(database);
    const [owner] = await q
      .select()
      .from(run)
      .where(
        and(
          eq(run.id, runId),
          eq(run.shortcode, page.runId),
          eq(run.status, "running"),
        ),
      )
      .for("no key update");
    if (owner?.dispatchEventId !== generation)
      throw new Error("The photo claim generation has changed.");
    const [claim] = await q
      .select({ id: runOperation.id, result: runOperation.result })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.runId, runId),
          eq(runOperation.kind, "claim_next_work"),
          eq(runOperation.state, "completed"),
        ),
      )
      .orderBy(desc(runOperation.completedAt), desc(runOperation.id))
      .limit(1);
    if (
      !claim ||
      !z.object({ kind: z.literal("photo_inventory") }).safeParse(claim.result)
        .success
    )
      return;
    const result = offeredPage.parse({
      claim: claim.id,
      generation: owner.dispatchEventId,
      images: page.images.map((row) => row.id),
      boundary: page.boundaryGroup,
    });
    await insertOperation(q, {
      runId,
      operationId: crypto.randomUUID(),
      kind,
      inputFingerprint: claim.id,
      result,
      state: "completed",
    });
  });
}

export async function readOfferedPhotoPage(
  db: Database,
  runId: RunId,
  claim: string,
  generation: string,
) {
  const [row] = await getDb(db)
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        eq(runOperation.kind, kind),
        eq(runOperation.inputFingerprint, claim),
      ),
    )
    .orderBy(desc(runOperation.completedAt), desc(runOperation.id))
    .limit(1);
  const result = offeredPage.safeParse(row?.result).data;
  return result?.generation === generation ? result : null;
}

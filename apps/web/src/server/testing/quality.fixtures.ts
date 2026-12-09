import { scoredEntities, type ScoredEntity } from "@cubby/schemas/data-quality";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { qualityDerivedComputes } from "~/server/generic/data-quality/repo/derived";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { isDerivedSink } from "~/server/generic/derived/repo/compute";

/** Publish this capability only, preserving deliberately seeded snapshots of other families. */
export async function publishQualityFixtures(db: Database, kind: ScoredEntity) {
  const adapter = qualityDerivedComputes[`quality.${kind}`];
  if (!adapter || !isDerivedSink(adapter))
    throw new Error(`Missing quality fixture adapter: ${kind}`);
  const table = storedEntryFor(kind).table;
  const ids = z
    .array(z.object({ id: z.uuid() }))
    .parse(
      await unwrapDb(db).execute(
        sql`SELECT t.id FROM ${table} t ORDER BY t.id`,
        "objects",
      ),
    )
    .map((row) => row.id);
  for (let start = 0; start < ids.length; start += 200) {
    const page = ids.slice(start, start + 200);
    const prepared = await adapter.prepare(db, page);
    await adapter.publish(db, page, prepared);
  }
}

/** Publishes every stored-mode entity, for reads that filter on published rows. */
export async function publishAllQualityFixtures(db: Database) {
  for (const kind of scoredEntities) await publishQualityFixtures(db, kind);
}

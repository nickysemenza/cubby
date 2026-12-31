import { entityManifest } from "@cubby/schemas/entity-manifest";
import * as Sentry from "@sentry/cloudflare";

import type { Database } from "~/server/db/database";
import type { DerivedWrite } from "~/server/generic/derived/repo/write-targets";

import type { DuplicateTypeRegistry } from "./registry";
import { evaluateDuplicateIds } from "./runner";

/**
 * Check records for duplicates right after they are saved, from the IDs the
 * derived drain already captured. Never throws: a failure here must not retry
 * the drain, because the daily sweep covers anything this misses.
 */
export async function evaluateCapturedDuplicateWrites(
  db: Database,
  registry: DuplicateTypeRegistry,
  writes: readonly DerivedWrite[],
): Promise<void> {
  for (const { entity } of registry.activeEntries) {
    const table = entityManifest[entity].dbTable;
    const ids = writes.flatMap((write) =>
      write.table === table ? write.ids : [],
    );
    if (ids.length === 0) continue;
    try {
      await evaluateDuplicateIds(db, registry, entity, ids);
    } catch (error) {
      Sentry.captureException(error);
    }
  }
}

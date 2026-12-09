import { createLogger } from "@cubby/worker-tracing";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import type { EntityStoredDerivedDeclaration } from "~/server/db/derived-declarations";
import {
  isDerivedSink,
  preparationBatchSize,
  type DerivedComputes,
} from "~/server/generic/derived/repo/compute";
import {
  enumerateSnapshotPage,
  publishRebuiltValues,
  publishSnapshotPage,
  rebuildDeclarations,
} from "~/server/generic/derived/repo/rebuild";
import { SNAPSHOT_FOLLOW_UP_LIMIT } from "~/server/generic/derived/repo/snapshot-state";
import {
  BroadDerivedWrite,
  resolveInputTargets,
  writtenInputs,
  type DerivedWrite,
} from "~/server/generic/derived/repo/write-targets";
import type {
  DirectPageResult,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";

const log = createLogger("derived-refresh");

/** Past this many dependents a write sweeps its declaration instead. */
const REFRESH_TARGET_LIMIT = 250;

/** Recompute and publish one declaration for exactly `ids`, a batch per transaction. */
async function refreshDeclaration(
  db: Database,
  computes: DerivedComputes,
  declaration: EntityStoredDerivedDeclaration,
  ids: readonly string[],
): Promise<void> {
  const compute = computes[declaration.compute];
  if (!compute)
    throw new Error(`Rebuild compute missing: ${declaration.compute}`);
  const size = preparationBatchSize(compute);
  for (let offset = 0; offset < ids.length; offset += size) {
    const chunk = ids.slice(offset, offset + size);
    if (isDerivedSink(compute)) {
      const prepared = await compute.prepare(db, chunk);
      await publishSnapshotPage(db, (tx) =>
        compute.publish(tx, chunk, prepared, SNAPSHOT_FOLLOW_UP_LIMIT),
      );
    } else {
      const values = await compute(db, chunk);
      await publishSnapshotPage(db, (tx) =>
        publishRebuiltValues(tx, declaration, chunk, values),
      );
    }
  }
}

export type DerivedRefreshOutcome = {
  /** Records refreshed, summed across declarations. */
  refreshed: number;
  /** Declarations whose dependents were too broad to resolve by ID. */
  broad: string[];
};

/**
 * Refresh the derived values a write can change, for just the records it
 * reaches: each declaration that reads the written table resolves its
 * dependent IDs through the declared match and path, then recomputes those.
 * Declarations run in rebuild order, and a same-entity dependent of a
 * refreshed value refreshes the same records after it.
 */
export async function refreshDerivedForWrite(
  db: Database,
  computes: DerivedComputes,
  write: DerivedWrite,
): Promise<DerivedRefreshOutcome> {
  const outcome: DerivedRefreshOutcome = { refreshed: 0, broad: [] };
  const refreshedIds = new Map<string, readonly string[]>();
  for (const declaration of rebuildDeclarations()) {
    const ids = new Set<string>();
    for (const dependency of declaration.dependsOn) {
      if (dependency.entity !== declaration.entity) continue;
      const carried = refreshedIds.get(
        `${dependency.entity}.${dependency.key}`,
      );
      for (const id of carried ?? []) ids.add(id);
    }
    try {
      for (const input of writtenInputs(declaration, write)) {
        for (const id of await resolveInputTargets(
          db,
          declaration,
          input,
          write,
          REFRESH_TARGET_LIMIT,
        ))
          ids.add(id);
        if (ids.size > REFRESH_TARGET_LIMIT)
          throw new BroadDerivedWrite(declaration.target);
      }
    } catch (error) {
      if (!(error instanceof BroadDerivedWrite)) throw error;
      outcome.broad.push(declaration.target);
      continue;
    }
    if (!ids.size) continue;
    const selected = [...ids];
    await refreshDeclaration(db, computes, declaration, selected);
    refreshedIds.set(declaration.target, selected);
    outcome.refreshed += selected.length;
  }
  if (outcome.broad.length)
    log.info("derived write too broad for a targeted refresh", {
      table: write.table,
      targets: outcome.broad,
    });
  return outcome;
}

const targetSweepCursor = z
  .object({ afterId: z.uuid().nullable().default(null) })
  .catch({ afterId: null });

/**
 * One keyset page of a single declaration: the bounded fallback for a write
 * whose dependents cannot be resolved by ID, instead of a sweep of every
 * declaration.
 */
export async function sweepDerivedTargetPage(
  db: Database,
  computes: DerivedComputes,
  target: string,
  raw: PageJson | null,
): Promise<DirectPageResult> {
  const declaration = rebuildDeclarations().find(
    (entry) => entry.target === target,
  );
  if (!declaration) return { cursor: null, done: true };
  const { afterId } = targetSweepCursor.parse(raw ?? {});
  const size = preparationBatchSize(computes[declaration.compute]);
  const ids = await enumerateSnapshotPage(db, declaration, afterId, size);
  if (ids.length) await refreshDeclaration(db, computes, declaration, ids);
  const last = ids.at(-1);
  return ids.length === size && last
    ? { cursor: { afterId: last }, done: false }
    : { cursor: null, done: true };
}

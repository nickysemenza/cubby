import type {
  RepairImageDimensionsInput,
  RepairImageDimensionsOut,
} from "@cubby/schemas/maintenance";

import {
  countImagesMissingDimensions,
  imageScaffold,
  selectImagesMissingDimensions,
} from "~/domains/image/server/repo/image";
import { verifyImageRows } from "~/domains/image/server/service/image-verification.service";
import type { Database } from "~/server/db";
import { runBackfillBatches } from "~/server/workflows/backfill-batches";

/**
 * Backfill dimensions through the same full-byte integrity path used by an
 * explicit verification. Each pass is bounded and rows that cannot be read or
 * decoded are marked unavailable, so they cannot pin the first page forever.
 */
export async function repairImageDimensions(
  db: Database,
  input: RepairImageDimensionsInput,
): Promise<RepairImageDimensionsOut> {
  let repaired = 0;
  let failed = 0;
  const result = await runBackfillBatches({
    maxBatches: input.maxBatches,
    batchSize: input.batchSize,
    select: (batchSize) => selectImagesMissingDimensions(db, batchSize),
    count: () => countImagesMissingDimensions(db),
    process: async (rows) => {
      const results = await verifyImageRows(db, [...rows]);
      const availableRows: (typeof rows)[number][] = [];
      const rowById = new Map<string, (typeof rows)[number]>(
        rows.map((row) => [row.id, row]),
      );
      for (const { imageId, storageStatus } of results) {
        const before = rowById.get(imageId);
        if (storageStatus === "available" && before) availableRows.push(before);
        else failed += 1;
      }
      if (availableRows.length > 0) {
        const persisted = await imageScaffold.getByIds(
          db,
          availableRows.map((row) => row.id),
        );
        const persistedByKey = new Map(
          persisted.data.map((row) => [row.key, row]),
        );
        for (const before of availableRows) {
          const after = persistedByKey.get(before.key);
          if (
            after &&
            after.width !== null &&
            after.height !== null &&
            (after.width !== before.width || after.height !== before.height)
          ) {
            repaired += 1;
          } else {
            failed += 1;
          }
        }
      }
      return results.length > 0;
    },
  });
  return { ...result, repaired, failed };
}

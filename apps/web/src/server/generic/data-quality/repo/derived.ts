/** Quality check snapshots use the entity's declared evaluator and waiver policy. */
import { scoredEntities } from "@cubby/schemas/data-quality";

import { derivedSink } from "~/server/generic/derived/repo/compute";
import type { DerivedAdapter } from "~/server/generic/derived/repo/compute";

import { runQualityPeers } from "./checks/run-peers";
import { prepareQualityPublications, publishQualitySnapshots } from "./stored";

export const QUALITY_BATCH_SIZE = 200;

export const qualityDerivedComputes: Record<string, DerivedAdapter> =
  Object.fromEntries(
    scoredEntities.map((kind) => [
      `quality.${kind}`,
      derivedSink({
        preparationBatchSize: QUALITY_BATCH_SIZE,
        ...(kind === "run" ? { peers: runQualityPeers } : {}),
        prepare: (db, ids) => prepareQualityPublications(db, kind, ids),
        publish: async (tx, ids, rows) => {
          const keep = new Set(ids);
          await publishQualitySnapshots(tx, {
            kind,
            ids,
            rows: rows.filter((row) => keep.has(row.entityId)),
          });
        },
      }),
    ]),
  );

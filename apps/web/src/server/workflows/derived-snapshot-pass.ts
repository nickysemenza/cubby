import { createLogger } from "@cubby/worker-tracing";

import { gatewayConfigured } from "~/server/ai/gateway";
import { nextCycleCursor } from "~/server/generic/derived/repo/rebuild";
import {
  DERIVED_SNAPSHOT_PASS,
  snapshotCursor,
} from "~/server/generic/derived/repo/snapshot-state";
import { rebuildSnapshotPage } from "~/server/generic/derived/service/rebuild";
import { productionVectorStore } from "~/server/generic/embedding/service/semantic/vector-store";
import { definePass, type PassResult } from "~/server/kernel/declare";

import { derivedComputes } from "./derived-computes";

const log = createLogger("derived-snapshot");

// Each claim publishes one bounded page and returns to the queue slice.
export const derivedSnapshotPass = definePass({
  name: DERIVED_SNAPSHOT_PASS,
  gateLane: "catalog",
  activeStart: "restart",
  routinePriority: true,
  retryExhausted: true,
  run: async (db, cursor, claim) => {
    if (!snapshotCursor(cursor).startedAt) {
      const missing = [
        !gatewayConfigured() && "AI_GATEWAY_EGRESS",
        !productionVectorStore.configured() && "VECTORIZE",
      ].filter(Boolean);
      if (missing.length)
        log.warn("Vector sync unavailable for derived cycle", { missing });
    }
    const result = await rebuildSnapshotPage(
      db,
      derivedComputes,
      cursor,
      claim,
    );
    if (!result.done) return result;
    const origPublish = result.publish;
    const wrapped: PassResult = {
      ...result,
      restartCursorOverride: nextCycleCursor(snapshotCursor(result.cursor)),
      ...(origPublish
        ? {
            async publish(tx) {
              await origPublish(tx);
              wrapped.restartCursorOverride = nextCycleCursor(
                snapshotCursor(wrapped.cursor),
              );
            },
          }
        : {}),
    };
    return wrapped;
  },
});

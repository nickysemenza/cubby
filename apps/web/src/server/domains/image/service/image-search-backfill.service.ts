import type {
  BackfillImageSearchInput,
  BackfillImageSearchOut,
} from "@cubby/schemas/maintenance";

import type { Database } from "~/server/db";
import { countImagesMissingSearchDocument } from "~/server/domains/image/repo/image";
import { scheduleSearchRepair } from "~/server/generic/search/repo/search-index-repair";

/**
 * Queue the search repair pass for live images that never got a
 * SearchDocument; the pass projects and embeds them. Paging inputs are
 * accepted for contract compatibility but no longer drive a scan loop.
 */
export async function backfillImageSearchDocuments(
  db: Database,
  _input: BackfillImageSearchInput,
): Promise<BackfillImageSearchOut> {
  const remaining = await countImagesMissingSearchDocument(db);
  if (remaining > 0) await scheduleSearchRepair(db);
  return {
    batches: 0,
    scanned: remaining,
    published: 0,
    remaining,
    stopped: remaining === 0 ? "complete" : "limit",
  };
}

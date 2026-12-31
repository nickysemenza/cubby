import {
  catalogDeltaInputSchema,
  catalogDeltaOutputSchema,
} from "@cubby/schemas/sync";

import { defineContract, query } from "~/contracts/define";

/**
 * Compact catalog replication stream (`sync.catalogDelta`) shared by Web
 * TanStack DB and Apple GRDB FTS5. `household.changed` remains a wake-only
 * doorbell; clients use the opaque cursor returned here to pull deltas.
 */
export const syncContract = defineContract("sync", {
  catalogDelta: query({
    native: {
      method: "syncCatalogDelta",
      doc: "Fetch a paginated catalog snapshot or commit-order-safe incremental delta.",
    },
    exposure: "view",
    cache: { tags: [["search"]], profile: "live-status" },
    input: catalogDeltaInputSchema,
    output: catalogDeltaOutputSchema,
  }),
});

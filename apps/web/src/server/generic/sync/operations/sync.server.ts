import { syncContract } from "~/domains/sync/sync.contract";
import { getAppOrigin } from "~/server/cf-env";
import {
  formatCatalogMemberKey,
  readCatalogDelta,
} from "~/server/generic/sync/repo/catalog-delta";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

/**
 * Shared replication seam (`sync.catalogDelta`) for Web TanStack DB and Apple
 * GRDB FTS5. Deliberately loads only the delta SQL reader — no repositories,
 * writers, or semantic search modules.
 */
export const syncHandlers = implementOperationDomain(syncContract, {
  catalogDelta: async (context, input) => {
    const party = await context.currentParty();
    return readCatalogDelta(context.db, {
      cursor: input.cursor ?? null,
      schemaVersion: input.schemaVersion,
      limit: input.limit,
      member: party?.id ?? null,
      memberKey: formatCatalogMemberKey({
        memberShortcode: party?.shortcode ?? null,
        userId: context.auth.userId,
      }),
      appOrigin: getAppOrigin() ?? process.env.APP_ORIGIN ?? "local",
    });
  },
});

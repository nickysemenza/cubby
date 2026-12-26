import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray } from "drizzle-orm";

import type { ShopSyncWindowSummary } from "~/domains/shop/shop.contract";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { shopSyncWindowReceipt } from "~/server/db/retained-tables";

export type MemberShopSyncWindows = {
  latestIncremental: ShopSyncWindowSummary | null;
  latestBackfill: ShopSyncWindowSummary | null;
};

/**
 * Latest completed incremental and backfill receipts for one member.
 * Scopes to `ledgerPartyId` and the two health modes before selecting one row
 * per mode so another member's traffic or tracking polls never evict them.
 */
export async function readMemberShopSyncWindows(
  db: Database,
  ledgerPartyId: LedgerPartyId,
): Promise<MemberShopSyncWindows> {
  const rows = await repositoryQueries(db)
    .selectDistinctOn([shopSyncWindowReceipt.mode], {
      mode: shopSyncWindowReceipt.mode,
      windowFrom: shopSyncWindowReceipt.windowFrom,
      windowTo: shopSyncWindowReceipt.windowTo,
      completedAt: shopSyncWindowReceipt.completedAt,
    })
    .from(shopSyncWindowReceipt)
    .where(
      and(
        eq(shopSyncWindowReceipt.ledgerPartyId, ledgerPartyId),
        inArray(shopSyncWindowReceipt.mode, ["incremental", "backfill"]),
      ),
    )
    .orderBy(
      shopSyncWindowReceipt.mode,
      desc(shopSyncWindowReceipt.completedAt),
      desc(shopSyncWindowReceipt.id),
    );

  let latestIncremental: ShopSyncWindowSummary | null = null;
  let latestBackfill: ShopSyncWindowSummary | null = null;
  for (const row of rows) {
    const summary: ShopSyncWindowSummary = {
      windowFrom: row.windowFrom.toISOString(),
      windowTo: row.windowTo.toISOString(),
      completedAt: row.completedAt.toISOString(),
    };
    if (row.mode === "incremental") latestIncremental = summary;
    else if (row.mode === "backfill") latestBackfill = summary;
  }
  return { latestIncremental, latestBackfill };
}

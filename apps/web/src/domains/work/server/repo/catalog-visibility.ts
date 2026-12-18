import { sql, type SQL } from "drizzle-orm";

import { hasVisibleProductPrice } from "~/domains/product/server/repo/pricing";
import {
  workAcceptedOrderOwners,
  workPurchaseSourceOwners,
} from "~/domains/purchase/server/repo/work-owners";
import { notDeleted } from "~/server/db/helpers/predicates";
import type { WorkSource } from "~/server/generic/work-queue/repo/work-source";

/** Share catalog facts, but only count orders visible to this member. */
export function scopeCatalog(source: WorkSource): WorkSource {
  if (
    !source.carriesGaps ||
    (source.entity !== "product" && source.entity !== "vendor")
  )
    return source;
  return scopePurchaseEvidence(source);
}

export function scopePurchaseEvidence(source: WorkSource): WorkSource {
  return {
    ...source,
    candidates: async (db, scope) => {
      if (!scope.memberOnly) return source.candidates(db, scope);
      const scopeEvidence = catalogEvidence(scope.memberPartyId);
      const candidates = await source.candidates(db, {
        ...scope,
        visiblePurchase: scopeEvidence.visiblePurchase,
      });
      if (!candidates) return candidates;
      return {
        ...candidates,
        ctes: [...(candidates.ctes ?? []), ...scopeEvidence.ctes],
      };
    },
  };
}

export function catalogEvidence(party: string | null | undefined) {
  const includes = (id: SQL) =>
    party
      ? sql`(${id} IS NULL OR ${id} IN (SELECT id FROM work_catalog_purchases))`
      : sql`false`;
  const expense = (purchaseId: SQL, bookingCode: SQL) =>
    sql`(${includes(purchaseId)} AND (${bookingCode} IS NULL OR ${bookingCode} IN (SELECT shortcode FROM work_catalog_bookings)))`;
  return {
    visiblePurchase: {
      includes,
      expense,
      hasPrice: (id: SQL) => hasVisibleProductPrice(id, expense),
    },
    ctes: [
      workAcceptedOrderOwners,
      {
        name: "work_catalog_bookings",
        sql: sql`SELECT booking.shortcode FROM "FinancialTransaction" booking
            JOIN "FinancialAccount" account ON account.id=booking."accountId" AND ${notDeleted("account")}
            WHERE ${notDeleted("booking")} AND account."ledgerPartyId"=${party ?? null}::uuid`,
      },
      {
        name: "work_catalog_purchases",
        sql: sql`SELECT catalog_purchase.id FROM "Purchase" catalog_purchase
        WHERE ${notDeleted("catalog_purchase")} AND ${workPurchaseSourceOwners(sql`catalog_purchase.id`)} <@ ARRAY[${party ?? null}::uuid]`,
      },
    ],
  };
}

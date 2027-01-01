import type { ReportBlock } from "@cubby/schemas/entity-report";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { rankedPurchaseRecords } from "~/server/lib/ranked-purchase-records";

export async function vendorFrequentProductsSummary(
  db: Database,
  code: string,
): Promise<ReportBlock[]> {
  const id = await resolveOrThrow(db, "vendor", code);
  return rankedPurchaseRecords(
    db,
    "product",
    sql`
    FROM "Purchase" p
    JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
    JOIN "Product" product ON product.id = e."productId" AND ${notDeleted("product")}
    WHERE p."vendorId" = ${id} AND ${notDeleted("p")}
    `,
    {
      entity: "product",
      connection: {
        source: { entityKind: "vendor", entityId: code },
        viewKey: "relation:products",
      },
      footer: "Ranked by distinct actual Purchases from this Seller.",
      empty: "No Product-linked actual purchases recorded.",
    },
  );
}

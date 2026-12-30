import type { ProductId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";

import { loadProductPriceFacts } from "~/domains/product/server/repo/pricing";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { product } from "~/server/db/schema";

/** What Cubby can say of a Product's price; a service is charged for, never priced. */
export async function productPriceState(
  db: Database,
  id: ProductId,
): Promise<"known" | "missing" | "service"> {
  const rows = await repositoryQueries(db)
    .select({ id: product.id, price: product.price })
    .from(product)
    .where(and(eq(product.id, id), notDeleted(product)));
  const facts = (await loadProductPriceFacts(db, rows)).get(id);
  if (facts?.evidence.service) return "service";
  return facts?.value === null ? "missing" : "known";
}

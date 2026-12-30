import type { ProductId, VendorId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNotNull } from "drizzle-orm";

import { loadProductPriceFacts } from "~/domains/product/server/repo/pricing";
import type { BrowserExtractedProduct } from "~/server/ai/policy/prompts/browser-clip";
import type { Database } from "~/server/db";
import { browserProductEvidence } from "~/server/db/browser-companion-schema";
import {
  entityExternalId,
  externalSource,
} from "~/server/db/external-identifier-tables";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { product } from "~/server/db/schema";

import type { CaptureMember } from "./grants";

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

/** Variant and store-scoped identifiers already known for an auto-matched Product. */
export async function productMatchIdentity(
  db: Database,
  member: CaptureMember,
  id: ProductId,
  exactVendorIds: readonly VendorId[],
): Promise<{
  variant: string | null;
  identifiers: BrowserExtractedProduct["identifiers"];
}> {
  const q = repositoryQueries(db);
  const vendorSet = new Set<string>(exactVendorIds);
  const [[row], extRows, evRows] = await Promise.all([
    q
      .select({ size: product.size, color: product.color })
      .from(product)
      .where(and(eq(product.id, id), notDeleted(product)))
      .limit(1),
    q
      .select({
        kind: entityExternalId.kind,
        externalId: entityExternalId.externalId,
        sourceVendorId: externalSource.vendorId,
      })
      .from(entityExternalId)
      .leftJoin(
        externalSource,
        eq(externalSource.slug, entityExternalId.source),
      )
      .where(
        and(
          eq(entityExternalId.entityId, id),
          eq(entityExternalId.entityKind, "product"),
          notDeleted(entityExternalId),
        ),
      ),
    exactVendorIds.length
      ? q
          .select({ sku: browserProductEvidence.sku })
          .from(browserProductEvidence)
          .where(
            and(
              eq(browserProductEvidence.ledgerPartyId, member.ledgerPartyId),
              eq(browserProductEvidence.productId, id),
              inArray(browserProductEvidence.vendorId, [...exactVendorIds]),
              isNotNull(browserProductEvidence.sku),
            ),
          )
      : [],
  ]);
  const identifiers: BrowserExtractedProduct["identifiers"] = [];
  for (const { kind, externalId, sourceVendorId } of extRows) {
    if (kind === "asin") identifiers.push({ kind: "asin", value: externalId });
    else if (kind === "gtin_14")
      identifiers.push({ kind: "gtin", value: externalId });
    else if (sourceVendorId && vendorSet.has(sourceVendorId)) {
      if (kind === "manufacturer_part")
        identifiers.push({ kind: "mpn", value: externalId });
      else if (
        kind === "retailer_sku" ||
        kind === "item_number" ||
        kind === "internet_number"
      )
        identifiers.push({ kind: "sku", value: externalId });
    }
  }
  for (const { sku } of evRows)
    if (sku) identifiers.push({ kind: "sku", value: sku });
  return {
    variant: [row?.size, row?.color].filter(Boolean).join(" ") || null,
    identifiers,
  };
}

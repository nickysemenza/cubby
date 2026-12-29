import { entitySchema } from "@cubby/schemas/entity";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  canonicalExternalIdUrl,
  externalIdInput,
} from "@cubby/schemas/external-id";
import type { ProductId } from "@cubby/schemas/identifiers";
import { normalizeBrowserDomain } from "@cubby/schemas/values/browser-domains";
import { sql } from "drizzle-orm";

import { acceptedOrderLinesBoundToSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { vendorDomainsOf } from "~/domains/retailer-capture/server/policy/browser-policy";
import type { CaptureMember } from "~/domains/retailer-capture/server/repo/grants";
import { ownedByReceipt } from "~/domains/retailer-capture/server/repo/purchase-scope";
import type { Database } from "~/server/db";
import {
  actualExpense,
  expenseAcquisitionSql,
} from "~/server/db/computed/expense-aggregate-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, purchase, vendor } from "~/server/db/schema";

import {
  publicProductListingUrl,
  type PublicProductListingBinding,
} from "./public-product-listing-source";

const maxBindings = 64;

type BindingRow = Parameters<typeof vendorDomainsOf>[0] & {
  origin: "line" | "browser" | "catalog";
  lineName: string | null;
  url: string | null;
  sku: string | null;
  issuer: string | null;
  externalId: string | null;
  source: string | null;
  kind: string | null;
};

/** Read current local authority after the caller has fenced the Run and Product. */
export async function readPublicProductListingBindings(
  db: Database,
  member: CaptureMember,
  productId: ProductId,
): Promise<PublicProductListingBinding[]> {
  const lines = acceptedOrderLinesBoundToSql(
    (id) => sql`${id} IN (SELECT owned.id FROM owned)`,
  );
  const { rows } = await repositoryQueries(db).execute<BindingRow>(sql`
    WITH owned AS (
      SELECT DISTINCT ${purchase.id} AS id, ${purchase.vendorId} AS "vendorId"
      FROM ${expense}
      JOIN ${purchase} ON ${purchase.id} = ${expense.purchaseId}
      JOIN "Product" item ON item.id = ${expense.productId}
      WHERE ${expense.productId} = ${productId}
        AND ${notDeleted(expense)} AND ${notDeleted(purchase)} AND ${notDeleted("item")}
        AND ${actualExpense()} AND ${sql.raw(expenseAcquisitionSql('"Expense"'))}
        AND ${ownedByReceipt(member)}
    ), accepted AS (
      SELECT DISTINCT ${"line"}::text AS origin, ${vendor.website}, ${vendor.browserDomains},
        entry->>'title' AS "lineName", entry->>'productUrl' AS url,
        entry->>'sku' AS sku, issuer.slug AS issuer,
        NULL::text AS "externalId", NULL::text AS source, NULL::text AS kind
      FROM ${lines} line
      JOIN owned ON owned.id = line."purchaseId"
      JOIN ${vendor} ON ${vendor.id} = owned."vendorId" AND ${notDeleted(vendor)}
      JOIN "SourceOrderObservation" obs ON obs.id = line."sourceOrderId"
        AND obs."ledgerPartyId" = ${member.ledgerPartyId}
        AND obs."vendorId" = ${vendor.id}
        AND obs.extraction->>'status' = ${"ready"}
      JOIN ${expense} ON ${expense.id} = line."expenseId"
        AND ${expense.purchaseId} = owned.id AND ${expense.productId} = ${productId}
        AND (line."productId" IS NULL OR line."productId" = ${productId})
        AND ${expense.lineKind} = ${expenseLineKindSchema.enum.principal} AND ${notDeleted(expense)}
        AND ${actualExpense()} AND ${sql.raw(expenseAcquisitionSql('"Expense"'))}
      LEFT JOIN "ExternalSource" issuer ON issuer."vendorId" = ${vendor.id} AND issuer.issuer
      CROSS JOIN LATERAL (SELECT line.extraction #> ARRAY[${"candidate"}::text,${"lines"}::text,line."lineIndex"::text] AS entry) item
      WHERE entry->>'title' IS NOT NULL
    ), bound AS (
      SELECT ${"browser"}::text AS origin, ${vendor.website}, ${vendor.browserDomains},
        NULL::text AS "lineName", evidence.url, evidence.sku, issuer.slug AS issuer,
        NULL::text AS "externalId", NULL::text AS source, NULL::text AS kind
      FROM "BrowserProductEvidence" evidence
      JOIN ${vendor} ON ${vendor.id} = evidence."vendorId" AND ${notDeleted(vendor)}
      LEFT JOIN "ExternalSource" issuer ON issuer."vendorId" = ${vendor.id} AND issuer.issuer
      WHERE evidence."productId" = ${productId}
        AND evidence."ledgerPartyId" = ${member.ledgerPartyId}
        AND EXISTS (SELECT FROM owned WHERE owned."vendorId" = evidence."vendorId")
      UNION ALL
      SELECT ${"catalog"}::text, ${vendor.website}, ${vendor.browserDomains},
        NULL, id.url, NULL, CASE WHEN source.issuer THEN source.slug END,
        id."externalId", id.source, id.kind
      FROM "EntityExternalId" id
      JOIN "ExternalSource" source ON source.slug = id.source
      LEFT JOIN ${vendor} ON ${vendor.id} = source."vendorId" AND ${notDeleted(vendor)}
      WHERE id."entityId" = ${productId} AND id."entityKind" = ${entitySchema.enum.product}
        AND ${notDeleted("id")}
        AND EXISTS (SELECT FROM owned)
    )
    SELECT * FROM accepted
    UNION ALL
    SELECT * FROM bound
    ORDER BY origin, url, "lineName", sku, source, kind, "externalId", issuer
    LIMIT ${maxBindings + 1}
  `);
  // A truncated authority set could hide a competing identifier or URL.
  if (rows.length > maxBindings) return [];

  const unique = new Map<string, PublicProductListingBinding>();
  for (const row of rows) {
    const parsed = externalIdInput.safeParse({
      source: row.source,
      kind: row.kind,
      externalId: row.externalId,
    }).data;
    const raw = parsed
      ? canonicalExternalIdUrl({ ...parsed, url: row.url })
      : row.url;
    const url = raw && publicProductListingUrl(raw);
    const host = url ? normalizeBrowserDomain(url.hostname) : null;
    const domains = vendorDomainsOf(row);
    const trustedUrl =
      host && (row.origin === "catalog" || domains.includes(host));
    const add = (binding: PublicProductListingBinding) =>
      unique.set(JSON.stringify(binding), binding);
    if (url && host && trustedUrl) {
      const issuer = domains.includes(host) ? row.issuer : null;
      add({
        productId,
        host,
        url: url.href,
        lineName: row.lineName,
        sku: row.sku,
        issuer,
        identifier:
          parsed && parsed.source === issuer
            ? {
                source: parsed.source,
                kind: parsed.kind,
                externalId: parsed.externalId,
              }
            : null,
      });
    }
    if (row.origin === "line" && !trustedUrl) {
      for (const domain of domains)
        add({
          productId,
          host: domain,
          url: null,
          lineName: row.lineName,
          sku: row.sku,
          issuer: row.issuer,
          identifier: null,
        });
    }
  }
  return [...unique.values()];
}

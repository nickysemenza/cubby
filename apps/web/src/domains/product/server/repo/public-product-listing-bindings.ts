import { entitySchema } from "@cubby/schemas/entity";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  canonicalExternalIdUrl,
  externalIdInput,
} from "@cubby/schemas/external-id";
import type { ProductId, VendorId } from "@cubby/schemas/identifiers";
import { inventoryOwnershipMode } from "@cubby/schemas/inventory-ownership";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import {
  browserHostMatchesDomain,
  normalizeBrowserDomain,
} from "@cubby/schemas/values/browser-domains";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { purchaseOrderUrl } from "@cubby/schemas/vendor";
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { loadInheritedProductOwners } from "~/domains/inventory/server/repo/ownership";
import { acceptedOrderLinesBoundToSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { vendorDomainsOf } from "~/domains/retailer-capture/server/policy/browser-policy";
import {
  registrableDomain,
  sameStoreOrigin,
} from "~/domains/retailer-capture/server/policy/domain-scope";
import type { CaptureMember } from "~/domains/retailer-capture/server/repo/grants";
import {
  ownedByReceipt,
  purchaseOrderKey,
} from "~/domains/retailer-capture/server/repo/purchase-scope";
import type { Database } from "~/server/db";
import {
  actualExpense,
  expenseAcquisitionSql,
} from "~/server/db/computed/expense-aggregate-sql";
import { liveProductAndLocation } from "~/server/db/computed/inventory-placement";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  inventoryEntry,
  ledgerParty,
  purchase,
  vendor,
} from "~/server/db/schema";
import { validateExternalHttpUrl } from "~/server/external-fetch";

import {
  publicProductListingUrl,
  type PublicProductListingBinding,
} from "./public-product-listing-source";

const maxBindings = 64;

/** A maker label may leave Cubby only when the linked business Vendor's
 * public site independently matches its identity. */
export function trustedPublicCatalogBrand(brand: {
  name: string | null;
  kind: string | null;
  website: string | null;
}): string | null {
  const site = brand.website && verifiedPageUrl(brand.website);
  if (brand.kind !== "business" || !brand.name || !site) return null;
  try {
    const domain = registrableDomain(validateExternalHttpUrl(site).hostname);
    const key = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/gu, "");
    const label = domain?.split(".")[0];
    return label &&
      /[a-z]/u.test(label) &&
      key(label).length >= 2 &&
      key(label) === key(brand.name)
      ? brand.name
      : null;
  } catch {
    return null;
  }
}

const { explicit, inherit } = inventoryOwnershipMode.enum;

// includes-installed: live fixtures can establish ownership for catalog enrichment.
export const possiblePublicResearchInventory = (member: CaptureMember) =>
  and(
    gt(inventoryEntry.amountValue, 0),
    liveProductAndLocation(),
    or(
      eq(inventoryEntry.ownershipMode, inherit),
      and(
        eq(inventoryEntry.ownershipMode, explicit),
        or(
          eq(inventoryEntry.ownerLedgerPartyId, member.ledgerPartyId),
          isNull(inventoryEntry.ownerLedgerPartyId),
        ),
      ),
    ),
  );

export async function ownedInventoryProducts(
  db: Database,
  member: CaptureMember,
  products: ProductId[],
  lock: boolean,
) {
  if (!products.length) return new Set<ProductId>();
  const query = repositoryQueries(db)
    .select({
      productId: inventoryEntry.productId,
      mode: inventoryEntry.ownershipMode,
    })
    .from(inventoryEntry)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, member.ledgerPartyId),
        eq(ledgerParty.userId, member.userId),
        eq(ledgerParty.kind, ledgerPartyKind.enum.member),
        notDeleted(ledgerParty),
      ),
    )
    .where(
      and(
        inArray(inventoryEntry.productId, products),
        notDeleted(inventoryEntry),
        possiblePublicResearchInventory(member),
      ),
    )
    .orderBy(inventoryEntry.id);
  // Hold active inventory when the scheduled recheck protects a writer.
  const entries = lock
    ? await query.for("share", { of: inventoryEntry })
    : await query;
  const owned = new Set(
    entries
      .filter(({ mode }) => mode === explicit)
      .map(({ productId }) => productId),
  );
  const inherited = await loadInheritedProductOwners(
    db,
    [...new Set(entries.map(({ productId }) => productId))].filter(
      (id) => !owned.has(id),
    ),
  );
  for (const [id, owner] of inherited) {
    if (owner?.id === member.ledgerPartyId) owned.add(id);
  }
  return owned;
}

type BindingRow = Parameters<typeof vendorDomainsOf>[0] & {
  origin: "line" | "browser" | "catalog";
  productId: ProductId;
  vendorId: VendorId | null;
  lineName: string | null;
  url: string | null;
  sku: string | null;
  issuer: string | null;
  externalId: string | null;
  source: string | null;
  kind: string | null;
  orderUrlTemplate: string | null;
};

function ownedProductPurchases(member: CaptureMember, productIds: ProductId[]) {
  return sql`
    SELECT DISTINCT ${expense.productId} AS "productId", ${purchase.id} AS id,
      ${purchase.vendorId} AS "vendorId", ${purchaseOrderKey} AS "orderKey"
    FROM ${expense}
    JOIN ${purchase} ON ${purchase.id} = ${expense.purchaseId}
    JOIN "Product" item ON item.id = ${expense.productId}
    WHERE ${expense.productId} = ANY(${uuidArrayParam(productIds)})
      AND ${notDeleted(expense)} AND ${notDeleted(purchase)} AND ${notDeleted("item")}
      AND ${actualExpense()} AND ${sql.raw(expenseAcquisitionSql('"Expense"'))}
      AND ${ownedByReceipt(member)}
  `;
}

function acceptedListingRows(member: CaptureMember) {
  const lines = acceptedOrderLinesBoundToSql(
    (id) => sql`${id} IN (SELECT owned.id FROM owned)`,
  );
  const receiptOrderKey = normalizedOrderIdSql(
    sql`line.extraction->'candidate'->>'orderId'`,
  );
  return sql`
    SELECT DISTINCT ${"line"}::text AS origin, owned."productId", owned."vendorId",
      ${vendor.website}, ${vendor.browserDomains},
      entry->>'title' AS "lineName", entry->>'productUrl' AS url,
      entry->>'sku' AS sku, issuer.slug AS issuer,
      NULL::text AS "externalId", NULL::text AS source, NULL::text AS kind,
      CASE WHEN owned."orderKey" <> '' AND owned."orderKey" = ${receiptOrderKey}
        THEN ${vendor.orderUrlTemplate} END AS "orderUrlTemplate"
    FROM ${lines} line
    JOIN owned ON owned.id = line."purchaseId"
    JOIN ${vendor} ON ${vendor.id} = owned."vendorId" AND ${notDeleted(vendor)}
    JOIN "SourceOrderObservation" obs ON obs.id = line."sourceOrderId"
      AND obs."ledgerPartyId" = ${member.ledgerPartyId}
      AND obs."vendorId" = ${vendor.id}
      AND obs.extraction->>'status' = ${"ready"}
    JOIN ${expense} ON ${expense.id} = line."expenseId"
      AND ${expense.purchaseId} = owned.id AND ${expense.productId} = owned."productId"
      AND (line."productId" IS NULL OR line."productId" = owned."productId")
      AND ${expense.lineKind} = ${expenseLineKindSchema.enum.principal} AND ${notDeleted(expense)}
      AND ${actualExpense()} AND ${sql.raw(expenseAcquisitionSql('"Expense"'))}
    LEFT JOIN "ExternalSource" issuer ON issuer."vendorId" = ${vendor.id} AND issuer.issuer
    CROSS JOIN LATERAL (SELECT line.extraction #> ARRAY[${"candidate"}::text,${"lines"}::text,line."lineIndex"::text] AS entry) item
    WHERE entry->>'title' IS NOT NULL
  `;
}

function additionalOrderHost(row: BindingRow, domains: readonly string[]) {
  if (row.origin !== "line" || !row.orderUrlTemplate) return null;
  // The numbered, accepted order supplies the Vendor template. Only its fixed
  // host matters here, so never interpolate or return the member's number.
  const template = URL.parse(row.orderUrlTemplate);
  const example = purchaseOrderUrl({
    orderUrlTemplate: row.orderUrlTemplate,
    orderId: "000",
  });
  const checked = example && verifiedPageUrl(example);
  if (!checked || !template || template.origin !== new URL(checked).origin)
    return null;
  const host = normalizeBrowserDomain(template.hostname);
  return host &&
    !domains.includes(host) &&
    domains.some(
      (domain) =>
        browserHostMatchesDomain(host, domain) && sameStoreOrigin(host, domain),
    )
    ? host
    : null;
}

function readListingUrl(row: BindingRow, raw: string | null) {
  const url = raw ? publicProductListingUrl(raw) : null;
  const host = url ? normalizeBrowserDomain(url.hostname) : null;
  const domains = vendorDomainsOf(row);
  const orderHost = additionalOrderHost(row, domains);
  if (orderHost) domains.push(orderHost);
  const trusted = host && (row.origin === "catalog" || domains.includes(host));
  return {
    url: trusted ? url : null,
    unusableUrl: Boolean(raw?.trim() && !trusted),
    host: trusted ? host : null,
    domains,
    orderHost,
  };
}

type AcceptedListingEvidence = {
  vendorId: VendorId;
  url: string | null;
  sku: string | null;
  orderHost?: string;
};

/** Hashable listing evidence from the same accepted lines the verifier reads.
 * An overfull set supplies no additional admission evidence. */
export async function readAcceptedProductListingEvidence(
  db: Database,
  member: CaptureMember,
  productIds: ProductId[],
): Promise<Record<string, AcceptedListingEvidence[]>> {
  if (!productIds.length) return {};
  const { rows } = await repositoryQueries(db).execute<BindingRow>(sql`
    WITH owned AS (${ownedProductPurchases(member, productIds)}),
      accepted AS (${acceptedListingRows(member)}),
      ranked AS (
        SELECT *, row_number() OVER (
          PARTITION BY "productId" ORDER BY "vendorId", url, sku, "lineName"
        ) AS position
        FROM accepted
      )
    SELECT * FROM ranked WHERE position <= ${maxBindings + 1}
  `);
  const evidence: Record<string, AcceptedListingEvidence[]> = {};
  for (const [id, bindings] of Object.entries(
    groupBy(rows, (row) => row.productId),
  )) {
    if (bindings.length > maxBindings) continue;
    evidence[id] = bindings.flatMap((row) => {
      const { url, unusableUrl, domains, orderHost } = readListingUrl(
        row,
        row.url,
      );
      // Use the Vendor identity for a URL-less receipt. Browser account hosts
      // can change without providing any new public listing evidence.
      const vendorWebsite =
        !unusableUrl && row.website && normalizeBrowserDomain(row.website);
      if (
        !row.vendorId ||
        (!url &&
          !(
            row.issuer &&
            (vendorWebsite || orderHost || (row.sku && domains.length))
          ))
      )
        return [];
      return [
        {
          vendorId: row.vendorId,
          url: url?.href ?? null,
          sku: row.sku,
          ...(!url && orderHost && { orderHost }),
        },
      ];
    });
  }
  return evidence;
}

/** Read current local authority after the caller has fenced the Run and Product. */
export async function readPublicProductListingBindings(
  db: Database,
  member: CaptureMember,
  productId: ProductId,
): Promise<PublicProductListingBinding[]> {
  const inventory = await ownedInventoryProducts(
    db,
    member,
    [productId],
    false,
  );
  const { rows } = await repositoryQueries(db).execute<BindingRow>(sql`
    WITH owned AS (${ownedProductPurchases(member, [productId])}),
    accepted AS (${acceptedListingRows(member)}), bound AS (
      SELECT ${"browser"}::text AS origin, evidence."productId", evidence."vendorId",
        ${vendor.website}, ${vendor.browserDomains},
        NULL::text AS "lineName", evidence.url, evidence.sku, issuer.slug AS issuer,
        NULL::text AS "externalId", NULL::text AS source, NULL::text AS kind,
        NULL::text AS "orderUrlTemplate"
      FROM "BrowserProductEvidence" evidence
      JOIN ${vendor} ON ${vendor.id} = evidence."vendorId" AND ${notDeleted(vendor)}
      LEFT JOIN "ExternalSource" issuer ON issuer."vendorId" = ${vendor.id} AND issuer.issuer
      WHERE evidence."productId" = ${productId}
        AND evidence."ledgerPartyId" = ${member.ledgerPartyId}
        AND EXISTS (SELECT FROM owned WHERE owned."vendorId" = evidence."vendorId")
      UNION ALL
      SELECT ${"catalog"}::text, id."entityId", source."vendorId",
        ${vendor.website}, ${vendor.browserDomains},
        NULL, id.url, NULL, CASE WHEN source.issuer THEN source.slug END,
        id."externalId", id.source, id.kind, NULL::text
      FROM "EntityExternalId" id
      JOIN "ExternalSource" source ON source.slug = id.source
      LEFT JOIN ${vendor} ON ${vendor.id} = source."vendorId" AND ${notDeleted(vendor)}
      WHERE id."entityId" = ${productId} AND id."entityKind" = ${entitySchema.enum.product}
        AND ${notDeleted("id")}
        AND (${inventory.has(productId)} OR EXISTS (SELECT FROM owned))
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
    const { url, unusableUrl, host, domains } = readListingUrl(row, raw);
    const add = (binding: PublicProductListingBinding) =>
      unique.set(JSON.stringify(binding), binding);
    if (url && host) {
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
    if (row.origin === "line" && !url) {
      for (const domain of domains)
        add({
          productId,
          host: domain,
          url: null,
          ...(unusableUrl && { unusableUrl: true }),
          lineName: row.lineName,
          sku: row.sku,
          issuer: row.issuer,
          identifier: null,
        });
    }
  }
  return [...unique.values()];
}

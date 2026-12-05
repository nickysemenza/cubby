import {
  canonicalExternalIdUrl,
  externalIdKind,
} from "@cubby/schemas/external-id";
import type { ProductId } from "@cubby/schemas/identifiers";
import {
  shopifyVariantId,
  type ProductFetchPageMarkdownOut,
} from "@cubby/schemas/product";
import { and, asc, desc, eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityExternalId } from "~/server/db/schema";

const isHttpUrl = (value: string | null | undefined): value is string => {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

/**
 * Collect deduplicated public HTTP(S) product listing URLs recorded for a
 * Product: first its live EntityExternalId canonical URLs (including Amazon
 * ASIN URLs), then order-line `productUrl` evidence from accepted imports and
 * bound source observations.
 */
async function loadProductIdentifiers(db: Database, productId: ProductId) {
  const q = getDb(db);
  return q
    .select({
      source: entityExternalId.source,
      kind: entityExternalId.kind,
      externalId: entityExternalId.externalId,
      url: entityExternalId.url,
    })
    .from(entityExternalId)
    .where(
      and(
        eq(entityExternalId.entityId, productId),
        notDeleted(entityExternalId),
      ),
    )
    .orderBy(
      desc(entityExternalId.isPrimary),
      asc(entityExternalId.createdAt),
      asc(entityExternalId.id),
    );
}

async function resolveProductPublicUrls(
  db: Database,
  productId: ProductId,
  externalIds: Awaited<ReturnType<typeof loadProductIdentifiers>>,
) {
  const q = getDb(db);
  const urls: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string | null | undefined) => {
    if (!isHttpUrl(candidate) || seen.has(candidate)) return;
    seen.add(candidate);
    urls.push(candidate);
  };

  for (const row of externalIds) {
    const parsedKind = externalIdKind.safeParse(row.kind);
    if (!parsedKind.success) {
      push(row.url);
      continue;
    }
    push(
      canonicalExternalIdUrl({
        source: row.source,
        kind: parsedKind.data,
        externalId: row.externalId,
        url: row.url,
      }),
    );
  }

  const observed = await q.execute<{ url: string }>(sql`
    SELECT url
    FROM (
      SELECT
        obs.extraction->'candidate'->'lines'->(isp."lineIndex")->>'productUrl' AS url,
        iso."createdAt" AS observed_at
      FROM "ImportSourceProduct" isp
      JOIN "ImportSourceOrder" iso ON iso.id = isp."sourceOrderId"
      JOIN "SourceOrderObservation" obs ON obs.id = iso."acceptedObservationId"
      WHERE isp."productId" = ${productId}::uuid
        AND obs.extraction->'candidate'->'lines'->(isp."lineIndex")->>'productUrl' IS NOT NULL
      UNION ALL
      SELECT
        obs.extraction->'candidate'->'lines'->((binding->>'lineIndex')::int)->>'productUrl' AS url,
        obs."createdAt" AS observed_at
      FROM "SourceOrderObservation" obs
      CROSS JOIN LATERAL jsonb_array_elements(obs."productBindings") binding
      WHERE binding->>'productId' = ${productId}::text
        AND binding->>'lineIndex' ~ '^[0-9]+$'
        AND obs.extraction->'candidate'->'lines'->((binding->>'lineIndex')::int)->>'productUrl' IS NOT NULL
    ) candidate_urls
    ORDER BY observed_at DESC
    LIMIT 20
  `);

  for (const row of observed.rows) push(row.url);
  return urls;
}

export async function productShopIdentifiers(db: Database, id: ProductId) {
  const ids = await loadProductIdentifiers(db, id);
  const variantIds = ids
    .filter(
      (row) =>
        row.kind === "item_number" &&
        shopifyVariantId.safeParse(row.externalId).success,
    )
    .map((row) => row.externalId);
  const gtins = ids
    .filter((row) => row.kind === "gtin_14")
    .map((row) => row.externalId);
  return [
    ...variantIds,
    ...gtins,
    ...(await resolveProductPublicUrls(db, id, ids)),
  ];
}

export async function fetchProductPageMarkdownForProduct(
  db: Database,
  productId: ProductId,
  fetchMarkdown: (
    url: string,
    options?: { useBrowserFallback?: boolean },
  ) => Promise<ProductFetchPageMarkdownOut>,
  options?: { useBrowserFallback?: boolean },
): Promise<ProductFetchPageMarkdownOut> {
  const urls = await resolveProductPublicUrls(
    db,
    productId,
    await loadProductIdentifiers(db, productId),
  );
  if (!urls.length) {
    throw new Error(
      "No public product URL is recorded on this Product; inspect the retailer order page in signed-in Chrome if needed.",
    );
  }
  let lastError: unknown;
  for (const url of urls) {
    try {
      return await fetchMarkdown(url, options);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Failed to fetch public product page markdown.");
}

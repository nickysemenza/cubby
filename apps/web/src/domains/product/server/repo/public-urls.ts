import {
  canonicalExternalIdUrl,
  externalIdKind,
} from "@cubby/schemas/external-id";
import type { ProductId } from "@cubby/schemas/identifiers";
import {
  shopifyVariantId,
  type ProductFetchPageMarkdownOut,
} from "@cubby/schemas/product";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { and, asc, desc, eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityExternalId } from "~/server/db/schema";
import { ExternalFetchError } from "~/server/external-fetch";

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
export async function loadProductIdentifiers(
  db: Database,
  productId: ProductId,
) {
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

export async function resolveProductPublicUrls(
  db: Database,
  productId: ProductId,
  externalIds: Awaited<ReturnType<typeof loadProductIdentifiers>>,
  boundUrls?: readonly string[],
) {
  const urls: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string | null | undefined) => {
    if (!isHttpUrl(candidate) || seen.has(candidate)) return;
    seen.add(candidate);
    urls.push(candidate);
  };

  // An identifier's recorded URL is opened later, so it passes the same
  // strict verifier as any page Cubby reopens: HTTPS, no credentials, no
  // redirect, action, token or email parameter. An ASIN's canonical URL is
  // built, not recorded, and passes it by construction.
  const pushVerified = (candidate: string | null | undefined) =>
    push(candidate ? verifiedPageUrl(candidate) : null);
  for (const row of externalIds) {
    const parsedKind = externalIdKind.safeParse(row.kind);
    if (!parsedKind.success) {
      pushVerified(row.url);
      continue;
    }
    pushVerified(
      canonicalExternalIdUrl({
        source: row.source,
        kind: parsedKind.data,
        externalId: row.externalId,
        url: row.url,
      }),
    );
  }

  if (boundUrls) {
    boundUrls.forEach(push);
    return urls;
  }
  const observed = await getDb(db).execute<{ url: string }>(sql`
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
    GROUP BY url
    ORDER BY max(observed_at) DESC, url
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

export async function fetchProductPageMarkdownForProduct<
  Options extends { useBrowserFallback?: boolean },
>(
  db: Database,
  productId: ProductId,
  fetchMarkdown: (
    url: string,
    options?: Options,
  ) => Promise<ProductFetchPageMarkdownOut>,
  options?: Options,
): Promise<ProductFetchPageMarkdownOut> {
  const urls = await resolveProductPublicUrls(
    db,
    productId,
    await loadProductIdentifiers(db, productId),
  );
  if (!urls.length) {
    return {
      outcome: "unavailable",
      reason: "missing_public_url",
      url: null,
      finalUrl: null,
      status: null,
      detail:
        "No public product URL is recorded on this Product; inspect the retailer order page in signed-in Chrome if needed.",
      nextAction: "use_signed_in_chrome",
      browserFallbackAttempted: false,
      attemptedUrls: [],
    };
  }
  let lastUnavailable: Extract<
    ProductFetchPageMarkdownOut,
    { outcome: "unavailable" }
  > | null = null;
  for (const url of urls) {
    try {
      const outcome = await fetchMarkdown(url, options);
      if (outcome.outcome === "ok") return outcome;
      lastUnavailable = outcome;
    } catch (error) {
      if (error instanceof ExternalFetchError && error.code === "blocked-url") {
        throw error;
      }
      lastUnavailable = {
        outcome: "unavailable",
        reason: "network_error",
        url,
        finalUrl: null,
        status: null,
        detail: getErrorMessage(error),
        nextAction: "use_signed_in_chrome",
        browserFallbackAttempted: false,
      };
    }
  }
  return {
    ...(lastUnavailable ?? {
      outcome: "unavailable" as const,
      reason: "network_error" as const,
      url: urls.at(-1) ?? null,
      finalUrl: null,
      status: null,
      detail: "Failed to fetch public product page markdown.",
      nextAction: "use_signed_in_chrome" as const,
      browserFallbackAttempted: false,
    }),
    attemptedUrls: urls,
  };
}

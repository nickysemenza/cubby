/**
 * Fill proven identity gaps from an exact catalog variant.
 *
 * For each eligible Product (`loadCatalogIdentityCandidates`), the router
 * names the providers its identifiers reach. Recorded order-line facts outrank
 * any catalog. The Shopify catalog is asked once per batch for every distinct
 * exact input (variant id, GTIN or public product page); a Product is filled
 * only when every answered input names one and the same variant, and only its
 * absent GTIN is written, through the Product writer. Two variants are
 * ambiguous; a GTIN that disagrees with the Product's or belongs to another
 * Product is a contradiction returned with both sources for review, and one
 * variant matched by several Products in the batch fills none of them (they
 * may be duplicates, which only a member decides). Nothing
 * is merged, received, priced or paid for, and a provider failure is returned
 * for the caller's retry rather than guessed around.
 */
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { normalizeGtin } from "@cubby/schemas/external-id";
import type { ProductId } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import {
  fillCatalogGtin,
  loadCatalogIdentityCandidates,
  type CatalogGtinWrite,
  type CatalogIdentityCandidate,
} from "~/domains/product/server/repo/catalog-identity";
import {
  claimCatalogLookups,
  finishCatalogLookup,
  resumeCatalogQualityWaits,
} from "~/domains/product/server/repo/catalog-requests";
import {
  routeCatalogProviders,
  SHOPIFY_CATALOG_BATCH,
  type CatalogWait,
} from "~/domains/product/server/repo/catalog-routing";
import {
  getCachedUpcRows,
  isFreshUpcRow,
  isUpcHit,
} from "~/domains/product/server/repo/upc-lookup-cache";
import {
  catalogInputIdentifier,
  lookupShopifyVariants,
} from "~/domains/shop/server/service/catalog";
import { requestUsdaRelease } from "~/domains/usda-release/server/service/client";
import { USDAClient } from "~/server/clients/usda";
import type { Database } from "~/server/db";

/** The catalog's answer for one batch of exact inputs. */
export type CatalogVariant = {
  variantId: string;
  gtin: string | null;
  productUrl: string | null;
  inputs: readonly { id: string; match: "exact" | "featured" }[];
};

export interface CatalogIdentityPorts {
  foodIds?: (gtins: string[]) => Promise<(number | null)[]>;
  lookupVariants(identifiers: string[]): Promise<CatalogVariant[]>;
}

const shopifyCatalogPorts: CatalogIdentityPorts = {
  lookupVariants: async (identifiers) =>
    (await lookupShopifyVariants(identifiers)).variants,
};

export type CatalogIdentityOutcome =
  | {
      productId: ProductId;
      status: "review" | "no_match" | "ambiguous";
      provider: "usda_branded" | "upc_catalog";
      reason: string;
    }
  | {
      productId: ProductId;
      status: "filled";
      gtin: string;
      sourceUrl: string | null;
    }
  | { productId: ProductId; status: "recorded_facts_first" }
  | { productId: ProductId; status: "waiting"; waits: CatalogWait[] }
  | { productId: ProductId; status: "no_match" }
  | { productId: ProductId; status: "ambiguous"; variantIds: string[] }
  | {
      productId: ProductId;
      status: "possible_duplicate";
      gtin: string;
      productIds: ProductId[];
    }
  | {
      productId: ProductId;
      status: "conflict";
      recorded: Extract<CatalogGtinWrite, { status: "conflict" }>["recorded"];
      catalog: Extract<CatalogGtinWrite, { status: "conflict" }>["catalog"];
    }
  | { productId: ProductId; status: "unchanged"; reason: string }
  | { productId: ProductId; status: "failed"; error: string };

/** Actor for automatic catalog fills: system, attributed to the provider. */
const catalogActor = (): ActorContext => ({
  ...systemActor(),
  agentId: "catalog:shopify",
});

/** Inputs as the catalog echoes them back, dropping any it would refuse. */
function catalogInputs(identifiers: readonly string[]): Map<string, string> {
  const inputs = new Map<string, string>();
  for (const raw of identifiers) {
    try {
      inputs.set(catalogInputIdentifier(raw), raw);
    } catch {
      // SILENT: a credentialed URL is never sent; the other inputs still are.
      continue;
    }
  }
  return inputs;
}

/**
 * The single exact variant every answered input names, or why there is none.
 * An input the catalog matched only as "featured" proves nothing.
 */
export function exactCatalogVariant(
  inputs: ReadonlySet<string>,
  variants: readonly CatalogVariant[],
):
  | { status: "unique"; variant: CatalogVariant }
  | { status: "no_match" }
  | { status: "ambiguous"; variantIds: string[] } {
  const matched = variants.filter((variant) =>
    variant.inputs.some(
      (input) => input.match === "exact" && inputs.has(input.id),
    ),
  );
  const ids = [...new Set(matched.map((variant) => variant.variantId))];
  if (ids.length === 0) return { status: "no_match" };
  if (ids.length > 1) return { status: "ambiguous", variantIds: ids.sort() };
  return { status: "unique", variant: matched[0]! };
}

async function lookupBatches(
  ports: CatalogIdentityPorts,
  identifiers: readonly string[],
): Promise<CatalogVariant[]> {
  const variants: CatalogVariant[] = [];
  for (
    let index = 0;
    index < identifiers.length;
    index += SHOPIFY_CATALOG_BATCH
  )
    variants.push(
      ...(await ports.lookupVariants(
        identifiers.slice(index, index + SHOPIFY_CATALOG_BATCH),
      )),
    );
  return variants;
}

// Barcodes already satisfy the identifier check. Surface exact supporting
// facts for member review without replacing a chosen food or brand.
async function barcodeEvidence(
  db: Database,
  candidates: CatalogIdentityCandidate[],
  ports: CatalogIdentityPorts,
): Promise<CatalogIdentityOutcome[]> {
  const selected = candidates.flatMap(({ productId, facts, identityGap }) => {
    if (identityGap) return [];
    const route = routeCatalogProviders(facts).routes.find(
      (row) =>
        row.provider === "usda_branded" || row.provider === "upc_catalog",
    );
    if (!route) return [];
    return [
      {
        productId,
        food: route.provider === "usda_branded",
        codes: route.identifiers,
      },
    ];
  });
  const codes = (food: boolean) => [
    ...new Set(
      selected.filter((row) => row.food === food).flatMap((row) => row.codes),
    ),
  ];
  const foods = codes(true);
  const cache = await getCachedUpcRows(db, [
    ...new Set(
      codes(false).flatMap((code) =>
        [8, 12, 13, 14]
          .map((length) => code.slice(-length))
          .filter((encoding) => normalizeGtin(encoding) === code),
      ),
    ),
  ]);
  const now = new Date();
  const hits = cache.filter((row) => isUpcHit(row) && isFreshUpcRow(row, now));
  let ids: (number | null)[] = [];
  let unavailable: string | undefined;
  if (foods.length)
    try {
      ids = ports.foodIds
        ? await ports.foodIds(foods)
        : (
            await new USDAClient(requestUsdaRelease()).findFoodsBatch(
              foods.map((gtin_upc) => ({ kind: "upc", gtin_upc })),
            )
          ).map((row) => row?.fdc_id ?? null);
    } catch (error) {
      unavailable = "USDA lookup unavailable: " + getErrorMessage(error);
    }
  return selected.map(({ productId, food, codes }) => {
    if (food && unavailable)
      return { productId, status: "failed", error: unavailable };
    const matches = [
      ...new Set(
        food
          ? codes.flatMap((code) => {
              const id = ids[foods.indexOf(code)];
              return id ? ["USDA FDC " + id] : [];
            })
          : hits.flatMap((hit) =>
              codes.includes(normalizeGtin(hit.upc) ?? "")
                ? ["UPC " + hit.name]
                : [],
            ),
      ),
    ];
    return {
      productId,
      provider: food ? "usda_branded" : "upc_catalog",
      status:
        matches.length > 1
          ? "ambiguous"
          : matches.length
            ? "review"
            : "no_match",
      reason:
        matches.join(" · ") ||
        (food ? "No USDA barcode match" : "No fresh UPC cache match"),
    };
  });
}

/**
 * Try to fill each Product's identity from the catalog. Lookups for every
 * candidate are deduplicated and batched; each fill is its own fenced write.
 * A provider failure fails the whole batch's catalog candidates, so a caller
 * with retry machinery can try again rather than record a false "no match".
 */
export async function fillProductIdentityFromCatalog(
  db: Database,
  productIds: readonly ProductId[],
  options: {
    ports?: CatalogIdentityPorts;
    actor?: ActorContext;
    requestIds?: ReadonlyMap<ProductId, string>;
  } = {},
): Promise<CatalogIdentityOutcome[]> {
  const ports = options.ports ?? shopifyCatalogPorts;
  const actor = options.actor ?? catalogActor();
  const candidates = await loadCatalogIdentityCandidates(db, [
    ...new Set(productIds),
  ]);
  const outcomes = await barcodeEvidence(db, candidates, ports);
  const catalogCandidates: Array<{
    candidate: CatalogIdentityCandidate;
    inputs: Map<string, string>;
  }> = [];
  for (const candidate of candidates) {
    if (!candidate.identityGap) continue;
    const { routes, waits } = routeCatalogProviders(candidate.facts);
    if (routes[0]?.provider === "recorded_order_line") {
      outcomes.push({
        productId: candidate.productId,
        status: "recorded_facts_first",
      });
      continue;
    }
    const shopify = routes.find(
      (route) => route.provider === "shopify_catalog",
    );
    const inputs = shopify ? catalogInputs(shopify.identifiers) : new Map();
    if (inputs.size === 0) {
      outcomes.push({
        productId: candidate.productId,
        status: "waiting",
        waits:
          waits.length > 0 ? waits : [{ kind: null, reason: "no_identifier" }],
      });
      continue;
    }
    catalogCandidates.push({ candidate, inputs });
  }
  if (catalogCandidates.length === 0) return outcomes;

  const distinct = [
    ...new Set(catalogCandidates.flatMap(({ inputs }) => [...inputs.values()])),
  ];
  let variants: CatalogVariant[];
  try {
    variants = await lookupBatches(ports, distinct);
  } catch (error) {
    const message = `Catalog lookup failed: ${getErrorMessage(error)}`;
    return [
      ...outcomes,
      ...catalogCandidates.map(({ candidate }) => ({
        productId: candidate.productId,
        status: "failed" as const,
        error: message,
      })),
    ];
  }

  const matches: Array<{
    productId: ProductId;
    gtin: string;
    sourceUrl: string | null;
  }> = [];
  for (const { candidate, inputs } of catalogCandidates) {
    const { productId } = candidate;
    const exact = exactCatalogVariant(new Set(inputs.keys()), variants);
    if (exact.status !== "unique") {
      outcomes.push({ productId, ...exact });
      continue;
    }
    const gtin = exact.variant.gtin ? normalizeGtin(exact.variant.gtin) : null;
    if (!gtin) {
      outcomes.push({ productId, status: "no_match" });
      continue;
    }
    matches.push({ productId, gtin, sourceUrl: exact.variant.productUrl });
  }
  const claimants = new Map<string, ProductId[]>();
  for (const match of matches)
    claimants.set(match.gtin, [
      ...(claimants.get(match.gtin) ?? []),
      match.productId,
    ]);
  for (const { productId, gtin, sourceUrl } of matches) {
    const sharing = claimants.get(gtin) ?? [];
    if (sharing.length > 1) {
      outcomes.push({
        productId,
        status: "possible_duplicate",
        gtin,
        productIds: sharing.toSorted(),
      });
      continue;
    }
    const written = await fillCatalogGtin(
      db,
      {
        productId,
        gtin,
        sourceUrl,
        requestId: options.requestIds?.get(productId),
        expected: candidates.find((row) => row.productId === productId)!.facts,
      },
      actor,
    );
    if (written.status === "filled")
      outcomes.push({
        productId,
        status: "filled",
        gtin,
        sourceUrl,
      });
    else if (written.status === "conflict")
      outcomes.push({
        productId,
        status: "conflict",
        recorded: written.recorded,
        catalog: written.catalog,
      });
    else
      outcomes.push({ productId, status: "unchanged", reason: written.reason });
  }
  return outcomes;
}

/** Only newly requested products are eligible. A scheduled cover pass also
 * drains these requests if the after-commit wake was lost. */
export const CATALOG_LOOKUP_PAGE_SIZE = 10;

export async function runCatalogPage(
  db: Database,
  ports?: CatalogIdentityPorts,
) {
  const claims = await claimCatalogLookups(db, CATALOG_LOOKUP_PAGE_SIZE);
  const ready = claims.filter((row) => row.published);
  const waiting = claims.filter((row) => !row.published && !row.expired);
  await resumeCatalogQualityWaits(
    db,
    waiting.map((row) => row.productId),
  );
  if (!ready.length) return claims.length;
  const outcomes = await fillProductIdentityFromCatalog(
    db,
    ready.map((row) => row.productId),
    {
      ports,
      requestIds: new Map(ready.map((row) => [row.productId, row.requestId])),
    },
  );
  for (const claim of ready) {
    const outcome = outcomes.find((row) => row.productId === claim.productId);
    await finishCatalogLookup(db, claim, outcome ?? { status: "not_eligible" });
  }
  return claims.length;
}

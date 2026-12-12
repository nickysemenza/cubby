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
import { getErrorMessage } from "@cubby/shared";

import { scrubErrorMessage } from "~/lib/error-diagnostics";
import type { Database } from "~/server/db";
import {
  fillCatalogGtin,
  loadCatalogIdentityCandidates,
  type CatalogGtinWrite,
  type CatalogIdentityCandidate,
} from "~/server/domains/product/repo/catalog-identity";
import {
  routeCatalogProviders,
  SHOPIFY_CATALOG_BATCH,
  type CatalogWait,
} from "~/server/domains/product/repo/catalog-routing";
import {
  catalogInputIdentifier,
  lookupShopifyVariants,
} from "~/server/domains/shop/service/catalog";

/** The catalog's answer for one batch of exact inputs. */
export type CatalogVariant = {
  variantId: string;
  gtin: string | null;
  productUrl: string | null;
  inputs: readonly { id: string; match: "exact" | "featured" }[];
};

export interface CatalogIdentityPorts {
  lookupVariants(identifiers: string[]): Promise<CatalogVariant[]>;
}

const shopifyCatalogPorts: CatalogIdentityPorts = {
  lookupVariants: async (identifiers) =>
    (await lookupShopifyVariants(identifiers)).variants,
};

export type CatalogIdentityOutcome =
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

/**
 * Try to fill each Product's identity from the catalog. Lookups for every
 * candidate are deduplicated and batched; each fill is its own fenced write.
 * A provider failure fails the whole batch's catalog candidates, so a caller
 * with retry machinery can try again rather than record a false "no match".
 */
export async function fillProductIdentityFromCatalog(
  db: Database,
  productIds: readonly ProductId[],
  options: { ports?: CatalogIdentityPorts; actor?: ActorContext } = {},
): Promise<CatalogIdentityOutcome[]> {
  const ports = options.ports ?? shopifyCatalogPorts;
  const actor = options.actor ?? catalogActor();
  const candidates = await loadCatalogIdentityCandidates(db, [
    ...new Set(productIds),
  ]);
  const outcomes: CatalogIdentityOutcome[] = [];
  const catalogCandidates: Array<{
    candidate: CatalogIdentityCandidate;
    inputs: Map<string, string>;
  }> = [];
  for (const candidate of candidates) {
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
    const message = scrubErrorMessage(
      `Catalog lookup failed: ${getErrorMessage(error)}`,
    );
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
      { productId, gtin, sourceUrl },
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

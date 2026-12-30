import {
  browserHostMatchesDomain,
  normalizeBrowserDomain,
  type BrowserContextInput,
  type BrowserContextOut,
} from "@cubby/schemas/browser-companion";
import { normalizeGtin } from "@cubby/schemas/external-id";
import {
  parseEntityId,
  parseShortcodeFor,
  type ProductId,
  type ProductShortcode,
  type RecipeId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { isBrowserReviewHeld } from "@cubby/schemas/purchase-import";
import { recipeSourceValues } from "@cubby/schemas/recipe-shared";
import { DECISION_MODEL } from "@cubby/schemas/values/ai/models";
import { extractUrlAsin } from "@cubby/schemas/values/browser-domains";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { normalizeOrderKey } from "~/domains/purchase-money/server/repo/order-identity";
import { loadVendorDomains } from "~/domains/purchase-money/server/repo/sibling-vendors";
import {
  findLiveRecipesBySourceUrls,
  recipeHasDisplayableImageSql,
} from "~/domains/recipe/server/repo/source-url";
import { householdLocalDate } from "~/lib/household-date";
import { runDecisionChoice } from "~/server/ai/decision-model";
import { BROWSER_CONTEXT_MATCH_FEATURE } from "~/server/ai/policy/features";
import type { Database } from "~/server/db";
import {
  entityExternalId,
  externalSource,
} from "~/server/db/external-identifier-tables";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, mealRecipe, recipe } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import {
  ledgerParty,
  meal,
  price,
  project,
  purchase,
  wishlistItem,
} from "~/server/generated/entity-table-definitions.gen";
import { product } from "~/server/generated/identity-storage-tables.gen";
import { semanticProductCandidates } from "~/server/generic/embedding/service/semantic-search.service";

import { vendorDomainsOf } from "../policy/browser-policy";
import { ClipRefusal } from "../policy/clip-refusal";
import { sameStoreOrigin } from "../policy/domain-scope";
import type { CaptureMember } from "../repo/grants";
import { chargesNotice } from "../repo/open-charges";
import {
  classifyOrder,
  findMemberPurchasesByOrder,
  locatorsByUrl,
  observedOrders,
  readMemberPurchase,
  type KnownPurchase,
} from "../repo/order-memory";
import { productsByEvidence } from "../repo/product-evidence";
import {
  productPriceState,
  sellerlessPriceFrom,
  sellerScope,
} from "../repo/product-price";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { orderStatusOf, recommendedActionOf } from "../repo/purchase-state";
import {
  resolveStoreVendor,
  type StoreResolution,
} from "../repo/store-resolver";
import { findOpenHold } from "./answered-holds";
import { phaseLog, type PhaseLog } from "./phase-log";

const RECENT_LIMIT = 8;
const recipeSourceType = z.enum(recipeSourceValues);
const bookRecipeSource = sqlEnumConstant(
  recipeSourceType,
  recipeSourceType.enum.Book,
);

/** A barcode spelled as the GTIN-14 Cubby stores. */
const gtin14 = (value: string) => normalizeGtin(value.replace(/[\s-]/gu, ""));

const BARCODE_KINDS = new Set(["gtin", "upc", "ean", "isbn"]);
/** Identifiers a store issues: compared only within the page's Vendor. */
const VENDOR_SCOPED_KINDS = new Set(["sku", "variant_id", "mpn"]);

function recipeCookingSummary(db: Database, recipeId: RecipeId) {
  return repositoryQueries(db)
    .select({
      cookCount: sql<number>`count(DISTINCT ${meal.id})::int`,
      lastCookedAt: sql<string | null>`max(${meal.date})`,
    })
    .from(mealRecipe)
    .innerJoin(meal, eq(meal.id, mealRecipe.mealId))
    .where(
      and(
        eq(mealRecipe.recipeId, recipeId),
        isNull(mealRecipe.deletedAt),
        isNull(meal.deletedAt),
        lte(meal.date, householdLocalDate()),
      ),
    );
}

async function matchRecipe(
  db: Database,
  input: BrowserContextInput,
): Promise<BrowserContextOut["recipe"]> {
  const result = await findLiveRecipesBySourceUrls(db, [
    input.canonicalUrl,
    input.url,
  ]);
  if (result.kind !== "matched") return null;
  const recipeId = result.recipe.id;
  const [[cooked], [recipeRow]] = await Promise.all([
    recipeCookingSummary(db, recipeId),
    repositoryQueries(db)
      .select({ servings: recipe.servings })
      .from(recipe)
      .where(eq(recipe.id, recipeId))
      .limit(1),
  ]);
  return {
    shortcode: result.recipe.shortcode,
    title: result.recipe.title,
    servings:
      recipeRow?.servings && recipeRow.servings > 0 ? recipeRow.servings : null,
    cookCount: cooked?.cookCount ?? 0,
    lastCookedAt: cooked?.lastCookedAt ?? null,
    hasCover: result.recipe.hasCover,
  };
}

type ProductQuery = {
  url?: string | undefined;
  canonicalUrl?: string | undefined;
  identifiers?: BrowserContextInput["identifiers"];
  title?: string | undefined;
};

/**
 * Live Products carrying one of these store-issued identifiers (SKU, item or
 * internet number, MPN) that the page's Vendor itself issued: the
 * identifier's source belongs to one of these Vendors, or its recorded URL is
 * on one of their domains. That the member once bought the Product there is
 * not enough: another store's identical SKU names another item.
 */
async function vendorIssuedProducts(
  db: Database,
  vendorIds: readonly VendorId[],
  values: readonly string[],
): Promise<string[]> {
  const vendorSet = new Set<string>(vendorIds);
  const domains = [
    ...(await loadVendorDomains(db, vendorIds)).values(),
  ].flatMap(vendorDomainsOf);
  const matched = new Set<string>();
  const batchSize = 100;
  let after: string | undefined;
  const q = repositoryQueries(db);
  // URL domains use the same parser as Capture, including legacy listing URLs.
  // Walk indexed identifier candidates until the scoped result is determined.
  do {
    const rows = await q
      .select({
        cursor: entityExternalId.id,
        id: product.id,
        url: entityExternalId.url,
        sourceVendorId: externalSource.vendorId,
      })
      .from(entityExternalId)
      .innerJoin(product, eq(product.id, entityExternalId.entityId))
      .innerJoin(
        externalSource,
        eq(externalSource.slug, entityExternalId.source),
      )
      .where(
        and(
          isNull(entityExternalId.deletedAt),
          isNull(product.deletedAt),
          inArray(entityExternalId.kind, [
            "retailer_sku",
            "item_number",
            "internet_number",
            "manufacturer_part",
          ]),
          inArray(entityExternalId.externalId, [...values]),
          after ? gt(entityExternalId.id, after) : undefined,
        ),
      )
      .orderBy(asc(entityExternalId.id))
      .limit(batchSize);
    for (const { id, url, sourceVendorId } of rows) {
      const host = url ? normalizeBrowserDomain(url) : null;
      if (
        (sourceVendorId && vendorSet.has(sourceVendorId)) ||
        (host &&
          domains.some((domain) => browserHostMatchesDomain(host, domain)))
      ) {
        matched.add(id);
        if (matched.size === 2) return [...matched];
      }
    }
    after = rows.length === batchSize ? rows.at(-1)!.cursor : undefined;
  } while (after);
  return [...matched];
}

/**
 * The Vendors a Product match may read: the page's Vendor family (siblings
 * included) for listing-URL evidence, and exactly the page's own Vendor for
 * store-issued SKU, MPN and variant ids.
 */
export type ProductMatchScope = {
  vendorIds: readonly VendorId[];
  exactVendorIds: readonly VendorId[];
};

const NO_VENDOR: ProductMatchScope = { vendorIds: [], exactVendorIds: [] };

/**
 * The live Products a page names, by identity that holds across stores
 * (ASIN, barcode, a recorded listing URL) or, within exactly the page's own
 * Vendor (never a sibling), by a store-issued SKU, MPN or variant id.
 */
async function productCandidates(
  db: Database,
  member: CaptureMember,
  input: ProductQuery,
  scope: ProductMatchScope,
): Promise<string[]> {
  const q = repositoryQueries(db);
  const identifiers = input.identifiers ?? [];
  const trustedCanonicalUrl =
    input.canonicalUrl &&
    (!input.url || sameStoreOrigin(input.canonicalUrl, input.url))
      ? input.canonicalUrl
      : undefined;
  const asins = [
    ...new Set([
      ...identifiers
        .filter((id) => id.kind === "asin")
        .map((id) => id.value.toUpperCase()),
      ...[
        extractUrlAsin(trustedCanonicalUrl),
        extractUrlAsin(input.url),
      ].filter((v): v is string => v !== null),
    ]),
  ];
  const barcodes = [
    ...new Set(
      identifiers.flatMap((id) =>
        BARCODE_KINDS.has(id.kind) ? [gtin14(id.value)].filter(Boolean) : [],
      ) as string[],
    ),
  ];
  const urls = [
    ...new Set([input.url, trustedCanonicalUrl].filter(Boolean) as string[]),
  ];
  const skus = [
    ...new Set(
      identifiers
        .filter((id) => VENDOR_SCOPED_KINDS.has(id.kind))
        .map((id) => id.value),
    ),
  ];
  const globalPredicates = [
    ...(asins.length
      ? [
          and(
            eq(entityExternalId.kind, "asin"),
            inArray(entityExternalId.externalId, asins),
          ),
        ]
      : []),
    ...(barcodes.length
      ? [
          and(
            eq(entityExternalId.kind, "gtin_14"),
            inArray(entityExternalId.externalId, barcodes),
          ),
        ]
      : []),
    ...(urls.length ? [inArray(entityExternalId.url, urls)] : []),
  ];
  const global = globalPredicates.length
    ? await q
        .selectDistinct({ id: product.id })
        .from(entityExternalId)
        .innerJoin(product, eq(product.id, entityExternalId.entityId))
        .where(
          and(
            isNull(entityExternalId.deletedAt),
            isNull(product.deletedAt),
            or(...globalPredicates),
          ),
        )
        .limit(3)
    : [];
  const scoped = [
    ...(await productsByEvidence(db, member, scope, { urls, skus })),
    ...(skus.length && scope.exactVendorIds.length
      ? await vendorIssuedProducts(db, scope.exactVendorIds, skus)
      : []),
  ];
  return [...new Set([...global.map((row) => row.id as string), ...scoped])];
}

export type ProductMatchResult =
  | {
      kind: "matched";
      id: ProductId;
      shortcode: ProductShortcode;
      name: string;
      hasCover: boolean;
    }
  | { kind: "none" }
  | { kind: "ambiguous" };

/**
 * Resolve one live Product from strong identifiers, listing URL, SKU or exact
 * name (case-insensitive), distinguishing "no match" from "multiple candidates"
 * so callers never create a duplicate when two Products match.
 */
export async function findProductMatch(
  db: Database,
  member: CaptureMember,
  input: ProductQuery,
  scope: ProductMatchScope = NO_VENDOR,
): Promise<ProductMatchResult> {
  const q = repositoryQueries(db);
  const candidates = await productCandidates(db, member, input, scope);
  if (candidates.length > 1) return { kind: "ambiguous" };
  let productId = candidates.length === 1 ? candidates[0]! : null;
  if (!productId && input.title) {
    const byName = await q
      .select({ id: product.id })
      .from(product)
      .where(
        and(
          isNull(product.deletedAt),
          sql`lower(${product.name}) = lower(${input.title})`,
        ),
      )
      .limit(2);
    if (byName.length > 1) return { kind: "ambiguous" };
    if (byName.length === 1) productId = byName[0]!.id;
  }
  if (!productId) return { kind: "none" };
  const [row] = await q
    .select({
      shortcode: product.shortcode,
      name: product.name,
      hasCover: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
    })
    .from(product)
    .where(
      and(
        eq(product.id, parseEntityId("product", productId)),
        isNull(product.deletedAt),
      ),
    );
  if (!row) return { kind: "none" };
  return {
    kind: "matched",
    id: parseEntityId("product", productId),
    shortcode: parseShortcodeFor("product", row.shortcode),
    name: row.name,
    hasCover: !!row.hasCover,
  };
}

/** Whether clipping this page would fill the seller on one of the Product's Prices. */
async function productLacksSeller(
  db: Database,
  member: CaptureMember,
  productId: ProductId,
  page: ProductQuery,
  store?: StoreResolution,
): Promise<boolean> {
  const scope = page.url
    ? await sellerScope(db, member, page.url, page.canonicalUrl, store)
    : null;
  if (!scope) return false;
  const rows = await repositoryQueries(db)
    .select({ id: price.id })
    .from(price)
    .where(
      and(eq(price.productId, productId), sellerlessPriceFrom(scope.hosts)),
    )
    .limit(1);
  return rows.length > 0;
}

async function hydrateProductMemory(
  db: Database,
  member: CaptureMember,
  found: {
    id: ProductId;
    shortcode: ProductShortcode;
    name: string;
    hasCover: boolean;
  },
  page: ProductQuery,
  store?: StoreResolution,
): Promise<NonNullable<BrowserContextOut["product"]>> {
  const q = repositoryQueries(db);
  const productId = found.id;
  const [[history], wishlistRows, priceState, lacksSeller] = await Promise.all([
    q
      .select({
        purchaseCount: sql<number>`count(DISTINCT ${expense.purchaseId})::int`,
        lastPurchasedAt: sql<string | null>`max(${expense.date})`,
      })
      .from(expense)
      .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
      .where(
        and(
          eq(expense.productId, productId),
          isNull(expense.deletedAt),
          isNull(purchase.deletedAt),
          memberOwnsPurchase(member),
        ),
      ),
    q
      .select({ partyShortcode: ledgerParty.shortcode })
      .from(wishlistItem)
      .innerJoin(ledgerParty, eq(ledgerParty.id, wishlistItem.ledgerPartyId))
      .where(
        and(
          eq(wishlistItem.productId, productId),
          isNull(wishlistItem.deletedAt),
          isNull(ledgerParty.deletedAt),
        ),
      ),
    productPriceState(db, productId),
    productLacksSeller(db, member, productId, page, store),
  ]);
  return {
    shortcode: found.shortcode,
    name: found.name,
    purchaseCount: history?.purchaseCount ?? 0,
    lastPurchasedAt: history?.lastPurchasedAt ?? null,
    wishlistPartyIds: [
      ...new Set(
        wishlistRows.map((row) =>
          parseShortcodeFor("ledgerParty", row.partyShortcode),
        ),
      ),
    ],
    hasCover: found.hasCover,
    lacksPrice: priceState === "missing",
    lacksSeller,
  };
}

/**
 * The Product a page names, with the member's own history of it: purchase
 * count and last date come only from Purchases the member owns.
 * Two candidate Products are ambiguous and match nothing.
 */
export async function matchProduct(
  db: Database,
  member: CaptureMember,
  input: ProductQuery,
  scope: ProductMatchScope = NO_VENDOR,
  /** The store of `input.url`, when already resolved. */
  store?: StoreResolution,
): Promise<BrowserContextOut["product"]> {
  const found = await findProductMatch(db, member, input, scope);
  if (found.kind !== "matched") return null;
  return hydrateProductMemory(db, member, found, input, store);
}

const FUZZY_PRODUCT_EXACT_MIN = 0.72;
const FUZZY_RECIPE_EXACT_MIN = 0.75;

/**
 * Jev fuzzy Product lookup when exact ASIN/GTIN/URL/SKU matching finds nothing.
 * Combines pg_trgm trigram similarity + existing semantic Product vector search,
 * then asks `DECISION_MODEL` in one closed-set call. An incomplete search can
 * return a usable match, but reports a failure if it finds none.
 */
async function matchFuzzyProducts(
  db: Database,
  input: BrowserContextInput,
  title: string,
): Promise<BrowserContextOut["fuzzyProduct"]> {
  const q = repositoryQueries(db);
  const projection = {
    id: product.id,
    shortcode: product.shortcode,
    name: product.name,
    hasCover: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
  };
  const [trigramResult, semanticResult] = await Promise.allSettled([
    q
      .select(projection)
      .from(product)
      .where(
        and(
          isNull(product.deletedAt),
          sql`similarity(lower(${product.name}), lower(${title})) >= 0.2`,
        ),
      )
      .orderBy(desc(sql`similarity(lower(${product.name}), lower(${title}))`))
      .limit(10),
    semanticProductCandidates(db, title, 8, { interactive: true }),
  ]);
  const trigramRows =
    trigramResult.status === "fulfilled" ? trigramResult.value : [];
  const semanticRows =
    semanticResult.status === "fulfilled" ? semanticResult.value : null;

  const seenIds = new Set<string>();
  const candidates: Array<{
    id: ProductId;
    shortcode: ProductShortcode;
    name: string;
    hasCover: boolean;
  }> = [];
  const append = (row: (typeof trigramRows)[number]) => {
    if (seenIds.has(row.id)) return;
    seenIds.add(row.id);
    candidates.push({
      id: parseEntityId("product", row.id),
      shortcode: parseShortcodeFor("product", row.shortcode),
      name: row.name,
      hasCover: Boolean(row.hasCover),
    });
  };
  for (const row of trigramRows) append(row);
  const semanticList = Array.isArray(semanticRows) ? semanticRows : [];
  const unmatched = () => {
    if (trigramResult.status === "rejected") throw trigramResult.reason;
    if (semanticResult.status === "rejected") throw semanticResult.reason;
    if (!Array.isArray(semanticRows))
      throw new Error("Similar Products were compared by name only.");
    return null;
  };
  const missingSemanticIds = semanticList
    .map((row) => row.item.entityId)
    .filter((id) => !seenIds.has(id))
    .slice(0, Math.max(0, 12 - candidates.length));
  if (missingSemanticIds.length > 0) {
    const extraRows = await q
      .select(projection)
      .from(product)
      .where(
        and(
          inArray(product.id, missingSemanticIds as never),
          isNull(product.deletedAt),
        ),
      );
    for (const row of extraRows) append(row);
  }
  if (candidates.length === 0) return unmatched();

  const subjectLines = [
    `Page title: ${title}`,
    `Page URL: ${input.url}`,
    ...(input.snippet ? [`Page snippet: ${input.snippet}`] : []),
  ];
  const decision = await runDecisionChoice({
    feature: BROWSER_CONTEXT_MATCH_FEATURE,
    decisionModel: DECISION_MODEL,
    subject: subjectLines.join("\n"),
    rules:
      "Choose the existing household catalog Product that is the EXACT same physical product shown on this webpage (allowing different store phrasing, retailer suffixes, or wording). If none is the same product — including different models, accessories, or merely related items — choose none.",
    choices: candidates.map((c) => `${c.shortcode}: ${c.name}`),
    allowNone: true,
    usage: {
      db,
      operation: "browser_context.fuzzy_product",
    },
  });
  const winner =
    decision.selectedIndex !== null &&
    decision.selectedIndex < candidates.length &&
    decision.probability !== null &&
    decision.probability >= FUZZY_PRODUCT_EXACT_MIN
      ? candidates[decision.selectedIndex]!
      : null;
  return winner && decision.probability !== null
    ? {
        shortcode: winner.shortcode,
        name: winner.name,
        purchaseCount: 0,
        lastPurchasedAt: null,
        hasCover: winner.hasCover,
        confidence: decision.probability,
      }
    : unmatched();
}

/** Jev fuzzy Recipe lookup when exact source-URL matching finds nothing. */
async function matchFuzzyRecipe(
  db: Database,
  input: BrowserContextInput,
  title: string,
): Promise<BrowserContextOut["fuzzyRecipe"]> {
  const q = repositoryQueries(db);
  const candidates = await q
    .select({
      id: recipe.id,
      shortcode: recipe.shortcode,
      name: recipe.name,
      servings: recipe.servings,
      hasCover: recipeHasDisplayableImageSql(sql.raw('"Recipe"."id"')),
    })
    .from(recipe)
    .where(
      and(
        isNull(recipe.deletedAt),
        isNull(recipe.cookbookId),
        sql`${recipe.sourceType} IS DISTINCT FROM ${bookRecipeSource}`,
        sql`similarity(lower(${recipe.name}), lower(${title})) >= 0.25`,
      ),
    )
    .orderBy(desc(sql`similarity(lower(${recipe.name}), lower(${title}))`))
    .limit(10);
  if (candidates.length === 0) return null;

  const decision = await runDecisionChoice({
    feature: BROWSER_CONTEXT_MATCH_FEATURE,
    decisionModel: DECISION_MODEL,
    subject: [`Page title: ${title}`, `Page URL: ${input.url}`].join("\n"),
    rules:
      "Choose the existing household Recipe that is the EXACT same recipe as this webpage (allowing site name suffixes or minor punctuation differences). Otherwise choose none.",
    choices: candidates.map((c) => `${c.shortcode}: ${c.name}`),
    allowNone: true,
    usage: {
      db,
      operation: "browser_context.fuzzy_recipe",
    },
  });
  if (
    decision.selectedIndex === null ||
    decision.selectedIndex >= candidates.length ||
    decision.probability === null ||
    decision.probability < FUZZY_RECIPE_EXACT_MIN
  ) {
    return null;
  }
  const winner = candidates[decision.selectedIndex]!;
  const winnerShortcode = parseShortcodeFor("recipe", winner.shortcode);
  const [cooked] = await recipeCookingSummary(
    db,
    parseEntityId("recipe", winner.id),
  );
  return {
    shortcode: winnerShortcode,
    title: winner.name,
    servings: winner.servings && winner.servings > 0 ? winner.servings : null,
    cookCount: cooked?.cookCount ?? 0,
    lastCookedAt: cooked?.lastCookedAt ?? null,
    hasCover: Boolean(winner.hasCover),
    confidence: decision.probability,
  };
}

const purchaseOut = (
  known: KnownPurchase,
): NonNullable<BrowserContextOut["purchase"]> => ({
  shortcode: known.shortcode,
  title: known.label,
  date: known.date,
  amount: known.total === null ? null : Number(known.total) / 100,
  stage: known.state.stage,
  completenessScore: known.state.completenessScore,
  openGapCount: known.state.openGapCount,
  openGaps: known.state.openGaps,
  itemized: known.state.itemized,
  unlinkedItemCount: known.state.unlinkedItemCount,
  missingCoverCount: known.state.missingCoverCount,
  hasHeldEvidence: known.state.hasHeldEvidence,
  recommendedAction: recommendedActionOf(known.state),
});

/**
 * The member's order this page names at its Vendor: by a verified locator
 * the browser recorded for this detail URL, then by the order number (and,
 * only without one, the weaker candidates), compared normalized. Two
 * Purchases for one order are ambiguous and match nothing.
 */
async function matchOrder(
  db: Database,
  member: CaptureMember,
  vendorIds: readonly VendorId[],
  input: BrowserContextInput,
): Promise<{
  purchase: KnownPurchase | null;
  status: BrowserContextOut["orderStatus"];
}> {
  if (!vendorIds.length) return { purchase: null, status: null };
  const locators = await locatorsByUrl(
    db,
    member,
    vendorIds,
    [input.orderLocatorUrl, input.url, input.canonicalUrl].filter(
      Boolean,
    ) as string[],
  );
  const locatorOrderIds = [
    ...new Set(
      locators
        .flatMap((row) => (row.orderId ? [normalizeOrderKey(row.orderId)] : []))
        .filter(Boolean),
    ),
  ];
  const locatorPurchaseIds = [
    ...new Set(
      locators.flatMap((row) => (row.purchaseId ? [row.purchaseId] : [])),
    ),
  ];
  if (!input.orderId && locatorOrderIds.length > 1)
    return { purchase: null, status: null };
  const strong = input.orderId
    ? [input.orderId]
    : locatorOrderIds.length === 1
      ? locatorOrderIds
      : [];
  const orderIds = strong.length ? strong : (input.candidateOrderIds ?? []);
  const byOrder = await findMemberPurchasesByOrder(
    db,
    member,
    vendorIds,
    orderIds,
  );
  const matchedKeys = [...byOrder.keys()];
  if (!strong.length && matchedKeys.length > 1)
    return { purchase: null, status: null };
  const key = strong.length
    ? normalizeOrderKey(strong[0]!)
    : (matchedKeys[0] ?? null);
  let purchases = key ? (byOrder.get(key) ?? []) : [];
  if (!purchases.length && !key && locatorPurchaseIds.length === 1) {
    const located = await readMemberPurchase(
      db,
      member,
      locatorPurchaseIds[0]!,
    );
    purchases = located ? [located] : [];
  }
  if (!key) {
    const [only] = purchases;
    return only
      ? { purchase: only, status: orderStatusOf(only.state) }
      : { purchase: null, status: null };
  }
  const observed =
    (await observedOrders(db, member, vendorIds, [key])).get(key) ?? [];
  const holds = observed.filter((row) => isBrowserReviewHeld(row.extraction));
  const isHeld = !!(await findOpenHold(db, member, vendorIds, holds));
  const status = classifyOrder({
    purchases,
    held: isHeld,
    observed: observed.length > 0,
  });
  if (status === "ambiguous") return { purchase: null, status: null };
  const only = purchases[0] ?? null;
  if (only && isHeld && !only.state.hasHeldEvidence)
    only.state = { ...only.state, hasHeldEvidence: true };
  return {
    purchase: only,
    status: only && isHeld ? "held" : status,
  };
}

async function computeOrderListDiff(
  db: Database,
  member: CaptureMember,
  vendorIds: readonly VendorId[],
  rawOrderIds: readonly string[] | undefined,
): Promise<BrowserContextOut["orderListDiff"]> {
  if (!vendorIds.length || !rawOrderIds?.length) return null;
  const dedupedByKey = new Map<string, string>();
  for (const raw of rawOrderIds) {
    const key = normalizeOrderKey(raw);
    if (key && !dedupedByKey.has(key)) dedupedByKey.set(key, raw);
  }
  if (!dedupedByKey.size) return null;
  const [byOrder, held] = await Promise.all([
    findMemberPurchasesByOrder(
      db,
      member,
      vendorIds,
      [...dedupedByKey.values()],
      "history",
    ),
    observedOrders(db, member, vendorIds, [...dedupedByKey.values()], true),
  ]);
  let recordedCount = 0;
  let missingCount = 0;
  let gapCount = 0;
  let heldCount = 0;
  const missingOrderIds: string[] = [];
  const gapShortcodes: Array<
    NonNullable<BrowserContextOut["purchase"]>["shortcode"]
  > = [];
  for (const [key, rawId] of dedupedByKey) {
    const matches = byOrder.get(key) ?? [];
    if (matches.length > 0) {
      recordedCount++;
      const only = matches[0]!;
      const isHeld =
        only.state.hasHeldEvidence ||
        !!(await findOpenHold(db, member, vendorIds, held.get(key) ?? []));
      if (isHeld) {
        heldCount++;
      } else if (
        matches.length === 1 &&
        (!only.state.itemized ||
          only.state.unlinkedItemCount > 0 ||
          only.state.missingCoverCount > 0 ||
          only.state.repairableGapCount > 0)
      ) {
        gapCount++;
        if (gapShortcodes.length < 20) gapShortcodes.push(only.shortcode);
      }
    } else if (held.has(key)) {
      heldCount++;
    } else {
      missingCount++;
      if (missingOrderIds.length < 30) missingOrderIds.push(rawId);
    }
  }
  return {
    visibleCount: dedupedByKey.size,
    recordedCount,
    missingCount,
    missingOrderIds,
    gapCount,
    gapShortcodes,
    heldCount,
  };
}

async function recentTargets(db: Database, member: CaptureMember) {
  const q = repositoryQueries(db);
  const [projects, parties] = await Promise.all([
    q
      .select({ shortcode: project.shortcode, name: project.name })
      .from(project)
      .where(isNull(project.deletedAt))
      .orderBy(desc(project.updatedAt))
      .limit(RECENT_LIMIT),
    q
      .select({
        id: ledgerParty.id,
        shortcode: ledgerParty.shortcode,
        name: ledgerParty.name,
        kind: ledgerParty.kind,
      })
      .from(ledgerParty)
      .where(
        and(
          isNull(ledgerParty.deletedAt),
          inArray(ledgerParty.kind, ["member", "household"]),
        ),
      ),
  ]);
  const sortedParties = [...parties].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "member" ? -1 : 1;
    return (
      a.name.localeCompare(b.name) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    );
  });
  const currentParty = sortedParties.find((p) => p.id === member.ledgerPartyId);
  return {
    recentProjects: projects,
    wishlistParties: sortedParties.map((p) => ({
      shortcode: p.shortcode,
      name: p.name,
    })),
    currentPartyId: currentParty
      ? parseShortcodeFor("ledgerParty", currentParty.shortcode)
      : null,
  };
}

const NO_MATCH: BrowserContextOut = {
  purchase: null,
  orderStatus: null,
  product: null,
  fuzzyProduct: null,
  recipe: null,
  fuzzyRecipe: null,
  vendor: null,
  vendorAccount: null,
  orderListDiff: null,
  recentProjects: [],
};

/** The slow part: Products and Recipes that may be the page's under another name. */
async function matchSimilar(
  db: Database,
  input: BrowserContextInput,
  title: string,
  timing: PhaseLog,
): Promise<
  Pick<BrowserContextOut, "fuzzyProduct" | "fuzzyRecipe" | "similar">
> {
  const [found, dish] = await Promise.allSettled([
    matchFuzzyProducts(db, input, title),
    matchFuzzyRecipe(db, input, title),
  ]);
  timing.mark("similarMs");
  return {
    fuzzyProduct: found.status === "fulfilled" ? found.value : null,
    fuzzyRecipe: dish.status === "fulfilled" ? dish.value : null,
    similar:
      found.status === "fulfilled" && dish.status === "fulfilled"
        ? "checked"
        : "failed",
  };
}

/**
 * What Cubby already knows about the page the member opened the popup on:
 * the member's Purchase for the order at this Vendor (or its sibling), with
 * what it still lacks, the Product for its identifiers or URL, the store
 * scope "Remember" would approve, and quick picker targets. A known Vendor
 * answers even before the member has an account there. Nothing is stored.
 */
export async function lookupContext(
  db: Database,
  member: CaptureMember,
  input: BrowserContextInput,
): Promise<BrowserContextOut> {
  const timing = phaseLog("context lookup");
  const host = normalizeBrowserDomain(input.url);
  if (
    !host ||
    (input.canonicalUrl && !normalizeBrowserDomain(input.canonicalUrl))
  ) {
    throw new ClipRefusal(
      "domain_denied",
      "Cubby cannot read this page's address.",
    );
  }
  if (input.match === "similar") {
    const similar = await matchSimilar(
      db,
      input,
      input.title?.trim() ?? "",
      timing,
    );
    timing.done({ match: "similar" });
    return { ...NO_MATCH, ...similar };
  }
  const store: StoreResolution = await resolveStoreVendor(db, member, host);
  const resolved = store.kind === "resolved" ? store : null;
  const vendorIds = resolved?.vendor.vendorIds ?? [];
  const [order, productMatch, recipeMatch, orderListDiff, recent] =
    await Promise.all([
      matchOrder(db, member, vendorIds, input),
      matchProduct(
        db,
        member,
        input,
        {
          vendorIds,
          exactVendorIds: resolved ? [resolved.vendor.vendorId] : [],
        },
        store,
      ),
      matchRecipe(db, input),
      computeOrderListDiff(db, member, vendorIds, input.visibleOrderIds),
      recentTargets(db, member),
    ]);

  timing.mark("exactMs");
  const title = input.title?.trim() ?? "";
  // A page that names an order is that order, never a similar Product.
  const isUnknown =
    !order.purchase && !productMatch && !recipeMatch && !orderListDiff;
  // A plain page can be the store's billing history. The popup reads its rows
  // only when the member asks for it.
  const charges =
    isUnknown && !input.orderId && !input.identifiers?.length && !input.snippet
      ? await chargesNotice(db, member, vendorIds)
      : undefined;
  const wantsSimilar =
    title.length >= 4 &&
    isUnknown &&
    !input.orderId &&
    !order.status &&
    !charges;
  const similar =
    wantsSimilar && input.match !== "exact"
      ? await matchSimilar(db, input, title, timing)
      : {
          fuzzyProduct: null,
          fuzzyRecipe: null,
          ...(wantsSimilar ? { similar: "pending" as const } : {}),
        };
  timing.done({ match: input.match ?? "all" });

  return {
    purchase: order.purchase ? purchaseOut(order.purchase) : null,
    orderStatus: order.status,
    product: productMatch,
    recipe: recipeMatch,
    ...similar,
    vendor: resolved
      ? {
          vendorId: resolved.vendor.vendorShortcode,
          vendorName: resolved.vendor.vendorName,
        }
      : null,
    vendorAccount:
      resolved && resolved.account
        ? {
            shortcode: parseShortcodeFor(
              "vendorAccount",
              resolved.account.vendorAccountShortcode,
            ),
            vendorName: resolved.vendor.vendorName,
          }
        : null,
    orderListDiff,
    ...(charges && { charges }),
    ...recent,
  };
}

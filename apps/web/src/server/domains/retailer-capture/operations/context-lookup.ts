import {
  browserHostMatchesDomain,
  normalizeBrowserDomain,
  type BrowserCompanionSettings,
  type BrowserContextInput,
  type BrowserContextOut,
} from "@cubby/schemas/browser-companion";
import {
  parseEntityId,
  parseShortcodeFor,
  type ProductId,
  type ProductShortcode,
  type VendorId,
} from "@cubby/schemas/identifiers";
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

import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  entityExternalId,
  externalSource,
} from "~/server/db/external-identifier-tables";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, mealRecipe } from "~/server/db/schema";
import { normalizeOrderKey } from "~/server/domains/purchase-money/repo/order-identity";
import { loadVendorDomains } from "~/server/domains/purchase-money/repo/sibling-vendors";
import { findLiveRecipesBySourceUrls } from "~/server/domains/recipe/repo/source-url";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import {
  inventoryEntry,
  location,
  meal,
  project,
  purchase,
} from "~/server/generated/entity-table-definitions.gen";
import { product } from "~/server/generated/identity-storage-tables.gen";

import { isApprovedHost, vendorDomainsOf } from "../policy/browser-policy";
import { sameStoreOrigin } from "../policy/domain-scope";
import type { CaptureMember } from "../repo/grants";
import {
  classifyOrder,
  findMemberPurchasesByOrder,
  heldOrderKeys,
  locatorsByUrl,
  observedOrderKeys,
  readMemberPurchase,
  type KnownPurchase,
} from "../repo/order-memory";
import { productsByEvidence } from "../repo/product-evidence";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { orderStatusOf, recommendedActionOf } from "../repo/purchase-state";
import {
  resolveStoreVendor,
  storeApprovalScope,
  type StoreResolution,
} from "../repo/store-resolver";

const RECENT_LIMIT = 8;

/** A barcode spelled as the GTIN-14 Cubby stores. */
const gtin14 = (value: string) => {
  const digits = value.replace(/[\s-]/gu, "");
  return /^\d{8,14}$/u.test(digits) ? digits.padStart(14, "0") : null;
};

const BARCODE_KINDS = new Set(["gtin", "upc", "ean", "isbn"]);
/** Identifiers a store issues: compared only within the page's Vendor. */
const VENDOR_SCOPED_KINDS = new Set(["sku", "variant_id", "mpn"]);
const URL_ASIN_PATH = /(?:^|\/)(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/|$)/iu;
const AMAZON_RETAIL_DOMAINS = [
  "amazon.com",
  "amazon.ca",
  "amazon.co.uk",
  "amazon.co.jp",
  "amazon.com.au",
  "amazon.com.mx",
  "amazon.com.br",
  "amazon.de",
  "amazon.fr",
  "amazon.it",
  "amazon.es",
  "amazon.nl",
  "amazon.se",
  "amazon.pl",
  "amazon.sg",
  "amazon.ae",
  "amazon.sa",
  "amazon.in",
  "amazon.eg",
] as const;

/**
 * Extract a 10-character ASIN from `/dp/<id>` or `/gp/product/<id>` paths only
 * on explicit Amazon retail domains so unrelated stores never collide with or
 * mint global ASIN identities.
 */
export function extractUrlAsin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    if (
      !AMAZON_RETAIL_DOMAINS.some((domain) =>
        browserHostMatchesDomain(host, domain),
      )
    )
      return null;
    const match = URL_ASIN_PATH.exec(url.pathname);
    const code = match?.[1]?.toUpperCase();
    return code && /^[A-Z0-9]{10}$/u.test(code) ? code : null;
  } catch {
    return null;
  }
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
  const today = householdLocalDate();
  const [cooked] = await repositoryQueries(db)
    .select({
      cookCount: sql<number>`count(DISTINCT ${meal.id})::int`,
      lastCookedAt: sql<string | null>`max(${meal.date})`,
    })
    .from(mealRecipe)
    .innerJoin(meal, eq(meal.id, mealRecipe.mealId))
    .where(
      and(
        eq(mealRecipe.recipeId, result.recipe.id as never),
        isNull(mealRecipe.deletedAt),
        isNull(meal.deletedAt),
        lte(meal.date, today),
      ),
    );
  return {
    shortcode: result.recipe.shortcode,
    title: result.recipe.title,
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
  const rows = await repositoryQueries(db)
    .select({
      id: product.id,
      url: entityExternalId.url,
      sourceVendorId: externalSource.vendorId,
    })
    .from(entityExternalId)
    .innerJoin(product, eq(product.id, entityExternalId.entityId))
    .innerJoin(externalSource, eq(externalSource.slug, entityExternalId.source))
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
      ),
    )
    .limit(20);
  if (!rows.length) return [];
  const vendorSet = new Set<string>(vendorIds);
  const domains = [
    ...(await loadVendorDomains(db, vendorIds)).values(),
  ].flatMap(vendorDomainsOf);
  const onVendorSite = (url: string | null) => {
    const host = url ? normalizeBrowserDomain(url) : null;
    return (
      !!host && domains.some((domain) => browserHostMatchesDomain(host, domain))
    );
  };
  return [
    ...new Set(
      rows
        .filter(
          (row) =>
            (row.sourceVendorId !== null &&
              vendorSet.has(row.sourceVendorId)) ||
            onVendorSite(row.url),
        )
        .map((row) => row.id as string),
    ),
  ];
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
    .where(eq(product.id, productId as never));
  if (!row) return { kind: "none" };
  return {
    kind: "matched",
    id: parseEntityId("product", productId),
    shortcode: parseShortcodeFor("product", row.shortcode),
    name: row.name,
    hasCover: !!row.hasCover,
  };
}

/**
 * The Product a page names, with the member's own history of it: purchase
 * count, last date and last price come only from Purchases the member owns.
 * Two candidate Products are ambiguous and match nothing.
 */
export async function matchProduct(
  db: Database,
  member: CaptureMember,
  input: ProductQuery,
  scope: ProductMatchScope = NO_VENDOR,
): Promise<BrowserContextOut["product"]> {
  const q = repositoryQueries(db);
  const found = await findProductMatch(db, member, input, scope);
  if (found.kind !== "matched") return null;
  const productId = found.id;
  const ownedExpense = and(
    eq(expense.productId, productId as never),
    isNull(expense.deletedAt),
    isNull(purchase.deletedAt),
    memberOwnsPurchase(member),
  );
  const [[history], [latest], stockRows] = await Promise.all([
    q
      .select({
        purchaseCount: sql<number>`count(DISTINCT ${expense.purchaseId})::int`,
      })
      .from(expense)
      .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
      .where(ownedExpense),
    q
      .select({ date: expense.date, cost: expense.cost })
      .from(expense)
      .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
      .where(ownedExpense)
      .orderBy(desc(expense.date))
      .limit(1),
    q
      .select({
        locationId: location.id,
        locationName: location.name,
        amountUnit: inventoryEntry.amountUnit,
        amountSum: sql<number>`sum(${inventoryEntry.amountValue})::double precision`,
      })
      .from(inventoryEntry)
      .innerJoin(location, eq(location.id, inventoryEntry.locationId))
      .where(
        and(
          eq(inventoryEntry.productId, productId as never),
          eq(inventoryEntry.placement, "stock"),
          isNull(inventoryEntry.deletedAt),
          isNull(location.deletedAt),
          gt(inventoryEntry.amountValue, 0),
        ),
      )
      .groupBy(location.id, location.name, inventoryEntry.amountUnit)
      .orderBy(
        desc(sql`sum(${inventoryEntry.amountValue})`),
        asc(location.name),
        asc(inventoryEntry.amountUnit),
      ),
  ]);
  const primary = stockRows[0] ?? null;
  const primaryUnits = primary
    ? stockRows.filter((row) => row.locationId === primary.locationId)
    : [];
  const distinctLocations = new Set(stockRows.map((row) => row.locationId));
  // Only report a numeric count alongside `primaryLocation` when that location
  // holds a single unit so incompatible units and other rooms are never merged.
  const singlePrimaryUnit = primaryUnits.length === 1 ? primaryUnits[0]! : null;
  return {
    shortcode: found.shortcode,
    name: found.name,
    purchaseCount: history?.purchaseCount ?? 0,
    lastPurchasedAt: latest?.date ?? null,
    lastPrice:
      latest?.cost === undefined || latest.cost === null
        ? null
        : Number(latest.cost) / 100,
    stockCount: singlePrimaryUnit
      ? Math.round(singlePrimaryUnit.amountSum * 100) / 100
      : null,
    stockUnit: singlePrimaryUnit ? singlePrimaryUnit.amountUnit : null,
    primaryLocation: primary?.locationName ?? null,
    otherLocationCount: Math.max(0, distinctLocations.size - 1),
    hasCover: found.hasCover,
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
    ...new Set(locators.flatMap((row) => (row.orderId ? [row.orderId] : []))),
  ];
  const locatorPurchaseIds = [
    ...new Set(
      locators.flatMap((row) => (row.purchaseId ? [row.purchaseId] : [])),
    ),
  ];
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
  const [held, observed] = await Promise.all([
    heldOrderKeys(db, member, vendorIds),
    observedOrderKeys(db, member, vendorIds, [key]),
  ]);
  const status = classifyOrder({
    purchases,
    held: held.has(key),
    observed: observed.has(key),
  });
  if (status === "ambiguous") return { purchase: null, status: null };
  const only = purchases[0] ?? null;
  if (only && held.has(key) && !only.state.hasHeldEvidence)
    only.state = { ...only.state, hasHeldEvidence: true };
  return {
    purchase: only,
    status: only && held.has(key) ? "held" : status,
  };
}

async function recentTargets(db: Database) {
  const q = repositoryQueries(db);
  const [projects, products] = await Promise.all([
    q
      .select({ shortcode: project.shortcode, name: project.name })
      .from(project)
      .where(isNull(project.deletedAt))
      .orderBy(desc(project.updatedAt))
      .limit(RECENT_LIMIT),
    q
      .select({ shortcode: product.shortcode, name: product.name })
      .from(product)
      .where(isNull(product.deletedAt))
      .orderBy(desc(product.updatedAt))
      .limit(RECENT_LIMIT),
  ]);
  return { recentProjects: projects, recentProducts: products };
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
  settings: BrowserCompanionSettings,
  input: BrowserContextInput,
): Promise<BrowserContextOut> {
  const host = normalizeBrowserDomain(input.url);
  const store: StoreResolution = host
    ? await resolveStoreVendor(db, member, host)
    : { kind: "unknown" };
  const resolved = store.kind === "resolved" ? store : null;
  const vendorIds = resolved?.vendor.vendorIds ?? [];
  const [order, productMatch, recipeMatch, recent] = await Promise.all([
    matchOrder(db, member, vendorIds, input),
    matchProduct(db, member, input, {
      vendorIds,
      exactVendorIds: resolved ? [resolved.vendor.vendorId] : [],
    }),
    matchRecipe(db, input),
    recentTargets(db),
  ]);
  const domainApproved = host ? isApprovedHost(host, settings) : false;
  return {
    purchase: order.purchase ? purchaseOut(order.purchase) : null,
    orderStatus: order.status,
    product: productMatch,
    recipe: recipeMatch,
    vendor: resolved
      ? {
          vendorId: resolved.vendor.vendorShortcode,
          vendorName: resolved.vendor.vendorName,
        }
      : null,
    ...recent,
    domainApproved,
    suggestedApprovalDomain:
      host && !domainApproved
        ? storeApprovalScope(host, store, settings)
        : null,
  };
}

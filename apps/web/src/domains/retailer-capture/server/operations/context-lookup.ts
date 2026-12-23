import {
  browserHostMatchesDomain,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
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
import { isBrowserReviewHeld } from "@cubby/schemas/purchase-import";
import { recipeSourceValues } from "@cubby/schemas/recipe-shared";
import { DECISION_MODEL } from "@cubby/schemas/values/ai/models";
import { sourceMinorToMajor } from "@cubby/schemas/values/money";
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
import { maintenanceHistory } from "~/domains/task/server/repo/maintenance";
import { householdLocalDate, plainDateDaysBetween } from "~/lib/household-date";
import { runDecisionChoice } from "~/server/ai/decision-model";
import { BROWSER_CONTEXT_MATCH_FEATURE } from "~/server/ai/policy/features";
import type { Database } from "~/server/db";
import {
  entityExternalId,
  externalSource,
} from "~/server/db/external-identifier-tables";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityLink, expense, mealRecipe, recipe } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import {
  inventoryEntry,
  ledgerParty,
  location,
  meal,
  project,
  purchase,
  task,
  wishlistItem,
} from "~/server/generated/entity-table-definitions.gen";
import { product } from "~/server/generated/identity-storage-tables.gen";
import { semanticProductCandidates } from "~/server/generic/embedding/service/semantic-search.service";

import {
  effectiveDeniedDomains,
  vendorDomainsOf,
} from "../policy/browser-policy";
import { ClipRefusal } from "../policy/clip-refusal";
import { extractUrlAsin, sameStoreOrigin } from "../policy/domain-scope";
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
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { orderStatusOf, recommendedActionOf } from "../repo/purchase-state";
import { readMemberSettings } from "../repo/settings";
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
const gtin14 = (value: string) => {
  const digits = value.replace(/[\s-]/gu, "");
  return /^\d{8,14}$/u.test(digits) ? digits.padStart(14, "0") : null;
};

const BARCODE_KINDS = new Set(["gtin", "upc", "ean", "isbn"]);
/** Identifiers a store issues: compared only within the page's Vendor. */
const VENDOR_SCOPED_KINDS = new Set(["sku", "variant_id", "mpn"]);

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
  const [[cooked], [recipeRow]] = await Promise.all([
    repositoryQueries(db)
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
      ),
    repositoryQueries(db)
      .select({ servings: recipe.servings })
      .from(recipe)
      .where(eq(recipe.id, result.recipe.id as never))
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

async function hydrateProductMemory(
  db: Database,
  member: CaptureMember,
  found: {
    id: ProductId;
    shortcode: ProductShortcode;
    name: string;
    hasCover: boolean;
  },
): Promise<NonNullable<BrowserContextOut["product"]>> {
  const q = repositoryQueries(db);
  const productId = found.id;
  const ownedExpense = and(
    eq(expense.productId, productId as never),
    isNull(expense.deletedAt),
    isNull(purchase.deletedAt),
    memberOwnsPurchase(member),
  );
  const [
    [productMeta],
    [history],
    [latest],
    stockRows,
    maintenanceTaskRows,
    projectToolRows,
    wishlistRows,
  ] = await Promise.all([
    q
      .select({
        kind: product.kind,
        packageForm: product.packageForm,
      })
      .from(product)
      .where(eq(product.id, productId as never))
      .limit(1),
    q
      .select({
        purchaseCount: sql<number>`count(DISTINCT ${expense.purchaseId})::int`,
      })
      .from(expense)
      .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
      .where(ownedExpense),
    q
      .select({
        date: expense.date,
        cost: expense.cost,
        sourceCurrency: expense.sourceCurrency,
        sourceCostMinor: expense.sourceCostMinor,
        purchaseCurrency: purchase.sourceCurrency,
        productQuantity: expense.productQuantity,
        purchaseShortcode: purchase.shortcode,
      })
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
        lastCheckedAt: sql<
          Date | string | null
        >`max(coalesce(${inventoryEntry.verifiedAt}, ${inventoryEntry.updatedAt}))`,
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
    q
      .select({
        id: task.shortcode,
        name: task.name,
        status: task.status,
        completedOn: task.completedOn,
      })
      .from(task)
      .where(
        and(
          eq(task.subjectProductId, productId as never),
          eq(task.status, "done"),
          isNull(task.deletedAt),
        ),
      )
      .limit(50),
    q
      .select({
        projectShortcode: project.shortcode,
        projectName: project.name,
        projectStatus: project.status,
      })
      .from(entityLink)
      .innerJoin(project, eq(project.id, entityLink.fromEntityId))
      .where(
        and(
          eq(entityLink.kind, "projectTool"),
          eq(entityLink.toEntityId, productId as never),
          isNull(entityLink.deletedAt),
          isNull(project.deletedAt),
        ),
      )
      .orderBy(desc(project.updatedAt))
      .limit(6),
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
  ]);
  const primary = stockRows[0] ?? null;
  const primaryUnits = primary
    ? stockRows.filter((row) => row.locationId === primary.locationId)
    : [];
  const distinctLocations = new Set(stockRows.map((row) => row.locationId));
  // Only report a numeric count alongside a location when that location holds
  // a single unit so incompatible units and other rooms are never merged.
  const singlePrimaryUnit = primaryUnits.length === 1 ? primaryUnits[0]! : null;
  let latestStockDate: string | null = null;
  for (const row of stockRows) {
    if (!row.lastCheckedAt) continue;
    const d =
      row.lastCheckedAt instanceof Date
        ? row.lastCheckedAt
        : new Date(row.lastCheckedAt);
    if (Number.isNaN(d.getTime())) continue;
    const isoDay = d.toISOString().slice(0, 10);
    if (!latestStockDate || isoDay > latestStockDate) {
      latestStockDate = isoDay;
    }
  }
  const today = householdLocalDate();
  const stockStale =
    stockRows.length > 0 &&
    (!latestStockDate || plainDateDaysBetween(latestStockDate, today) > 60);
  const byLocation = new Map<
    string,
    { locationName: string; rows: typeof stockRows }
  >();
  for (const row of stockRows) {
    const existing = byLocation.get(row.locationId);
    if (existing) existing.rows.push(row);
    else
      byLocation.set(row.locationId, {
        locationName: row.locationName,
        rows: [row],
      });
  }
  const stockLocations = [...byLocation.values()].slice(0, 8).map((group) => {
    const single = group.rows.length === 1 ? group.rows[0]! : null;
    return {
      locationName: group.locationName,
      count: single ? Math.round(single.amountSum * 100) / 100 : null,
      unit: single ? single.amountUnit : null,
    };
  });
  const hasSourceCurrencyPrice =
    latest !== undefined &&
    Boolean(latest.sourceCurrency) &&
    latest.sourceCostMinor !== null;
  const lastPriceCurrency = hasSourceCurrencyPrice
    ? latest.sourceCurrency!
    : latest?.cost !== null && latest?.cost !== undefined
      ? "USD"
      : null;
  const lastPrice = hasSourceCurrencyPrice
    ? sourceMinorToMajor(latest.sourceCostMinor!, latest.sourceCurrency!)
    : latest?.cost !== null && latest?.cost !== undefined
      ? Number(latest.cost) / 100
      : null;
  const lastUnitQuantity =
    latest?.productQuantity !== null &&
    latest?.productQuantity !== undefined &&
    latest.productQuantity > 0
      ? latest.productQuantity
      : null;
  // Never fall back from an unknown quantity to the entire line total —
  // unit price is only meaningful when quantity was explicitly recorded.
  const lastUnitPrice =
    lastPrice !== null && lastUnitQuantity !== null
      ? Math.round((lastPrice / lastUnitQuantity) * 100) / 100
      : null;

  const groupedMaintenance = maintenanceHistory(
    maintenanceTaskRows.map((row) => ({
      id: parseShortcodeFor("task", row.id),
      name: row.name,
      status: row.status,
      completedOn: row.completedOn,
      subjectProductId: found.shortcode,
      subjectProductName: found.name,
    })),
  )
    .map((group) => ({
      name: group.name,
      lastCompletedOn: group.completedDates.at(-1) ?? null,
      completionCount: group.taskIds.length,
      medianIntervalDays: group.medianIntervalDays,
    }))
    .sort((a, b) =>
      (b.lastCompletedOn ?? "").localeCompare(a.lastCompletedOn ?? ""),
    )
    .slice(0, 6);

  return {
    shortcode: found.shortcode,
    name: found.name,
    productKind: productMeta?.kind ?? null,
    packageForm: productMeta?.packageForm ?? null,
    purchaseCount: history?.purchaseCount ?? 0,
    lastPurchasedAt: latest?.date ?? null,
    lastPrice,
    lastPriceCurrency,
    lastUnitPrice,
    lastUnitQuantity,
    lastPurchaseShortcode: latest?.purchaseShortcode
      ? parseShortcodeFor("purchase", latest.purchaseShortcode)
      : null,
    stockCount: singlePrimaryUnit
      ? Math.round(singlePrimaryUnit.amountSum * 100) / 100
      : null,
    stockUnit: singlePrimaryUnit ? singlePrimaryUnit.amountUnit : null,
    stockUpdatedAt: latestStockDate,
    stockStale,
    primaryLocation: primary?.locationName ?? null,
    otherLocationCount: Math.max(0, distinctLocations.size - 1),
    stockLocations,
    maintenanceHistory: groupedMaintenance,
    projectTools: projectToolRows.map((row) => ({
      projectShortcode: parseShortcodeFor("project", row.projectShortcode),
      projectName: row.projectName,
      projectStatus: row.projectStatus,
    })),
    wishlistPartyIds: [
      ...new Set(
        wishlistRows.map((row) =>
          parseShortcodeFor("ledgerParty", row.partyShortcode),
        ),
      ),
    ],
    hasCover: found.hasCover,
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
  const found = await findProductMatch(db, member, input, scope);
  if (found.kind !== "matched") return null;
  return hydrateProductMemory(db, member, found);
}

const FUZZY_PRODUCT_EXACT_MIN = 0.72;
const FUZZY_RECIPE_EXACT_MIN = 0.75;

/**
 * Jev fuzzy Product lookup when exact ASIN/GTIN/URL/SKU matching finds nothing.
 * Combines pg_trgm trigram similarity + existing semantic Product vector search,
 * then asks `DECISION_MODEL` in one closed-set call. Throws when no match was
 * found without the vector search, so nobody reads half a check as a whole one.
 */
async function matchFuzzyProducts(
  db: Database,
  member: CaptureMember,
  input: BrowserContextInput,
  title: string,
): Promise<BrowserContextOut["fuzzyProduct"]> {
  const q = repositoryQueries(db);
  const [trigramRows, semanticRows] = await Promise.all([
    q
      .select({
        id: product.id,
        shortcode: product.shortcode,
        name: product.name,
        hasCover: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
      })
      .from(product)
      .where(
        and(
          isNull(product.deletedAt),
          sql`similarity(lower(${product.name}), lower(${title})) >= 0.2`,
        ),
      )
      .orderBy(desc(sql`similarity(lower(${product.name}), lower(${title}))`))
      .limit(10)
      .catch(() => []),
    semanticProductCandidates(db, title, 8, { interactive: true }).catch(
      () => null,
    ),
  ]);

  const seenIds = new Set<string>();
  const candidates: Array<{
    id: ProductId;
    shortcode: ProductShortcode;
    name: string;
    hasCover: boolean;
  }> = [];
  for (const row of trigramRows) {
    if (seenIds.has(row.id)) continue;
    seenIds.add(row.id);
    candidates.push({
      id: parseEntityId("product", row.id),
      shortcode: parseShortcodeFor("product", row.shortcode),
      name: row.name,
      hasCover: Boolean(row.hasCover),
    });
  }
  const semanticList = Array.isArray(semanticRows) ? semanticRows : [];
  const unmatched = () => {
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
      .select({
        id: product.id,
        shortcode: product.shortcode,
        name: product.name,
        hasCover: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
      })
      .from(product)
      .where(
        and(
          inArray(product.id, missingSemanticIds as never),
          isNull(product.deletedAt),
        ),
      );
    for (const row of extraRows) {
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      candidates.push({
        id: parseEntityId("product", row.id),
        shortcode: parseShortcodeFor("product", row.shortcode),
        name: row.name,
        hasCover: Boolean(row.hasCover),
      });
    }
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
        ...(await hydrateProductMemory(db, member, winner)),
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
    .limit(10)
    .catch(() => []);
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
  const today = householdLocalDate();
  const [cooked] = await q
    .select({
      cookCount: sql<number>`count(DISTINCT ${meal.id})::int`,
      lastCookedAt: sql<string | null>`max(${meal.date})`,
    })
    .from(mealRecipe)
    .innerJoin(meal, eq(meal.id, mealRecipe.mealId))
    .where(
      and(
        eq(mealRecipe.recipeId, winner.id as never),
        isNull(mealRecipe.deletedAt),
        isNull(meal.deletedAt),
        lte(meal.date, today),
      ),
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
      )
      .orderBy(asc(ledgerParty.name)),
  ]);
  const sortedParties = [...parties].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "member" ? -1 : 1;
    return a.name.localeCompare(b.name);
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
  member: CaptureMember,
  input: BrowserContextInput,
  title: string,
  timing: PhaseLog,
): Promise<
  Pick<BrowserContextOut, "fuzzyProduct" | "fuzzyRecipe" | "similar">
> {
  const [found, dish] = await Promise.allSettled([
    matchFuzzyProducts(db, member, input, title),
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
  const settings = await readMemberSettings(db, member);
  const denied = effectiveDeniedDomains(settings);
  const host = normalizeBrowserDomain(input.url);
  if (!host || isDeniedBrowserHost(host, denied)) {
    throw new ClipRefusal(
      "domain_denied",
      "Cubby does not read pages on this site.",
    );
  }
  const canonicalHost = input.canonicalUrl
    ? normalizeBrowserDomain(input.canonicalUrl)
    : null;
  if (
    input.canonicalUrl &&
    (!canonicalHost || isDeniedBrowserHost(canonicalHost, denied))
  ) {
    throw new ClipRefusal(
      "domain_denied",
      "Cubby does not read pages on this site.",
    );
  }
  timing.mark("settingsMs");
  if (input.match === "similar") {
    const similar = await matchSimilar(
      db,
      member,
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
      matchProduct(db, member, input, {
        vendorIds,
        exactVendorIds: resolved ? [resolved.vendor.vendorId] : [],
      }),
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
    title.length >= 4 && isUnknown && !order.status && !charges;
  const similar =
    wantsSimilar && input.match !== "exact"
      ? await matchSimilar(db, member, input, title, timing)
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

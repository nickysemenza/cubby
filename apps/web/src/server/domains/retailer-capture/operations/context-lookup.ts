import {
  browserHostMatchesDomain,
  normalizeBrowserDomain,
  type BrowserCompanionSettings,
  type BrowserContextInput,
  type BrowserContextOut,
  type VendorAccountBrowserPolicy,
} from "@cubby/schemas/browser-companion";
import {
  parseEntityId,
  parseShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { entityExternalId } from "~/server/db/external-identifier-tables";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityAttachment, expense } from "~/server/db/schema";
import { loadSiblingVendorIds } from "~/server/domains/purchase-money/repo/sibling-vendors";
import {
  project,
  purchase,
} from "~/server/generated/entity-table-definitions.gen";
import { product } from "~/server/generated/identity-storage-tables.gen";

import { isApprovedHost, vendorDomainsOf } from "../policy/browser-policy";
import { memberAccounts, type CaptureMember } from "../repo/grants";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { readPurchaseStates } from "../repo/purchase-state";

const RECENT_LIMIT = 8;

/** The ASIN an Amazon product page names in its path, if any. */
function asinFromUrl(url: string): string | null {
  const parsed = URL.parse(url);
  if (!parsed || !/(^|\.)amazon\.com$/u.test(parsed.hostname)) return null;
  return (
    /\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?]|$)/u.exec(
      parsed.pathname,
    )?.[1] ?? null
  );
}

/** A barcode spelled as the GTIN-14 Cubby stores. */
const gtin14 = (value: string) =>
  /^\d{8,14}$/u.test(value) ? value.padStart(14, "0") : null;

/**
 * The Product a page names, with the member's own history of it: purchase
 * count, last date and last price come only from Purchases the member owns.
 */
export async function matchProduct(
  db: Database,
  member: CaptureMember,
  input: BrowserContextInput,
): Promise<BrowserContextOut["product"]> {
  const q = repositoryQueries(db);
  const asins = new Set(
    (input.identifiers ?? [])
      .filter((id) => id.kind === "asin")
      .map((id) => id.value.toUpperCase()),
  );
  const fromUrl = asinFromUrl(input.url);
  if (fromUrl) asins.add(fromUrl);
  const barcodes = (input.identifiers ?? []).flatMap((id) =>
    ["gtin", "upc", "ean", "isbn"].includes(id.kind)
      ? [gtin14(id.value)].filter((value): value is string => !!value)
      : [],
  );
  const conditions = [
    asins.size
      ? and(
          eq(entityExternalId.kind, "asin"),
          inArray(entityExternalId.externalId, [...asins]),
        )
      : undefined,
    barcodes.length
      ? and(
          eq(entityExternalId.kind, "gtin_14"),
          inArray(entityExternalId.externalId, barcodes),
        )
      : undefined,
    eq(entityExternalId.url, input.url),
  ].filter(Boolean);
  const byIdentifier = await q
    .selectDistinct({ id: product.id })
    .from(entityExternalId)
    .innerJoin(product, eq(product.id, entityExternalId.entityId))
    .where(
      and(
        isNull(entityExternalId.deletedAt),
        isNull(product.deletedAt),
        sql`(${sql.join(
          conditions.map((condition) => sql`(${condition})`),
          sql` OR `,
        )})`,
      ),
    )
    .limit(2);
  let productId = byIdentifier.length === 1 ? byIdentifier[0]!.id : null;
  if (!productId && byIdentifier.length === 0 && input.title) {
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
    if (byName.length === 1) productId = byName[0]!.id;
  }
  if (!productId) return null;
  const ownedExpense = and(
    eq(expense.productId, productId),
    isNull(expense.deletedAt),
    isNull(purchase.deletedAt),
    memberOwnsPurchase(member),
  );
  const [[row], [history], [latest], [cover]] = await Promise.all([
    q
      .select({ shortcode: product.shortcode, name: product.name })
      .from(product)
      .where(eq(product.id, productId)),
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
      .select({ id: entityAttachment.id })
      .from(entityAttachment)
      .where(eq(entityAttachment.entityId, productId))
      .limit(1),
  ]);
  if (!row) return null;
  return {
    shortcode: parseShortcodeFor("product", row.shortcode),
    name: row.name,
    purchaseCount: history?.purchaseCount ?? 0,
    lastPurchasedAt: latest?.date ?? null,
    lastPrice: latest?.cost === undefined ? null : Number(latest.cost) / 100,
    hasCover: !!cover,
  };
}

async function matchPurchase(
  db: Database,
  member: CaptureMember,
  vendorIds: readonly VendorId[],
  orderId: string | undefined,
): Promise<BrowserContextOut["purchase"]> {
  if (!orderId || !vendorIds.length) return null;
  const rows = await repositoryQueries(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      label: purchase.displayLabel,
      date: purchase.date,
      total: purchase.statedTotal,
    })
    .from(purchase)
    .where(
      and(
        eq(purchase.orderId, orderId),
        inArray(purchase.vendorId, [...vendorIds]),
        isNull(purchase.deletedAt),
        memberOwnsPurchase(member),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  const state = (await readPurchaseStates(db, [row.id])).get(row.id)!;
  return {
    shortcode: parseShortcodeFor("purchase", row.shortcode),
    title: row.label ?? null,
    date: row.date ?? null,
    amount: row.total === null ? null : Number(row.total) / 100,
    stage: state.stage,
    completenessScore: state.completenessScore,
    openGapCount: state.openGapCount,
    openGaps: state.openGaps,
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
 * the Purchase for an order id at this vendor (or its sibling), the Product
 * for its identifiers or URL, and quick picker targets. Nothing is stored.
 */
export async function lookupContext(
  db: Database,
  member: CaptureMember,
  settings: BrowserCompanionSettings,
  input: BrowserContextInput,
  policies: readonly VendorAccountBrowserPolicy[],
): Promise<BrowserContextOut> {
  const host = normalizeBrowserDomain(input.url);
  const accounts = host
    ? (await memberAccounts(db, member)).filter((row) =>
        vendorDomainsOf(row).some((domain) =>
          browserHostMatchesDomain(host, domain),
        ),
      )
    : [];
  const account = accounts.length === 1 ? accounts[0]! : null;
  const vendorIds: VendorId[] = account
    ? [
        parseEntityId("vendor", account.vendorId),
        ...(await loadSiblingVendorIds(db, account.vendorId)),
      ]
    : [];
  const [purchaseMatch, productMatch, recent] = await Promise.all([
    matchPurchase(db, member, vendorIds, input.orderId),
    matchProduct(db, member, input),
    recentTargets(db),
  ]);
  const policy = account
    ? (policies.find(
        (candidate) =>
          candidate.vendorAccountId === account.vendorAccountShortcode,
      ) ?? null)
    : null;
  return {
    purchase: purchaseMatch,
    product: productMatch,
    ...recent,
    domainApproved: host ? isApprovedHost(host, settings) : false,
    vendorAccount: policy,
  };
}

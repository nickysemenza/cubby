import {
  browserHostMatchesDomain,
  normalizeBrowserDomain,
  type BrowserCompanionSettings,
  type BrowserTaskKind,
} from "@cubby/schemas/browser-companion";
import {
  parseEntityId,
  parseShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { purchaseOrderUrl } from "@cubby/schemas/vendor";
import { and, eq, inArray, isNull, not, sql } from "drizzle-orm";

import { verifiedPageUrl } from "~/lib/vendor/safe-page-url";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase } from "~/server/db/schema";
import {
  loadProductIdentifiers,
  resolveProductPublicUrls,
} from "~/server/domains/product/repo/public-urls";
import { siblingRetailerDomains } from "~/server/domains/purchase-money/policy/sibling-retailers";
import { normalizeOrderKey } from "~/server/domains/purchase-money/repo/order-identity";
import { loadSiblingVendorIds } from "~/server/domains/purchase-money/repo/sibling-vendors";
import { readRetailerShortlist } from "~/server/domains/work/repo/retailer-shortlist";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { product } from "~/server/generated/identity-storage-tables.gen";

import {
  isApprovedHost,
  resolveAccountPolicy,
  vendorDomainsOf,
} from "../policy/browser-policy";
import { approvalScope } from "../policy/domain-scope";
import {
  accountPauseScope,
  domainPauseScope,
  type TaskCandidate,
} from "../repo/coordination";
import {
  memberAccounts,
  type AccountRow,
  type CaptureMember,
} from "../repo/grants";
import { heldOrderKeys, locatorsByKey } from "../repo/order-memory";
import { productEvidenceUrls } from "../repo/product-evidence";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { readPurchaseStates } from "../repo/purchase-state";

/** Shortlist blockers a read of the order page can resolve. */
const FETCHABLE_BLOCKERS = new Set([
  "needs_order_history",
  "needs_receipt",
  "needs_export",
  "no_attempt",
]);

const MAX_CANDIDATES = 25;
/** Coverless Products examined per derivation for an approved listing URL. */
const MAX_PRODUCT_SCAN = 40;

/**
 * A URL the background runner may open for a Vendor: verified (HTTPS, no
 * credentials, no redirect, tracking, signed or tokenized parameters), on a
 * host the Vendor or its sibling retailer records, and on an approved,
 * undenied store. Its host is what the landed page must still be on.
 */
function vendorTaskUrl(
  candidate: string | null,
  account: Pick<AccountRow, "website" | "browserDomains">,
  settings: BrowserCompanionSettings,
): { url: string; host: string } | null {
  const url = candidate ? verifiedPageUrl(candidate) : null;
  const host = url ? normalizeBrowserDomain(new URL(url).hostname) : null;
  if (!url || !host) return null;
  const domains = [
    ...vendorDomainsOf(account),
    ...siblingRetailerDomains(account),
  ];
  if (!domains.some((domain) => browserHostMatchesDomain(host, domain)))
    return null;
  return isApprovedHost(host, settings) ? { url, host } : null;
}

/**
 * Order-detail gaps: the member's own unitemized Purchases the retailer
 * shortlist would send to a laptop, at accounts whose background fetch is on,
 * opened only at a verified URL: the order detail page the member's browser
 * recorded for that order, else the Vendor's order URL template. Never a
 * link read from mail. A Purchase whose receipt waits on review is skipped.
 */
async function orderDetailCandidates(
  db: Database,
  member: CaptureMember,
  settings: BrowserCompanionSettings,
): Promise<TaskCandidate[]> {
  const accounts = (await memberAccounts(db, member)).filter((row) => {
    const domains = vendorDomainsOf(row);
    return (
      resolveAccountPolicy(row, settings, domains).backgroundFetch.value &&
      domains.some((domain) => isApprovedHost(domain, settings))
    );
  });
  if (!accounts.length) return [];
  const byShortcode = new Map(
    accounts.map((row) => [row.vendorAccountShortcode, row]),
  );
  const shortlist = await readRetailerShortlist(db, {
    vendorIds: [
      ...new Set(
        accounts.map((row) => parseShortcodeFor("vendor", row.vendorShortcode)),
      ),
    ],
    includeReceiptOnly: true,
    order: "most_recent",
    limit: 50,
    ordersPerRetailer: MAX_CANDIDATES,
  });
  const vendorIdsByAccount = new Map<string, VendorId[]>();
  for (const account of accounts)
    vendorIdsByAccount.set(account.vendorAccountId, [
      parseEntityId("vendor", account.vendorId),
      ...(await loadSiblingVendorIds(db, {
        id: account.vendorId,
        website: account.website,
        browserDomains: account.browserDomains,
      })),
    ]);
  const pending: {
    account: AccountRow;
    order: { purchaseId: string; orderNumber: string };
  }[] = [];
  for (const retailer of shortlist.retailers) {
    const account = retailer.account
      ? byShortcode.get(retailer.account.id)
      : undefined;
    if (!account) continue;
    for (const order of retailer.purchases)
      if (order.orderNumber && FETCHABLE_BLOCKERS.has(order.blocker))
        pending.push({
          account,
          order: {
            purchaseId: order.purchaseId,
            orderNumber: order.orderNumber,
          },
        });
  }
  if (!pending.length) return [];
  const allVendorIds = [...new Set([...vendorIdsByAccount.values()].flat())];
  const [locators, held] = await Promise.all([
    locatorsByKey(db, member, allVendorIds, [
      ...new Set(
        pending.map(
          ({ order }) => `order:${normalizeOrderKey(order.orderNumber)}`,
        ),
      ),
    ]),
    heldOrderKeys(db, member, allVendorIds),
  ]);
  const candidates: TaskCandidate[] = [];
  for (const { account, order } of pending) {
    // A receipt already held for review waits on the member, not a fetch.
    if (held.has(normalizeOrderKey(order.orderNumber))) continue;
    const vendorIds = vendorIdsByAccount.get(account.vendorAccountId) ?? [];
    const key = `order:${normalizeOrderKey(order.orderNumber)}`;
    const recorded = locators.find(
      (row) =>
        row.orderKey === key &&
        row.detailUrl &&
        vendorIds.includes(row.vendorId),
    )?.detailUrl;
    const target =
      vendorTaskUrl(recorded ?? null, account, settings) ??
      vendorTaskUrl(
        purchaseOrderUrl({
          orderUrlTemplate: account.orderUrlTemplate,
          orderId: order.orderNumber,
        }),
        account,
        settings,
      );
    if (!target) continue;
    candidates.push({
      kind: "order_detail",
      targetEntityId: "",
      targetKey: order.purchaseId,
      targetShortcode: order.purchaseId,
      url: target.url,
      expectedHost: target.host,
      expectedOrderId: order.orderNumber,
      vendorAccountId: parseEntityId("vendorAccount", account.vendorAccountId),
      pauseScopeKey: accountPauseScope(account.vendorAccountId),
    });
    if (candidates.length >= MAX_CANDIDATES) break;
  }
  return resolvePurchaseIds(db, member, candidates);
}

/** Live Purchases the member owns and that wait on no review hold. */
async function resolvePurchaseIds(
  db: Database,
  member: CaptureMember,
  candidates: TaskCandidate[],
): Promise<TaskCandidate[]> {
  if (!candidates.length) return [];
  const rows = await repositoryQueries(db)
    .select({ id: purchase.id, shortcode: purchase.shortcode })
    .from(purchase)
    .where(
      and(
        inArray(
          purchase.shortcode,
          candidates.map((candidate) => candidate.targetShortcode),
        ),
        notDeleted(purchase),
        memberOwnsPurchase(member),
      ),
    );
  const ids = new Map(rows.map((row) => [row.shortcode, row.id as string]));
  const states = await readPurchaseStates(db, [...ids.values()]);
  return candidates.flatMap((candidate) => {
    const id = ids.get(candidate.targetShortcode);
    const state = id ? states.get(id) : undefined;
    return id &&
      state &&
      !state.hasHeldEvidence &&
      state.stage !== "needs_review"
      ? [{ ...candidate, targetEntityId: id, targetKey: id }]
      : [];
  });
}

/**
 * Product-enrichment gaps: live Products with no displayable image, opened
 * only on a provenance-qualified listing URL (a recorded identifier's
 * canonical URL, or a link this member's own browser read from an order row
 * at the store) whose host the member approved and no deny list holds. A
 * link scraped from mail or another member's browser is never opened.
 */
async function productEnrichmentCandidates(
  db: Database,
  member: CaptureMember,
  settings: BrowserCompanionSettings,
): Promise<TaskCandidate[]> {
  if (!settings.approvedDomains.length) return [];
  const rows = await repositoryQueries(db)
    .select({ id: product.id, shortcode: product.shortcode })
    .from(product)
    .where(
      and(
        isNull(product.deletedAt),
        not(productHasDisplayableImageSql(product.id)),
      ),
    )
    .orderBy(sql`${product.updatedAt} DESC`)
    .limit(MAX_PRODUCT_SCAN);
  const observed = await productEvidenceUrls(
    db,
    member,
    rows.map((row) => row.id),
  );
  const candidates: TaskCandidate[] = [];
  for (const row of rows) {
    const productId = parseEntityId("product", row.id);
    const urls = [
      ...(observed.get(row.id) ?? []),
      // No bound URLs: only the identifiers' own canonical URLs, never the
      // order-line links imports read from mail.
      ...(await resolveProductPublicUrls(
        db,
        productId,
        await loadProductIdentifiers(db, productId),
        [],
      )),
    ];
    const target = productTaskUrl(urls, settings);
    if (!target) continue;
    candidates.push({
      kind: "product_enrichment",
      targetEntityId: row.id,
      targetKey: row.id,
      targetShortcode: row.shortcode,
      url: target.url,
      expectedHost: target.host,
      expectedOrderId: null,
      vendorAccountId: null,
      // No account: a sign-in or CAPTCHA hold pauses the store's whole
      // domain for this member.
      pauseScopeKey: domainPauseScope(target.scope),
    });
    if (candidates.length >= MAX_CANDIDATES) break;
  }
  return candidates;
}

/** The first verified listing URL on an approved, undenied store. */
function productTaskUrl(
  urls: readonly string[],
  settings: BrowserCompanionSettings,
): { url: string; host: string; scope: string } | null {
  for (const candidate of urls) {
    const url = verifiedPageUrl(candidate);
    const host = url ? normalizeBrowserDomain(new URL(url).hostname) : null;
    if (!url || !host || !isApprovedHost(host, settings)) continue;
    const scope = approvalScope(host, { deniedDomains: [] });
    if (scope) return { url, host, scope };
  }
  return null;
}

/**
 * Whether any order-detail fetch can run: the member default, or an account
 * whose own override turns it on while the default is off.
 */
export async function orderFetchEnabled(
  db: Database,
  member: CaptureMember,
  settings: BrowserCompanionSettings,
): Promise<boolean> {
  return (await memberAccounts(db, member)).some(
    (row) =>
      resolveAccountPolicy(row, settings, vendorDomainsOf(row)).backgroundFetch
        .value,
  );
}

/**
 * Every eligible background gap for this member, derived fresh each call.
 * Order-detail fetch is gated per account on its resolved policy, so an
 * account's explicit override works whatever the member default says.
 */
export async function deriveTaskCandidates(
  db: Database,
  member: CaptureMember,
  settings: BrowserCompanionSettings,
  kinds: readonly BrowserTaskKind[] = ["order_detail", "product_enrichment"],
): Promise<TaskCandidate[]> {
  const [orders, products] = await Promise.all([
    kinds.includes("order_detail")
      ? orderDetailCandidates(db, member, settings)
      : Promise.resolve([]),
    kinds.includes("product_enrichment") && settings.backgroundProductEnrichment
      ? productEnrichmentCandidates(db, member, settings)
      : Promise.resolve([]),
  ]);
  return [...orders, ...products];
}

/** Whether a target is still a gap: re-derived from the canonical record. */
export async function targetStillEligible(
  db: Database,
  member: CaptureMember,
  settings: BrowserCompanionSettings,
  target: { targetKind: BrowserTaskKind; targetEntityId: string },
): Promise<boolean> {
  if (target.targetKind === "product_enrichment") {
    const [row] = await repositoryQueries(db)
      .select({
        covered: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
      })
      .from(product)
      .where(
        and(
          eq(product.id, parseEntityId("product", target.targetEntityId)),
          isNull(product.deletedAt),
        ),
      );
    return !!row && !row.covered;
  }
  const candidates = await orderDetailCandidates(db, member, {
    ...settings,
    backgroundOrderFetch: true,
  });
  return candidates.some(
    (candidate) => candidate.targetEntityId === target.targetEntityId,
  );
}

/**
 * Whether a background order target's receipt is held for the member's
 * review: such a task is parked, never counted as completed.
 */
export async function targetHeldForReview(
  db: Database,
  member: CaptureMember,
  target: { targetKind: BrowserTaskKind; targetEntityId: string },
): Promise<boolean> {
  if (target.targetKind !== "order_detail") return false;
  const [row] = await repositoryQueries(db)
    .select({ vendorId: purchase.vendorId, orderId: purchase.orderId })
    .from(purchase)
    .where(eq(purchase.id, parseEntityId("purchase", target.targetEntityId)));
  if (!row) return false;
  const state = (await readPurchaseStates(db, [target.targetEntityId])).get(
    target.targetEntityId,
  );
  if (state?.hasHeldEvidence || state?.stage === "needs_review") return true;
  if (!row.orderId || !row.vendorId) return false;
  const vendorIds = [
    row.vendorId as VendorId,
    ...(await loadSiblingVendorIds(db, row.vendorId)),
  ];
  return (await heldOrderKeys(db, member, vendorIds)).has(
    normalizeOrderKey(row.orderId),
  );
}

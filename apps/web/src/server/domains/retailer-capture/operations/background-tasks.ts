import {
  normalizeBrowserDomain,
  type BrowserCompanionSettings,
  type BrowserTaskKind,
} from "@cubby/schemas/browser-companion";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull, notExists, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { entityExternalId } from "~/server/db/external-identifier-tables";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityAttachment, purchase } from "~/server/db/schema";
import { readRetailerShortlist } from "~/server/domains/work/repo/retailer-shortlist";
import { product } from "~/server/generated/identity-storage-tables.gen";

import {
  amazonProductUrl,
  isApprovedHost,
  orderDetailUrl,
  resolveAccountPolicy,
  vendorDomainsOf,
} from "../policy/browser-policy";
import {
  accountPauseScope,
  domainPauseScope,
  type TaskCandidate,
} from "../repo/coordination";
import { memberAccounts, type CaptureMember } from "../repo/grants";
import { memberOwnsPurchase } from "../repo/purchase-scope";

/** Shortlist blockers a read of the order page can resolve. */
const FETCHABLE_BLOCKERS = new Set([
  "needs_order_history",
  "needs_receipt",
  "needs_export",
  "no_attempt",
]);

const MAX_CANDIDATES = 25;

/**
 * Order-detail gaps: the member's own unitemized Purchases the retailer
 * shortlist would send to a laptop, at accounts whose background fetch is on,
 * and only where Cubby can construct the verified order page itself.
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
      domains.some((domain) => isApprovedHost(domain, settings)) &&
      orderDetailUrl(domains, "000-0000000-0000000") !== null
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
  const candidates: TaskCandidate[] = [];
  for (const retailer of shortlist.retailers) {
    const account = retailer.account
      ? byShortcode.get(retailer.account.id)
      : undefined;
    if (!account) continue;
    for (const order of retailer.purchases) {
      if (!order.orderNumber || !FETCHABLE_BLOCKERS.has(order.blocker))
        continue;
      const url = orderDetailUrl(vendorDomainsOf(account), order.orderNumber);
      if (!url) continue;
      candidates.push({
        kind: "order_detail",
        targetEntityId: "",
        targetKey: order.purchaseId,
        targetShortcode: order.purchaseId,
        url,
        vendorAccountId: parseEntityId(
          "vendorAccount",
          account.vendorAccountId,
        ),
        pauseScopeKey: accountPauseScope(account.vendorAccountId),
      });
    }
  }
  return resolvePurchaseIds(db, member, candidates.slice(0, MAX_CANDIDATES));
}

/** Live Purchases the member owns; never another member's order. */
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
  return candidates.flatMap((candidate) => {
    const id = ids.get(candidate.targetShortcode);
    return id ? [{ ...candidate, targetEntityId: id, targetKey: id }] : [];
  });
}

/**
 * Product-enrichment gaps: live Products with an Amazon ASIN and no attached
 * image, opened on their canonical Amazon page. Only when the member approved
 * amazon.com and no deny list holds it.
 */
async function productEnrichmentCandidates(
  db: Database,
  settings: BrowserCompanionSettings,
): Promise<TaskCandidate[]> {
  if (!isApprovedHost("www.amazon.com", settings)) return [];
  const rows = await repositoryQueries(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      asin: entityExternalId.externalId,
    })
    .from(product)
    .innerJoin(
      entityExternalId,
      and(
        eq(entityExternalId.entityId, product.id),
        eq(entityExternalId.kind, "asin"),
        isNull(entityExternalId.deletedAt),
      ),
    )
    .where(
      and(
        isNull(product.deletedAt),
        notExists(
          repositoryQueries(db)
            .select({ one: sql`1` })
            .from(entityAttachment)
            .where(
              and(
                eq(entityAttachment.entityId, product.id),
                notDeleted(entityAttachment),
              ),
            ),
        ),
      ),
    )
    .orderBy(sql`${product.updatedAt} DESC`)
    .limit(MAX_CANDIDATES);
  return rows.flatMap((row) => {
    const url = amazonProductUrl(row.asin);
    const domain = url ? retailerDomainOf(url) : null;
    return url && domain
      ? [
          {
            kind: "product_enrichment" as const,
            targetEntityId: row.id,
            targetKey: row.id,
            targetShortcode: row.shortcode,
            url,
            vendorAccountId: null,
            // No account: a sign-in or CAPTCHA hold pauses the retailer's
            // whole domain for this member.
            pauseScopeKey: domainPauseScope(domain),
          },
        ]
      : [];
  });
}

/** The registrable domain of a retailer page (`www.amazon.com` → `amazon.com`). */
function retailerDomainOf(url: string): string | null {
  const host = normalizeBrowserDomain(url);
  return host ? host.split(".").slice(-2).join(".") : null;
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
      ? productEnrichmentCandidates(db, settings)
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
      .select({ id: entityAttachment.id })
      .from(entityAttachment)
      .where(eq(entityAttachment.entityId, target.targetEntityId))
      .limit(1);
    return !row;
  }
  const candidates = await orderDetailCandidates(db, member, {
    ...settings,
    backgroundOrderFetch: true,
  });
  return candidates.some(
    (candidate) => candidate.targetEntityId === target.targetEntityId,
  );
}

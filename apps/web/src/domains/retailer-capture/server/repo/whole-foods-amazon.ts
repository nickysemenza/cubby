import {
  parseEntityId,
  type ProductId,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { vendorHasDomain } from "@cubby/schemas/retailer-intake";
import { browserHostMatchesDomain } from "@cubby/schemas/values/browser-domains";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import {
  hasExplicitAmazonSubstoreMerchant,
  isMoreSpecificSiblingVendor,
  siblingDomainFromMerchantName,
} from "~/domains/purchase-money/server/policy/sibling-retailers";
import {
  loadSiblingVendorIds,
  loadVendorDomains,
} from "~/domains/purchase-money/server/repo/sibling-vendors";
import type { Database } from "~/server/db";
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  purchase,
  sourceOrderObservation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";

import { namesOrder } from "../policy/unattended-repair";
import { memberAccounts, type AccountRow, type CaptureMember } from "./grants";
import { memberOwnsPurchase } from "./purchase-scope";

const WHOLE_FOODS_DOMAIN = "wholefoodsmarket.com";
const AMAZON_DOMAIN = "amazon.com";

export type WholeFoodsAmazonHoldReason =
  | "missing_amazon_storefront"
  | "ambiguous_amazon_storefront"
  | "missing_amazon_account"
  | "ambiguous_amazon_account"
  | "other_member_purchase_account"
  | "missing_order_number"
  | "seller_conflict"
  | "missing_seller_proof"
  | "missing_amazon_storefront_proof";

type WholeFoodsAmazonDecision =
  | {
      kind: "authorized";
      storefrontVendorId: VendorId;
      storefrontAccount: AccountRow;
      proof: "amazon_observation" | "amazon_locator";
      detailUrl: string | null;
    }
  | {
      kind: "held";
      reason: WholeFoodsAmazonHoldReason;
      message: string;
      missingProof: string[];
    }
  | { kind: "not_applicable" };

async function resolveAmazonStorefront(db: Database, sellerVendorId: VendorId) {
  const seller = (await loadVendorDomains(db, [sellerVendorId])).get(
    sellerVendorId,
  );
  if (!seller || !vendorHasDomain(seller, WHOLE_FOODS_DOMAIN)) {
    return { kind: "not_applicable" as const };
  }
  const siblingIds = await loadSiblingVendorIds(db, seller);
  if (!siblingIds.length) return { kind: "missing" as const };
  const siblingDomains = await loadVendorDomains(db, siblingIds);
  const matches = [...siblingDomains.values()].filter(
    (candidate) =>
      vendorHasDomain(candidate, AMAZON_DOMAIN) &&
      isMoreSpecificSiblingVendor(seller, candidate),
  );
  if (matches.length === 0) return { kind: "missing" as const };
  if (matches.length > 1) return { kind: "ambiguous" as const };
  return { kind: "resolved" as const, storefront: matches[0]! };
}

/**
 * Authorize private Chrome Product capture for a Whole Foods Market Purchase
 * placed through Amazon ONLY when storefront, account, seller and order
 * evidence verify without ambiguity. Never authorizes unrelated siblings, the
 * reverse direction (Amazon -> Whole Foods), or order-number shape alone.
 */
export async function resolveWholeFoodsAmazonAuthority(
  db: Database,
  member: CaptureMember,
  input: {
    purchaseId: PurchaseId;
    sellerVendorId: VendorId;
    purchaseAccountId: string | null;
    observationVendorId: VendorId | null;
    merchant: string | null;
    orderNumber: string | null;
  },
): Promise<WholeFoodsAmazonDecision> {
  const resolved = await resolveAmazonStorefront(db, input.sellerVendorId);
  if (resolved.kind === "not_applicable") return { kind: "not_applicable" };
  if (resolved.kind === "missing") {
    return {
      kind: "held",
      reason: "missing_amazon_storefront",
      message:
        "No live Amazon storefront Vendor is linked to Whole Foods Market.",
      missingProof: ["amazon_storefront_vendor"],
    };
  }
  if (resolved.kind === "ambiguous") {
    return {
      kind: "held",
      reason: "ambiguous_amazon_storefront",
      message:
        "Multiple Amazon storefront Vendors match; cross-storefront capture is held.",
      missingProof: ["unique_amazon_storefront_vendor"],
    };
  }

  const amazonVendor = resolved.storefront;
  const amazonVendorId = parseEntityId("vendor", amazonVendor.id);
  const normalizedOrder = normalizeOrderKey(input.orderNumber ?? "");
  if (!normalizedOrder) {
    return {
      kind: "held",
      reason: "missing_order_number",
      message:
        "Whole Foods order has no verified order number for Amazon lookup.",
      missingProof: ["order_number"],
    };
  }

  const q = repositoryQueries(db);
  if (input.purchaseAccountId) {
    const [owner] = await q
      .select({ ledgerPartyId: vendorAccount.ledgerPartyId })
      .from(vendorAccount)
      .where(
        and(
          eq(
            vendorAccount.id,
            parseEntityId("vendorAccount", input.purchaseAccountId),
          ),
          notDeleted(vendorAccount),
        ),
      )
      .limit(1);
    if (owner && owner.ledgerPartyId !== member.ledgerPartyId) {
      return {
        kind: "held",
        reason: "other_member_purchase_account",
        message:
          "The Whole Foods purchase account belongs to another household member.",
        missingProof: ["member_purchase_account"],
      };
    }
  }

  const amazonAccounts = await memberAccounts(db, member, {
    vendorIds: [amazonVendorId],
  });
  if (amazonAccounts.length === 0) {
    return {
      kind: "held",
      reason: "missing_amazon_account",
      message:
        "Link an Amazon account for this member before using Amazon evidence for a Whole Foods order.",
      missingProof: ["amazon_vendor_account"],
    };
  }
  if (amazonAccounts.length > 1) {
    return {
      kind: "held",
      reason: "ambiguous_amazon_account",
      message:
        "Multiple Amazon accounts exist for this member; Cubby cannot prove which Amazon account placed this Whole Foods order.",
      missingProof: ["unique_amazon_vendor_account"],
    };
  }
  const storefrontAccount = amazonAccounts[0]!;

  // Filter directly in SQL with LIMIT 1, scoped to the live member, so no
  // sample window can miss a Fresh conflict and no other member's row leaks.
  const [freshConflict] = await q
    .select({ id: sourceOrderObservation.id })
    .from(sourceOrderObservation)
    .where(
      and(
        eq(sourceOrderObservation.purchaseId, input.purchaseId),
        eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
        // PostgreSQL POSIX regex uses `\y` (not `\b`, which is backspace) for word boundaries.
        sql`btrim(coalesce(${sourceOrderObservation.extraction}->'candidate'->>'merchant', '')) ~* ${"^amazon\\s+fresh\\y"}`,
      ),
    )
    .limit(1);
  if (hasExplicitAmazonSubstoreMerchant(input.merchant) || freshConflict) {
    return {
      kind: "held",
      reason: "seller_conflict",
      message:
        "Order evidence names Amazon Fresh rather than Whole Foods Market.",
      missingProof: ["unambiguous_whole_foods_seller"],
    };
  }

  const [locator] = await q
    .select({ detailUrl: browserOrderLocator.detailUrl })
    .from(browserOrderLocator)
    .where(
      and(
        eq(browserOrderLocator.purchaseId, input.purchaseId),
        eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
        eq(browserOrderLocator.vendorId, amazonVendorId),
        isNotNull(browserOrderLocator.detailUrl),
      ),
    )
    .orderBy(desc(browserOrderLocator.updatedAt))
    .limit(1);
  const verifiedLocator = locator?.detailUrl
    ? verifiedPageUrl(locator.detailUrl)
    : null;
  const historyUrl =
    storefrontAccount.historyBookmark &&
    verifiedPageUrl(storefrontAccount.historyBookmark);
  const historyIndex = historyUrl ? new URL(historyUrl) : null;
  const orderRef = {
    orderNumber: normalizedOrder,
    ...(historyIndex && {
      history: {
        origin: historyIndex.origin,
        key: await sha256Hex(historyIndex.origin + historyIndex.pathname),
      },
    }),
  };
  const detailUrl =
    verifiedLocator &&
    browserHostMatchesDomain(
      new URL(verifiedLocator).hostname,
      AMAZON_DOMAIN,
    ) &&
    (await namesOrder(new URL(verifiedLocator), orderRef, historyUrl ?? null))
      ? verifiedLocator
      : null;

  if (input.observationVendorId === amazonVendorId) {
    if (
      siblingDomainFromMerchantName(input.merchant, amazonVendor) !==
      WHOLE_FOODS_DOMAIN
    ) {
      return {
        kind: "held",
        reason: "missing_seller_proof",
        message:
          "The Amazon observation does not prove Whole Foods Market as the seller.",
        missingProof: ["whole_foods_seller_proof"],
      };
    }
    return {
      kind: "authorized",
      storefrontVendorId: amazonVendorId,
      storefrontAccount,
      proof: "amazon_observation",
      detailUrl,
    };
  }

  if (input.observationVendorId === input.sellerVendorId && detailUrl) {
    return {
      kind: "authorized",
      storefrontVendorId: amazonVendorId,
      storefrontAccount,
      proof: "amazon_locator",
      detailUrl,
    };
  }

  return {
    kind: "held",
    reason: "missing_amazon_storefront_proof",
    message:
      "No verified Amazon order observation or saved Amazon order URL links this Whole Foods order to Amazon.",
    missingProof: ["verified_amazon_order_evidence"],
  };
}

type WholeFoodsLineExplanation = {
  purchaseId: string;
  purchaseShortcode: string;
  expenseId: string;
  orderNumber: string | null;
  decision: WholeFoodsAmazonDecision;
};

/**
 * Read-only Casebook explanation for a Product's Whole Foods lines: states
 * whether Amazon evidence can be used and which proof is missing when held.
 */
export async function explainWholeFoodsProductCaptureAuthority(
  db: Database,
  member: CaptureMember,
  productId: ProductId,
): Promise<WholeFoodsLineExplanation[]> {
  const { rows } = await repositoryQueries(db).execute<{
    purchaseId: PurchaseId;
    purchaseShortcode: string;
    expenseId: string;
    sellerVendorId: VendorId;
    purchaseAccountId: string | null;
    observationVendorId: VendorId | null;
    merchant: string | null;
    orderNumber: string | null;
  }>(sql`
    SELECT
      ranked."purchaseId",
      ranked."purchaseShortcode",
      ranked."expenseId",
      ranked."sellerVendorId",
      ranked."purchaseAccountId",
      ranked."observationVendorId",
      ranked.merchant,
      ranked."orderNumber"
    FROM (
      SELECT DISTINCT ON (${purchase.id}, ${expense.id}, ${sourceOrderObservation.id})
        ${purchase.id} AS "purchaseId",
        ${purchase.shortcode} AS "purchaseShortcode",
        ${expense.id} AS "expenseId",
        ${purchase.vendorId} AS "sellerVendorId",
        ${purchase.vendorAccountId} AS "purchaseAccountId",
        ${sourceOrderObservation.vendorId} AS "observationVendorId",
        ${sourceOrderObservation.extraction}->'candidate'->>'merchant' AS merchant,
        coalesce(${purchase.orderId}, ${sourceOrderObservation.extraction}->'candidate'->>'orderId') AS "orderNumber",
        coalesce(${sourceOrderObservation.createdAt}, ${purchase.createdAt}) AS "observedAt"
      FROM ${expense}
      JOIN ${purchase} ON ${purchase.id} = ${expense.purchaseId} AND ${notDeleted(purchase)}
      JOIN ${vendor} ON ${vendor.id} = ${purchase.vendorId} AND ${notDeleted(vendor)}
      LEFT JOIN ${sourceOrderObservation} ON ${sourceOrderObservation.purchaseId} = ${purchase.id}
        AND ${sourceOrderObservation.ledgerPartyId} = ${member.ledgerPartyId}
        AND ${sourceOrderObservation.extraction}->>'status' = ${"ready"}
      WHERE ${expense.productId} = ${productId}
        AND ${notDeleted(expense)}
        AND NOT ${expense.future}
        AND ${memberOwnsPurchase(member)}
        AND (
          lower(coalesce(${vendor.website}, '')) LIKE '%wholefoodsmarket.com%'
          OR EXISTS (
            SELECT 1 FROM unnest(${vendor.browserDomains}) d
            WHERE lower(d) LIKE '%wholefoodsmarket.com%'
          )
        )
      ORDER BY ${purchase.id}, ${expense.id}, ${sourceOrderObservation.id}, ${sourceOrderObservation.createdAt} DESC
    ) ranked
    ORDER BY ranked."observedAt" DESC, ranked."purchaseId" DESC, ranked."expenseId" DESC
    LIMIT 12
  `);

  const explanations: WholeFoodsLineExplanation[] = [];
  for (const row of rows) {
    const decision = await resolveWholeFoodsAmazonAuthority(db, member, row);
    if (decision.kind === "not_applicable") continue;
    explanations.push({
      purchaseId: row.purchaseId,
      purchaseShortcode: row.purchaseShortcode,
      expenseId: row.expenseId,
      orderNumber: row.orderNumber,
      decision,
    });
  }
  return explanations;
}

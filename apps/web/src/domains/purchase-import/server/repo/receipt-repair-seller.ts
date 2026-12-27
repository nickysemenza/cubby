import type {
  LedgerPartyId,
  PurchaseId,
  VendorId,
} from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, ne, sql } from "drizzle-orm";

import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { printedOrderDate } from "~/domains/purchase-money/server/policy/order-booking";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { merchantTextNamesVendor } from "~/domains/purchase-money/server/repo/merchant-confirmation-policy";
import { purchaseForOrderAliases } from "~/domains/purchase-money/server/repo/order-aliases";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import {
  mailProofVendor,
  printsName,
  type SenderProofVendor,
} from "~/domains/purchase-money/server/repo/sender-vendors";
import { senderDoubt } from "~/domains/retailer-capture/server/policy/mail-authentication";
import {
  shopifyOrderAliases,
  shopOrderItemTitles,
  shopOrderAgreesWithReceipt,
  verifyShopOrderEvidence,
} from "~/domains/shop/server/policy/order";
import { readShopSellerIdentifiers } from "~/domains/shop/server/repo/shop-seller-identifiers";
import { vendorIdentityMatches } from "~/domains/vendor/server/repo/vendor";
import { normalizeEvidenceText } from "~/lib/evidence-text";
import { householdLocalDate } from "~/lib/household-date";
import {
  distinctSenderDomain,
  distinctWebsiteDomain,
  senderAddress,
} from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import {
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  shopOrder,
  vendor,
} from "~/server/db/schema";
import { htmlWasm } from "~/server/wasm-html";

import type { PurchaserProof } from "../policy/purchaser-evidence";
import { readCompleteMail } from "./gmail/read-content";
import { printedMailUrls, shopifyOrderLink } from "./gmail/shopify-order-links";
import { importVendorCandidates } from "./import-vendor";
import { readPurchaserDecision } from "./purchaser-evidence";
import {
  receiptRepairRefused,
  type ReceiptRepairHandoff,
} from "./receipt-repair-handoff";

const rejectedSender = (senderRefusal: string) => ({
  sender: null,
  senderRefusal,
});

function shopReceiptSender(
  repair: ReceiptRepairHandoff,
  mail: RetainedMail,
  source: Pick<typeof shopOrder.$inferSelect, "sellerDomain" | "shopifyShopId">,
  verified: boolean,
) {
  if (
    mail.id !== repair.original.orderMailId ||
    mail.rawChecksum !== repair.candidate.checksum
  )
    return rejectedSender(
      "The retained receipt changed. Select the original again.",
    );
  const domain = distinctWebsiteDomain(
    source.sellerDomain && `https://${source.sellerDomain}`,
  );
  if (!domain)
    return rejectedSender(
      "The saved Shop order has no verifiable seller domain. Refresh the Shop order.",
    );
  const address = senderAddress(mail.sender);
  if (!address)
    return rejectedSender(
      "Select an original receipt with a readable sender address.",
    );

  const platform = address.endsWith("@t.shopifyemail.com");
  const { text, truncated } = readCompleteMail(mail.content);
  const html = mail.content.bodyHtml
    ? htmlWasm.compact_email_html(mail.content.bodyHtml)
    : null;
  if (truncated || html?.truncated)
    return rejectedSender(
      "The retained receipt is incomplete. Select its complete original.",
    );
  const doubt = senderDoubt(
    mail,
    html ? [html.preheader, html.text].filter(Boolean).join("\n") : text,
    platform,
  );
  if (doubt) return rejectedSender(doubt[1]);

  if (platform) {
    const shopId = source.shopifyShopId;
    if (!verified || !shopId || !/^\d+$/u.test(shopId))
      return rejectedSender(
        "The saved Shop order has no verified numeric Shopify ID. Refresh the official Shop order.",
      );
    if (address !== `store+${shopId}@t.shopifyemail.com`)
      return rejectedSender(
        "The authenticated Shopify sender names a different Shop. Select the confirmation for this Shop order.",
      );
    // This proof uses the retained MIME evidence before applying model link
    // budgets. Only the Shopify ID is retained from an order URL.
    const ids = [
      ...printedMailUrls(mail.content.bodyText),
      ...printedMailUrls(html?.text ?? null),
      ...(html?.links.map(({ href }) => href) ?? []),
    ].flatMap((href) => {
      const link = shopifyOrderLink(href);
      if (
        !link ||
        link.url.protocol !== "https:" ||
        link.url.username ||
        link.url.password ||
        distinctWebsiteDomain(link.url.origin) !== domain
      )
        return [];
      return [link.shopId];
    });
    if (!ids.length)
      return rejectedSender(
        "The original receipt has no Shopify order link on the saved seller's domain. Select the merchant's order confirmation.",
      );
    if (ids.some((id) => id !== shopId))
      return rejectedSender(
        "A merchant order link names a different Shopify ID than the saved order. Select the matching confirmation.",
      );
  } else if (distinctSenderDomain(address) !== domain) {
    return rejectedSender(
      "The authenticated sender does not match the saved seller's domain. Select the merchant's original receipt.",
    );
  }
  return { sender: { address, domain, text, platform }, senderRefusal: null };
}

/** The initiating Shop order, kept even when Shop supplied only part of it. */
async function readReceiptShop(
  db: Database,
  repair: ReceiptRepairHandoff,
  mail: RetainedMail,
) {
  if (repair.target.entity !== "shopOrder") return null;
  const [source] = await getDb(db)
    .select()
    .from(shopOrder)
    .where(
      and(
        notDeleted(shopOrder),
        eq(shopOrder.shortcode, repair.target.id),
        eq(shopOrder.ledgerPartyId, repair.purchaserPartyId),
      ),
    )
    .for("share")
    .limit(1);
  if (!source) return null;
  const evidence = await verifyShopOrderEvidence(source);
  const verified =
    evidence &&
    (!repair.orderKey ||
      normalizeOrderKey(evidence.orderNumber ?? "") === repair.orderKey)
      ? evidence.candidate
      : null;
  return {
    source,
    verified,
    ...(verified || !repair.orderKey
      ? shopReceiptSender(repair, mail, source, !!verified)
      : rejectedSender(
          "Refresh the official Shop order before retrying the receipt repair.",
        )),
  };
}

type ReceiptShop = Awaited<ReturnType<typeof readReceiptShop>>;

/** Read the initiating Shop order again and refuse one that contradicts the receipt. */
export async function verifyReceiptShop(
  db: Database,
  input: {
    repair: ReceiptRepairHandoff;
    mail: RetainedMail;
    receipt: ExtractedOrderCandidate;
  },
) {
  const { receipt } = input;
  const shop = await readReceiptShop(db, input.repair, input.mail);
  if (!shop) return null;
  const { source, verified } = shop;
  if (
    source.source === "shopify" &&
    source.financialChecksum !== null &&
    !verified
  )
    throw receiptRepairRefused(
      "The official Shop order failed verification. Review the initiating Shop order again.",
    );
  const shopDay = source.placedAt && householdLocalDate(source.placedAt);
  const receiptDay =
    !receipt.orderedAt &&
    verified &&
    shop.sender &&
    input.mail.receivedAt &&
    householdLocalDate(input.mail.receivedAt) === shopDay
      ? shopDay
      : null;
  if (
    (source.currency !== null && source.currency !== receipt.currency) ||
    (source.total !== null &&
      (receipt.printedGrandTotal === null ||
        moneyToMinor(receipt.printedGrandTotal) !== source.total)) ||
    (shopDay !== null &&
      (receipt.orderedAt ? printedOrderDate(receipt.orderedAt) : receiptDay) !==
        shopDay) ||
    !shopOrderAgreesWithReceipt(source, receipt, verified ?? undefined)
  )
    throw receiptRepairRefused(
      `The ${verified ? "verified " : ""}Shop order and Gmail receipt disagree on the date, currency, total or priced items.`,
    );
  // Without the exact order anchor, the sender, order day, full total and
  // merchandise must tie the original to one saved Shop order.
  if (!input.repair.orderKey) {
    const key = (name: string) => normalizeEvidenceText(name).toLowerCase();
    const titles = shopOrderItemTitles(source.rawPayload).map(key).sort();
    const received = receipt.lines
      .filter(({ lineKind }) => lineKind === "principal")
      .map(({ title }) => key(title))
      .sort();
    if (
      !shop.sender ||
      !source.placedAt ||
      !source.sellerName ||
      source.total === null ||
      source.currency !== "USD" ||
      !titles.length ||
      JSON.stringify(titles) !== JSON.stringify(received) ||
      receipt.orderAliases?.length
    )
      throw receiptRepairRefused(
        "The authenticated receipt and Shop need the same seller, order date, final total and items.",
      );
    const near = await getDb(db)
      .select({
        shortcode: shopOrder.shortcode,
        payload: shopOrder.rawPayload,
      })
      .from(shopOrder)
      .where(
        and(
          ne(shopOrder.id, source.id),
          notDeleted(shopOrder),
          eq(shopOrder.ledgerPartyId, source.ledgerPartyId),
          eq(shopOrder.total, source.total),
          eq(shopOrder.currency, source.currency),
          sql`lower(${shopOrder.sellerDomain}) = lower(${source.sellerDomain})`,
          sql`${householdDaySql(sql`${shopOrder.placedAt}`)} = ${householdLocalDate(source.placedAt)}::date`,
        ),
      );
    const rivals = near.filter(({ payload }) => {
      const items = shopOrderItemTitles(payload).map(key).sort();
      return !items.length || JSON.stringify(items) === JSON.stringify(titles);
    });
    if (rivals.length)
      throw receiptRepairRefused(
        `${[source, ...rivals].map(({ shortcode }) => shortcode).join(", ")} match the receipt's seller, day and total. Which Shop order does the receipt cover?`,
      );
  }
  return { ...shop, receiptDay };
}

export async function assertReceiptShopTarget(
  db: Database,
  shop: ReceiptShop,
  targetPurchaseId: PurchaseId | null,
) {
  const owner =
    shop?.verified &&
    (await purchaseForOrderAliases(db, shopifyOrderAliases(shop.source)));
  if (owner && owner !== targetPurchaseId)
    throw receiptRepairRefused(
      "The verified Shop order identifiers belong to a different Purchase.",
    );
}

/** Only a member's official Shop order can supply the independent seller name
 * and site for this repair. Links in mail and Pi's proposed name are leads. */
export async function readNewReceiptSeller(
  db: Database,
  repair: ReceiptRepairHandoff,
  mail: RetainedMail,
  lockedShop?: ReceiptShop,
) {
  if (repair.scope.vendorId) return null;
  const shop = lockedShop ?? (await readReceiptShop(db, repair, mail));
  if (!shop?.sender || !shop.verified) return null;
  const { source } = shop;
  const { domain, address, text } = shop.sender;
  const name = source.sellerName?.trim();
  if (
    source.vendorId ||
    source.linkedPurchaseId ||
    !name ||
    !statementMerchantKey(name) ||
    name.length > 300 ||
    !printsName(
      [mail.sender, mail.subject, text].filter(Boolean).join("\n"),
      name,
    )
  )
    return null;
  const [attributions, candidates, identifiers] = await Promise.all([
    readSenderAttributions(db, [address]),
    importVendorCandidates(db, { name, sender: mail.sender }),
    readShopSellerIdentifiers(db, source),
  ]);
  if (
    attributions.some(({ state }) => state !== "unmapped") ||
    candidates.length ||
    identifiers.known.length
  )
    return null;
  return { name, domain };
}

/** The seller an order without a Vendor books under: proved again at commit. */
export async function requireNewReceiptSeller(
  db: Database,
  repair: ReceiptRepairHandoff,
  mail: RetainedMail,
  receipt: ExtractedOrderCandidate | null | undefined,
  lockedShop?: ReceiptShop,
) {
  const seller = await readNewReceiptSeller(db, repair, mail, lockedShop);
  if (!seller)
    throw receiptRepairRefused(
      "The authenticated receipt and the initiating Shop order must uniquely prove a new seller.",
    );
  if (
    receipt?.orderAliases?.length ||
    receipt?.lines.some(({ sku, productUrl }) => sku || productUrl) ||
    (receipt?.merchant &&
      statementMerchantKey(receipt.merchant) !==
        statementMerchantKey(seller.name))
  )
    throw receiptRepairRefused(
      "Use the verified Shop seller and omit seller-specific aliases and Product identifiers for this new Vendor.",
    );
  return seller;
}

export const householdShopRepair = (repair: ReceiptRepairHandoff | null) =>
  !!repair?.scope.householdReceipt && repair.target.entity === "shopOrder";

type HouseholdShopVendorProof = {
  vendor: SenderProofVendor;
  address: string;
  /** Statement evidence proves this booking only. */
  bookedPurchaseId?: PurchaseId;
};

async function statementShopVendor(
  db: Database,
  purchaser: LedgerPartyId,
  shop: Pick<
    typeof shopOrder.$inferSelect,
    "sellerName" | "currency" | "placedAt" | "total"
  >,
  address: string,
): Promise<HouseholdShopVendorProof | null> {
  if (
    !shop.sellerName ||
    shop.currency !== "USD" ||
    !shop.placedAt ||
    !shop.total
  )
    return null;
  const day = householdLocalDate(shop.placedAt);
  const a = financialTransactionAllocation;
  const t = financialTransaction;
  const q = getDb(db);
  const matches = await q
    .select({
      vendor: {
        id: vendor.id,
        shortcode: vendor.shortcode,
        name: vendor.name,
        aliases: vendor.aliases,
      },
      purchaseId: purchase.id,
      purchaseCode: purchase.shortcode,
      merchant: t.merchant,
      rawDescription: t.rawDescription,
      merchantVendorId: t.merchantVendorId,
    })
    .from(t)
    .innerJoin(
      financialAccount,
      and(eq(financialAccount.id, t.accountId), notDeleted(financialAccount)),
    )
    .innerJoin(
      a,
      and(
        eq(a.transactionId, t.id),
        eq(a.amountMinor, t.amount),
        notDeleted(a),
      ),
    )
    .innerJoin(
      purchase,
      and(eq(purchase.id, a.purchaseId), notDeleted(purchase)),
    )
    .innerJoin(
      vendor,
      and(eq(vendor.id, purchase.vendorId), notDeleted(vendor)),
    )
    .where(
      and(
        eq(financialAccount.ledgerPartyId, purchaser),
        eq(t.status, "posted"),
        eq(t.kind, "purchase"),
        notDeleted(t),
        eq(t.amount, shop.total),
        sql`coalesce(${t.transactionDate}, ${t.postedDate}) = ${day}::date`,
        eq(purchase.date, day),
      ),
    );
  const namesShop = (text: string | null) =>
    merchantTextNamesVendor(text, null, [shop.sellerName]);
  const related = matches.filter(
    (row) =>
      namesShop(row.vendor.name) ||
      namesShop(row.rawDescription) ||
      namesShop(row.merchant),
  );
  if (!related.length) return null;
  const [only, ...rivals] = related;
  if (rivals.length)
    throw receiptRepairRefused(
      `${[...new Set(related.map(({ purchaseCode }) => purchaseCode))].join(", ")} match this Shop seller, day and total. Which Purchase belongs to the receipt?`,
    );
  if (
    !namesShop(only!.vendor.name) ||
    !(namesShop(only!.rawDescription) || namesShop(only!.merchant)) ||
    (only!.merchantVendorId && only!.merchantVendorId !== only!.vendor.id)
  )
    throw receiptRepairRefused(
      `Which Vendor sold this Shop order? The statement for ${only!.purchaseCode} does not independently connect its Vendor to the verified seller.`,
    );
  return {
    vendor: { ...only!.vendor, ownSite: false },
    address,
    bookedPurchaseId: only!.purchaseId,
  };
}

/** Prove the merchant independently of a Shopify relay's display name. */
export async function householdShopVendorProof(
  db: Database,
  repair: ReceiptRepairHandoff,
  mail: RetainedMail,
  lockedShop?: ReceiptShop,
): Promise<HouseholdShopVendorProof | null> {
  const shop = lockedShop ?? (await readReceiptShop(db, repair, mail));
  if (!shop?.verified)
    throw receiptRepairRefused(
      "Refresh the official Shop order before retrying the receipt repair.",
    );
  if (!shop.sender) throw receiptRepairRefused(shop.senderRefusal);
  const { source, sender } = shop;
  const { address, domain, platform } = sender;
  if (!platform) return mailProofVendor(db, mail);
  const [attribution] = await readSenderAttributions(db, [address]);
  if (attribution && !["unmapped", "verified"].includes(attribution.state))
    throw receiptRepairRefused(
      "The Shopify sender has a conflicting Vendor attribution.",
    );
  const [sites, identifiers] = await Promise.all([
    vendorIdentityMatches(db, {
      website: `https://${domain}`,
      names: [],
      ordinaryOnly: true,
    }),
    readShopSellerIdentifiers(db, source),
  ]);
  const ids = new Set([
    ...sites.map(({ id }) => id),
    ...identifiers.known.map(({ id }) => id),
    ...(source.vendorId ? [source.vendorId] : []),
  ]);
  if (ids.size > 1)
    throw receiptRepairRefused(
      "More than one Vendor matches this Shop. Which Vendor sold the order?",
    );
  const [id] = ids;
  if (!id && !attribution?.vendorId)
    return statementShopVendor(db, repair.purchaserPartyId, source, address);
  const [vendorRow] = await getDb(db)
    .select({
      id: vendor.id,
      name: vendor.name,
      shortcode: vendor.shortcode,
      aliases: vendor.aliases,
    })
    .from(vendor)
    .where(
      and(
        id ? eq(vendor.id, id) : eq(vendor.shortcode, attribution!.vendorId!),
        notDeleted(vendor),
      ),
    );
  if (
    !vendorRow ||
    (attribution?.vendorId && attribution.vendorId !== vendorRow.shortcode)
  )
    throw receiptRepairRefused(
      "The Shopify sender and the official Shop evidence name different Vendors.",
    );
  return { vendor: { ...vendorRow, ownSite: false }, address };
}

/**
 * Shared custody is outside ordinary direct-mail attribution. A current
 * member answer takes precedence, even when it names a different purchaser.
 */
export async function readSharedReceiptPurchaserProof(
  db: Database,
  repair: ReceiptRepairHandoff,
  shop: ReceiptShop,
  /** The Vendor the order was prepared for, none for a new seller. */
  vendorId: VendorId | null,
): Promise<PurchaserProof> {
  const decision = await readPurchaserDecision(db, {
    emailId: repair.original.emailId,
    checksum: repair.candidate.checksum,
  });
  if (decision) return { ...decision, basis: "decision" };
  return shop?.verified &&
    shop.sender &&
    (shop.source.vendorId === vendorId || repair.scope.householdReceipt)
    ? {
        partyId: shop.source.ledgerPartyId,
        basis: "authenticated_aggregator_account",
      }
    : { absent: "ambiguous" };
}

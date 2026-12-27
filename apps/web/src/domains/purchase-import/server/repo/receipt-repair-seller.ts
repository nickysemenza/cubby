import type { PurchaseId, VendorId } from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, ne, sql } from "drizzle-orm";

import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { printedOrderDate } from "~/domains/purchase-money/server/policy/order-booking";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { purchaseForOrderAliases } from "~/domains/purchase-money/server/repo/order-aliases";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { printsName } from "~/domains/purchase-money/server/repo/sender-vendors";
import { senderDoubt } from "~/domains/retailer-capture/server/policy/mail-authentication";
import {
  shopifyOrderAliases,
  shopOrderItemTitles,
  shopOrderAgreesWithReceipt,
  verifyShopOrderEvidence,
} from "~/domains/shop/server/policy/order";
import { readShopSellerIdentifiers } from "~/domains/shop/server/repo/shop-seller-identifiers";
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
import { shopOrder } from "~/server/db/schema";

import type { PurchaserProof } from "../policy/purchaser-evidence";
import { readCompleteMail } from "./gmail/read-content";
import { importVendorCandidates } from "./import-vendor";
import { readPurchaserDecision } from "./purchaser-evidence";
import {
  receiptRepairRefused,
  type ReceiptRepairHandoff,
} from "./receipt-repair-handoff";

function shopReceiptSender(
  repair: ReceiptRepairHandoff,
  mail: RetainedMail,
  sellerDomain: string | null,
) {
  if (
    !sellerDomain ||
    mail.id !== repair.original.orderMailId ||
    mail.rawChecksum !== repair.candidate.checksum
  )
    return null;
  const address = senderAddress(mail.sender);
  const domain = address && distinctSenderDomain(address);
  if (
    !address ||
    !domain ||
    distinctWebsiteDomain(`https://${sellerDomain}`) !== domain
  )
    return null;
  const { text, truncated } = readCompleteMail(mail.content);
  const html = mail.content.bodyHtml
    ? readCompleteMail({ ...mail.content, bodyText: null })
    : null;
  if (truncated || html?.truncated || senderDoubt(mail, html?.text ?? text))
    return null;
  return { address, domain, text };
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
        eq(shopOrder.ledgerPartyId, repair.member.ledgerPartyId),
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
    sender:
      (verified || !repair.orderKey) &&
      shopReceiptSender(repair, mail, source.sellerDomain),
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
    targetPurchaseId: PurchaseId | null;
  },
): Promise<ReceiptShop> {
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
  if (
    (source.currency !== null && source.currency !== receipt.currency) ||
    (source.total !== null &&
      (receipt.printedGrandTotal === null ||
        moneyToMinor(receipt.printedGrandTotal) !== source.total)) ||
    (source.placedAt !== null &&
      (!receipt.orderedAt ||
        printedOrderDate(receipt.orderedAt) !==
          householdLocalDate(source.placedAt))) ||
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
  const owner =
    verified &&
    (await purchaseForOrderAliases(db, shopifyOrderAliases(source)));
  if (owner && owner !== input.targetPurchaseId)
    throw receiptRepairRefused(
      "The verified Shop order identifiers belong to a different Purchase.",
    );
  return shop;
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
  return shop?.verified && shop.sender && shop.source.vendorId === vendorId
    ? {
        partyId: shop.source.ledgerPartyId,
        basis: "authenticated_aggregator_account",
      }
    : { absent: "ambiguous" };
}

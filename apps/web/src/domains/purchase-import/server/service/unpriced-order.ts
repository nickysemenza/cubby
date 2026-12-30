import { POSTING_WINDOW_DAYS } from "~/domains/financial-transaction/server/policy/settlement-window";
import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import {
  bareWord,
  printedNumbers,
} from "~/domains/purchase-import/server/policy/mail-order-proof";
import { readCompleteMail } from "~/domains/purchase-import/server/repo/gmail/read-content";
import { readEmailMailKeys } from "~/domains/purchase-import/server/repo/mail-rule-evidence";
import { mailLifecycleEvent } from "~/domains/purchase-import/server/service/mail-import-rule";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { readKeyedOrderTargets } from "~/domains/purchase-money/server/repo/order-purchase-review";
import { mailProofVendor } from "~/domains/purchase-money/server/repo/sender-vendors";
import { senderDoubt } from "~/domains/retailer-capture/server/policy/mail-authentication";
import { printedDue } from "~/domains/retailer-capture/server/policy/printed-order";
import { isCarrierVendor } from "~/domains/shipment/server/repo/shipment-vendor";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";

/** A package that is not this member's own new order, whatever its subject says. */
const NOT_THEIR_ORDER =
  /\b(?:sent you (?:a|this) gift|you(?:'ve| have)? (?:received|got) a gift|(?:a|your) gift (?:from|is|has)|gift order|replacement (?:order|item|shipment|for|is|has)|(?:print|download|purchased|bought) (?:\w+ ){0,3}label)\b/u;

/**
 * The order a confirmation, shipping or delivery mail proves by itself without
 * its total: its store verifiably sent it, it prints one order number, and no
 * Purchase has that number or another number it prints. Otherwise null.
 */
export async function readUnpricedOrder(
  db: Database,
  mail: RetainedMail,
  awaited: { orderId: string; vendorId?: string | null } | null,
) {
  const { text, truncated } = readCompleteMail(mail.content);
  const due = printedDue(text);
  const words = `${mail.subject ?? ""}\n${text}`;
  if (
    truncated ||
    !mail.receivedAt ||
    NOT_THEIR_ORDER.test(words.toLowerCase().replaceAll("’", "'")) ||
    // Any total it labels, but not one of zero beside a price: then the mail is
    // an order to import.
    due === "stated" ||
    senderDoubt(mail, text, true)
  )
    return null;
  const [proof, { orderKeys, trackingKeys }] = await Promise.all([
    mailProofVendor(db, mail),
    readEmailMailKeys(db, mail),
  ]);
  const [orderKey, ...others] = orderKeys;
  // Its number can stand inside the words: "Your order 1001 is confirmed".
  const subject = (mail.subject ?? "")
    .split(/\s+/u)
    .filter((word) => normalizeOrderKey(bareWord(word)) !== orderKey);
  const event = mailLifecycleEvent(
    // `Ordered: "Desk lamp"`: the words after it are only an item's.
    /^\s*ordered:/iu.test(mail.subject ?? "")
      ? "order confirmed"
      : subject.join(" "),
    text,
  );
  if (
    !event ||
    !proof ||
    !orderKey ||
    others.length ||
    (awaited &&
      (normalizeOrderKey(awaited.orderId) !== orderKey ||
        (awaited.vendorId != null &&
          awaited.vendorId !== proof.vendor.shortcode))) ||
    (await isCarrierVendor(db, proof.vendor)) ||
    (
      await readKeyedOrderTargets(db, {
        ledgerPartyId: mail.ledgerPartyId,
        orderKeys: [orderKey, ...printedNumbers(words)],
      })
    ).length
  )
    return null;
  const day = householdLocalDate(mail.receivedAt);
  return {
    vendorId: proof.vendor.id,
    orderKey,
    day,
    event,
    /** Each package of a known carrier: the order starts only with all of them. */
    trackingNumbers: trackingKeys.flatMap(({ carrier, number }) =>
      carrier && normalizeOrderKey(number) !== orderKey ? [number] : [],
    ),
    /** No charge can be this order's. */
    nothingDue: due === "nothing",
    /** The first day a charge can be this order's. A confirmation comes with
     * its order, so an older charge paid for something else. */
    chargedFrom:
      event === "confirmation"
        ? shiftPlainDate(day, -POSTING_WINDOW_DAYS)
        : null,
  };
}

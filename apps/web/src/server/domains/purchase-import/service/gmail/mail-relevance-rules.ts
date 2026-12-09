import { htmlWasm } from "~/server/wasm-html";

/**
 * Deterministic relevance verdicts for mail that is never household purchase
 * evidence. They run before any model call and only ever decide `unrelated`.
 * Only a definitive sender settles unconditionally; subject-shaped rules defer
 * to the models whenever the subject or body shows purchase-outcome evidence.
 */

/** Exact marketing-only addresses with no purchase history in the mailbox.
 * Merchants that send receipts from the same address (for example CB2's
 * `mail.` sender) must not be listed: an address rule cannot see the body. */
const PROMOTIONAL_SENDERS = new Set([
  "americanexpress@member.americanexpress.com",
  "bevmo@bevmo.com",
  "ebaygreenteam@email.greenteam.ebay.com",
  "email.campaign@sg.booking.com",
  "hi@saltandstone.com",
  "listings@redfin.com",
  "officedepot@em.officedepot.com",
]);

const PRE_PURCHASE = /\b(?:quotes?|estimates?|bids?|outbid|proposal)\b/iu;
const ABANDONED_CART =
  /\b(?:left (?:an item|items|something) in your cart|still in your cart|your cart is waiting)\b/iu;
// A subject saying a quote or bid became a purchase keeps the model in charge.
const PURCHASE_OUTCOME =
  /\b(?:order(?:ed)?|receipt|invoice|paid|payment|purchased?|confirm(?:ed|ation)?|shipped|shipping|deliver(?:y|ed)?|won)\b/iu;
// Phrases confirming that money or an order changed hands, matched against
// whitespace-collapsed readable text. Deliberately broad: a miss drops evidence.
const OUTCOME_EVIDENCE =
  /\b(?:refund(?:ed|s)?|receipt|invoice|paid in full|amount paid|total paid|(?:order|payment|deposit|purchase) (?:confirmed|placed|received|processed|completed?|number|paid)|(?:received|processed|confirmed|accepted) your (?:order|payment|deposit|purchase)|thank you for your (?:order|purchase|payment|deposit)|(?:has|have) been (?:paid|charged)|you(?:'|\u2019)ve been charged)\b/iu;
const TRADE_CONFIRMATION = /\btrade confirmations?\b/iu;
const SECURITIES_EVIDENCE =
  /\b(?:brokerage|securities|cusip|mutual fund|exchange-traded fund)\b/iu;
const CONVERSATION_SUBJECT = /^\s*(?:re|fwd?)\s*:/iu;
const PAYOUT =
  /\b(?:payouts?|you(?:'|’)ve been paid|funds (?:are )?(?:now )?available)\b/iu;
// Marketplace seller tools: postage for an item the recipient sold is netted
// from the sale's payout, so a label notice never records a purchase.
const SELLER_LABEL =
  /\b(?:(?:shipping|postage) )?labels? (?:is |are )?(?:ready|printed|created|purchased)\b|\bprint (?:your )?(?:shipping )?labels?\b/iu;

type Sender = {
  address: string;
  domain: string;
  subject: string;
  body: string;
  completeBodyWithoutAttachments: boolean;
  /** The subject or body shows purchase-outcome evidence. */
  outcome: boolean;
};

const within = (domain: string, suffix: string) =>
  domain === suffix || domain.endsWith(`.${suffix}`);

type RelevanceRule = {
  reason: string;
  senderDomains?: readonly string[];
  senderAddresses?: readonly string[];
  subjectAny?: readonly RegExp[];
  subjectNone?: readonly RegExp[];
  bodyAny?: readonly RegExp[];
  completeBodyWithoutAttachments?: boolean;
  excludeOutcome?: boolean;
};

/** Ordered policy rows. Matching and guards live in the classifier below. */
const RULES: readonly RelevanceRule[] = [
  {
    reason:
      "USPS Informed Delivery digests carry no merchant purchase evidence",
    senderDomains: ["informeddelivery.usps.com"],
  },
  {
    reason: "Person-to-person payments are not purchase evidence",
    senderDomains: ["venmo.com", "cash.app"],
    senderAddresses: ["cash@square.com"],
  },
  {
    reason: "The sender sends only promotional mail",
    senderAddresses: [...PROMOTIONAL_SENDERS],
  },
  {
    reason: "eBay member messages are conversations, not order evidence",
    senderDomains: ["members.ebay.com"],
    excludeOutcome: true,
  },
  {
    reason: "eBay member messages are conversations, not order evidence",
    senderDomains: ["ebay.com"],
    subjectAny: [/\bsent a message about\b/iu],
    excludeOutcome: true,
  },
  {
    reason: "Brokerage trade confirmations document securities activity",
    subjectAny: [TRADE_CONFIRMATION],
    subjectNone: [CONVERSATION_SUBJECT],
    bodyAny: [SECURITIES_EVIDENCE],
    completeBodyWithoutAttachments: true,
    excludeOutcome: true,
  },
  {
    reason: "Payouts and seller statements record sales, not purchases",
    subjectAny: [PAYOUT],
    excludeOutcome: true,
  },
  {
    reason: "Payouts and seller statements record sales, not purchases",
    senderDomains: ["ebay.com"],
    subjectAny: [/\bstatement summary\b/iu],
    excludeOutcome: true,
  },
  {
    reason:
      "Seller shipping-label notices cover postage for a sale, not a purchase",
    senderDomains: ["ebay.com"],
    subjectAny: [SELLER_LABEL],
    // A buyer's return label belongs to a purchase's return.
    subjectNone: [/\breturns?\b/iu],
  },
  {
    reason: "Quotes, estimates, bids and cart reminders precede a purchase",
    subjectAny: [PRE_PURCHASE, ABANDONED_CART],
    subjectNone: [PURCHASE_OUTCOME],
    excludeOutcome: true,
  },
];

function matchesRule(rule: RelevanceRule, mail: Sender) {
  const senderMatches =
    (!rule.senderDomains?.length && !rule.senderAddresses?.length) ||
    rule.senderAddresses?.includes(mail.address) === true ||
    rule.senderDomains?.some((domain) => within(mail.domain, domain)) === true;
  return (
    senderMatches &&
    (!rule.subjectAny?.length ||
      rule.subjectAny.some((pattern) => pattern.test(mail.subject))) &&
    !rule.subjectNone?.some((pattern) => pattern.test(mail.subject)) &&
    (!rule.bodyAny?.length ||
      rule.bodyAny.some((pattern) => pattern.test(mail.body))) &&
    (!rule.completeBodyWithoutAttachments ||
      mail.completeBodyWithoutAttachments) &&
    (!rule.excludeOutcome || !mail.outcome)
  );
}

/** The rule reason for mail that is never purchase evidence, or null. */
export function mailRelevanceRule(
  mail: {
    headers: Readonly<Record<string, string>>;
    bodyText: string | null;
    bodyHtml: string | null;
  },
  completeBodyWithoutAttachments: boolean,
): string | null {
  const from = mail.headers.from ?? "";
  // The mailbox is the last angle-bracketed address; a quoted display name
  // may contain another one.
  const address = ([...from.matchAll(/<([^<>]+)>/gu)].at(-1)?.[1] ?? from)
    .trim()
    .toLowerCase();
  const subject = mail.headers.subject ?? "";
  // The compactor decodes entities and flattens markup; collapsing whitespace
  // lets phrases split by tags or line breaks still match.
  const readable = (text: string) => text.replace(/\s+/gu, " ");
  const body = readable(
    `${mail.bodyText ?? ""} ${mail.bodyHtml ? htmlWasm.compact_email_html(mail.bodyHtml).text : ""}`,
  );
  const sender = {
    address,
    domain: address.split("@")[1] ?? "",
    subject,
    body,
    completeBodyWithoutAttachments,
    outcome:
      OUTCOME_EVIDENCE.test(readable(subject)) || OUTCOME_EVIDENCE.test(body),
  };
  return RULES.find((rule) => matchesRule(rule, sender))?.reason ?? null;
}

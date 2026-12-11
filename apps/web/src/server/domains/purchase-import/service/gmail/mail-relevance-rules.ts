import { parseCarrierEmail } from "~/server/domains/purchase-import/repo/gmail/carrier-email-parsers";
import { htmlWasm } from "~/server/wasm-html";

/**
 * Deterministic relevance verdicts for mail that is never household purchase
 * evidence. They run before any model call. Most decide `unrelated`; money
 * mail (person-to-person payments, payouts, seller statements and seller
 * postage) records money that moved without a purchase, so it is retained as
 * `uncertain`: its original is kept for money review, it never enters Mail
 * import, and no model re-decides it. Only a definitive sender settles
 * unconditionally; subject-shaped rules defer to the models whenever the
 * subject or body shows purchase-outcome evidence.
 */

/** Every retained money-mail reason starts with this. */
const RETAINED_MONEY_MAIL = "Money evidence, not a purchase:";

export type MailRelevanceVerdict = {
  classification: "unrelated" | "uncertain";
  reason: string;
};

/** A rule-stage verdict that retained money mail; models must not re-decide it. */
export const isRetainedMoneyMail = (decision: {
  classification: string;
  stage: string;
  reason: string | null;
}) =>
  decision.classification === "uncertain" &&
  decision.stage === "rule" &&
  Boolean(decision.reason?.startsWith(RETAINED_MONEY_MAIL));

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
const OAUTH_SHARING =
  /\byou shared some google account data\b|\b(?:granted|has|have) access to (?:some of )?your google account\b/iu;
const ACCOUNT_DELETION =
  /\baccount (?:has been |was |is being |will be )?(?:deleted|closed|deactivated|scheduled for deletion)\b|\b(?:delete|deletion of|deleting) your account\b|\baccount deletion\b/iu;
const STATEMENT_READY =
  /\bstatement (?:is |has been )?(?:now )?(?:ready|available|posted)\b|\bnew (?:e-?)?statement\b|\be-?statement (?:is )?(?:ready|available)\b/iu;
const PAYMENT_NOTICE =
  /\bpayment (?:received|posted|scheduled|confirmation|confirmed|processed)\b|\bthank you for your payment\b|\bautopay (?:payment )?(?:scheduled|processed)\b/iu;
const THANK_YOU = /\bthanks?(?: you)?\b|\ba (?:big |special )?thank you\b/iu;
// A body detail that makes a thank-you more than fluff: an amount, an order
// or confirmation reference, or a parcel.
const TRANSACTION_DETAIL =
  /[$€£]\s?\d|\b\d+[.,]\d{2}\s?(?:usd|eur|gbp)\b|\b(?:order|confirmation|invoice|receipt|booking|reservation)\s*(?:#|no\.?|number|id)\b|#\s?[A-Z0-9-]{4,}|\btracking\b/iu;

type Sender = {
  address: string;
  domain: string;
  subject: string;
  body: string;
  links: readonly string[];
  completeBodyWithoutAttachments: boolean;
  /** The subject or body shows purchase-outcome evidence. */
  outcome: boolean;
};

const within = (domain: string, suffix: string) =>
  domain === suffix || domain.endsWith(`.${suffix}`);

type RelevanceRule = {
  reason: string;
  /** Money mail is retained for money review instead of discarded. */
  retainMoney?: true;
  senderDomains?: readonly string[];
  senderAddresses?: readonly string[];
  subjectAny?: readonly RegExp[];
  subjectNone?: readonly RegExp[];
  bodyAny?: readonly RegExp[];
  bodyNone?: readonly RegExp[];
  completeBodyWithoutAttachments?: boolean;
  excludeOutcome?: boolean;
  /** A deterministic reading the rule also requires. */
  when?: (mail: Sender) => boolean;
};

/** A USPS digest whose readable parcels the carrier parser finds none of. */
const uspsWithoutParcels = (mail: Sender) =>
  !parseCarrierEmail({
    sender: mail.address,
    subject: mail.subject,
    text: mail.body,
    links: mail.links,
    receivedDay: null,
  })?.packages.length;

/** Ordered policy rows. Matching and guards live in the classifier below. */
const RULES: readonly RelevanceRule[] = [
  {
    // A digest listing tracked parcels is shipment evidence: the carrier
    // parser records it without a model (`carrier-email-parsers.ts`).
    reason:
      "USPS Informed Delivery digests listing only letters carry no purchase evidence",
    senderDomains: ["informeddelivery.usps.com"],
    when: uspsWithoutParcels,
  },
  {
    reason:
      "Monarch transaction alerts echo bank data Cubby imports from the account itself",
    senderAddresses: ["email@email.monarch.com"],
    senderDomains: ["email.monarch.com"],
  },
  {
    reason: "Google Account data-sharing notices are security notices",
    senderAddresses: [
      "noreply-accounts@google.com",
      "no-reply@accounts.google.com",
    ],
    subjectAny: [OAUTH_SHARING],
  },
  {
    reason: "Account deletion notices record no transaction",
    subjectAny: [ACCOUNT_DELETION],
    subjectNone: [PURCHASE_OUTCOME],
    excludeOutcome: true,
  },
  {
    reason:
      "Statement-ready notices confirm no payment; the card account carries the charges",
    subjectAny: [STATEMENT_READY],
    subjectNone: [PAYMENT_NOTICE, CONVERSATION_SUBJECT],
    bodyNone: [PAYMENT_NOTICE],
    excludeOutcome: true,
  },
  {
    reason:
      "A thank-you note without an amount, order reference or parcel records no transaction",
    subjectAny: [THANK_YOU],
    subjectNone: [PURCHASE_OUTCOME, CONVERSATION_SUBJECT],
    bodyNone: [TRANSACTION_DETAIL, PURCHASE_OUTCOME],
    completeBodyWithoutAttachments: true,
    excludeOutcome: true,
  },
  {
    reason: `${RETAINED_MONEY_MAIL} person-to-person payments are kept for money review`,
    retainMoney: true,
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
    reason: `${RETAINED_MONEY_MAIL} payouts and seller statements record sales and are kept for money review`,
    retainMoney: true,
    subjectAny: [PAYOUT],
    excludeOutcome: true,
  },
  {
    reason: `${RETAINED_MONEY_MAIL} payouts and seller statements record sales and are kept for money review`,
    retainMoney: true,
    senderDomains: ["ebay.com"],
    subjectAny: [/\bstatement summary\b/iu],
    excludeOutcome: true,
  },
  {
    reason: `${RETAINED_MONEY_MAIL} seller shipping-label notices record postage for a sale and are kept for money review`,
    retainMoney: true,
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
    !rule.bodyNone?.some((pattern) => pattern.test(mail.body)) &&
    (!rule.completeBodyWithoutAttachments ||
      mail.completeBodyWithoutAttachments) &&
    (!rule.excludeOutcome || !mail.outcome) &&
    (!rule.when || rule.when(mail))
  );
}

/** The rule verdict for mail that is never purchase evidence, or null. */
export function mailRelevanceRule(
  mail: {
    headers: Readonly<Record<string, string>>;
    bodyText: string | null;
    bodyHtml: string | null;
  },
  completeBodyWithoutAttachments: boolean,
): MailRelevanceVerdict | null {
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
  const compact = mail.bodyHtml
    ? htmlWasm.compact_email_html(mail.bodyHtml)
    : null;
  const body = readable(`${mail.bodyText ?? ""} ${compact?.text ?? ""}`);
  const sender = {
    address,
    domain: address.split("@")[1] ?? "",
    subject,
    body,
    links: [
      ...(compact?.links.map((link) => link.href) ?? []),
      ...[...(mail.bodyText ?? "").matchAll(/https?:\/\/[^\s<>"']+/gu)].map(
        ([href]) => href,
      ),
    ],
    completeBodyWithoutAttachments,
    outcome:
      OUTCOME_EVIDENCE.test(readable(subject)) || OUTCOME_EVIDENCE.test(body),
  };
  const rule = RULES.find((candidate) => matchesRule(candidate, sender));
  if (!rule) return null;
  return {
    classification: rule.retainMoney ? "uncertain" : "unrelated",
    reason: rule.reason,
  };
}

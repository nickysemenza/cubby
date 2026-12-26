const CHECK = "Check the items in Cubby yourself, or ask an agent.";
const FINE =
  "If the items in Cubby match the shop's page, there is nothing to do.";
const STORED_VALUE =
  "Cubby doesn't add orders paid partly with a gift card or points by itself. Add the items and the payment in Cubby, or ask an agent.";
const UNDONE = `This order's items were undone, so Cubby won't add them again by itself. ${CHECK}`;
const REFUND = `The shop's page mentions a refund, a cancellation or an unusual payment. ${CHECK}`;
const AMOUNTS = `The amounts on the shop's page don't add up. ${CHECK}`;
const PAYMENT = `Cubby couldn't confirm how this order was paid. ${CHECK}`;
const REMOVED = `Some of this order's items were removed or moved in Cubby, so Cubby won't add them again by itself. ${CHECK}`;
const NO_NUMBER = `This page shows no order number, so Cubby can't tell if it already has the order. ${CHECK}`;
const UNSURE = `Cubby wasn't sure about the shop's page. ${CHECK}`;

const SENTENCES: [about: RegExp, sentence: string][] = [
  [/^refund_present$|^order_status_/mu, REFUND],
  [/^unreadable$/mu, "No order could be read from this page."],
  [/^existing_browser_hold$/mu, UNSURE],
  [/^items_removed$/mu, REMOVED],
  [/^recorded$/mu, FINE],
  [/ undone\.$/mu, UNDONE],
  [/^(?:stored_value|gift_card|store_credit|points)$/mu, STORED_VALUE],
  [/^(?:sum|subtotal|payment)_mismatch$|^line_arithmetic$/mu, AMOUNTS],
  [/^page_conflict_cue$/mu, REFUND],
  [/^missing_order_number$/mu, NO_NUMBER],
  [/^(?:ambiguous_tender|uncorroborated)$|^split_payment/mu, PAYMENT],
];

/** Why Cubby held an order page and what its member can do, by the first match.
 * `facts` are the hold's reasons, the tenders the page prints, and `recorded`
 * when nothing is missing. An unknown one never shows. */
export const heldSentence = (facts: readonly (string | undefined)[]) =>
  SENTENCES.find(([about]) => about.test(facts.join("\n")))?.[1] ?? UNSURE;

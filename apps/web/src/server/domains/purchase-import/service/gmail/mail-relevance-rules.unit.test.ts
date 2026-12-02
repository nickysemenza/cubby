/** Rule verdicts skip every model, so a false negative silently drops a
 * purchase: order outcomes and receipt senders must stay with the models. */
import { describe, expect, it } from "vitest";

import { mailRelevanceRule } from "./mail-relevance-rules";

const rule = (
  from: string,
  subject: string,
  body = "",
  completeBodyWithoutAttachments = true,
) =>
  mailRelevanceRule(
    {
      headers: { from, subject },
      bodyText: body.startsWith("<") ? null : body,
      bodyHtml: body.startsWith("<") ? body : null,
    },
    completeBodyWithoutAttachments,
  );

describe("mail relevance rules", () => {
  it("settles brokerage trade confirmations from their original content", () => {
    expect(
      rule(
        "Broker <notices@broker.example>",
        "Your trade confirmations are ready",
        "Sign in to view the securities transactions in your brokerage account.",
      ),
    ).toBe("Brokerage trade confirmations document securities activity");
  });

  it("leaves brokerage notices with unread content to triage", () => {
    expect(
      rule(
        "Broker <notices@broker.example>",
        "Your trade confirmations are ready",
        "Sign in to view the securities transactions in your brokerage account.",
        false,
      ),
    ).toBeNull();
  });

  it.each([
    [
      "USPS <USPSInformeddelivery@email.informeddelivery.usps.com>",
      "Your Daily Digest",
    ],
    ["Venmo <venmo@venmo.com>", "Synthetic Friend paid you $25.00"],
    ["Landscaper <info@landscape.example>", "SOD ESTIMATE #123"],
    [
      '"Office Depot <deals@example.test>" <officedepot@em.officedepot.com>',
      "BOGO",
    ],
  ])("settles %s / %s as unrelated", (from, subject) => {
    expect(rule(from, subject)).toEqual(expect.any(String));
  });

  it.each([
    ["CB2 <cb2@mail.cb2.com>", "Your receipt for order #1 from CB2.", ""],
    [
      "Store <orders@store.example>",
      "Your quote has been converted to order #42",
      "",
    ],
    ["USPS <auto-reply@usps.com>", "USPS Expected Delivery on Monday", ""],
    [
      "Marketplace <payments@market.example>",
      "Refund payout for order #42",
      "",
    ],
    [
      "Landscaper <info@landscape.example>",
      "Re: Estimate #42",
      "<p>Payment&nbsp;<strong>received</strong>. Thank you!</p>",
    ],
    [
      "Broker <notices@broker.example>",
      "Your trade confirmation is ready",
      "Your brokerage account is open. Receipt attached for the software order.",
    ],
    ['"Venmo <venmo@venmo.com>" <orders@store.example>', "Your order", ""],
  ])("leaves %s / %s to the models", (from, subject, body) => {
    expect(rule(from, subject, body)).toBeNull();
  });
});

import type { MailFinancialEventModelOutput } from "@cubby/schemas/mailbox-research";
import type { OrderExportAmount } from "@cubby/schemas/order-export";

import { hasMailForwardingEvidence } from "~/domains/purchase-import/server/policy/mail-owner";
import { senderAddress, senderDomain } from "~/lib/vendor/domains";

import { parseSettlementMinor } from "./settlement-notice-amount";

type NoticeEvidence = {
  sender: string | null;
  subject: string | null;
  bodyText: string | null;
  htmlText: string | null;
  htmlComplete: boolean;
  headers?: Record<string, string>;
};

type ExtractedNotice = {
  status: "ready" | "review";
  kind: "payment" | "refund" | "payout";
  reference: string | null;
  amounts: OrderExportAmount[];
  reason: string | null;
  event?: MailFinancialEventModelOutput;
};

const decimal = String.raw`(?:-?(?:[$\u20ac£¥])?)(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:\.[0-9]+)?`;
const moneyLiteral = String.raw`(?:${decimal} [A-Z]{3}|[A-Z]{3} ${decimal})`;

function collect(text: string, pattern: RegExp) {
  return [
    ...new Set(
      [...text.matchAll(pattern)].flatMap((match) =>
        match[1] ? [match[1]] : [],
      ),
    ),
  ];
}

function noticeAmount(
  label: string,
  literal: string,
): OrderExportAmount | null {
  const [first, second, extra] = literal.split(" ");
  if (!first || !second || extra !== undefined) return null;
  const [currency, value] = /^[A-Z]{3}$/u.test(first)
    ? [first, second]
    : [second, first];
  if (!/^[A-Z]{3}$/u.test(currency)) return null;
  const symbol = /^(?:-)?([$€£¥])/u.exec(value)?.[1];
  if (
    symbol &&
    (symbol === "$"
      ? !["USD", "CAD", "AUD", "NZD", "SGD", "HKD"].includes(currency)
      : symbol === "€"
        ? currency !== "EUR"
        : symbol === "£"
          ? currency !== "GBP"
          : !["JPY", "CNY"].includes(currency))
  )
    return null;
  const minor = parseSettlementMinor(
    symbol ? value.replace(symbol, "") : value,
    currency,
  );
  return minor === null ? null : { label, minor, currency };
}

function readLabeledAmounts(text: string, label: string) {
  return collect(
    text,
    new RegExp(
      String.raw`(?:^|\n)[ ]*${label}(?:[ ]*:[ ]*|[ ]+(?=[-0-9$\u20ac£¥]|[A-Z]{3}[ ]+[-0-9$\u20ac£¥]))([^\n]+)`,
      "giu",
    ),
  ).map((literal) => literal.trim());
}

/** Deterministic templates read exact labeled values. The retained-mail producer
 * continues to own recipient attribution and literal verification. */
export function parseSettlementNotice(
  input: NoticeEvidence,
): ExtractedNotice | null {
  const address = input.sender ? senderAddress(input.sender) : null;
  const domain = address ? senderDomain(address) : null;
  const subject = input.subject?.trim() ?? "";
  const paypal = domain === "paypal.com";
  const payout =
    domain === "ebay.com" &&
    /^(?:your (?:ebay )?payout (?:is on its way|was sent|has been sent)|payout (?:sent|initiated))(?:\b.*)?$/iu.test(
      subject,
    );
  const incoming =
    paypal && /^you(?: have|'ve)? received a payment from .+$/iu.test(subject);
  const payment =
    paypal &&
    /^(?:receipt for your payment to .+|you sent a payment(?: to .+)?)\.?$/iu.test(
      subject,
    );
  const refund =
    paypal &&
    /^(?:you received a refund(?: from .+)?|.+ has issued a refund)\.?$/iu.test(
      subject,
    );
  if (!payout && !payment && !incoming && !refund) return null;

  // Treat equivalent plain and HTML alternatives as one notice while still
  // detecting disagreeing amounts or transaction IDs across representations.
  const text = [input.bodyText, input.htmlText]
    .filter(Boolean)
    .join("\n")
    .replace(/\r\n?/gu, "\n")
    .replace(/[\t\u00a0 ]+/gu, " ");
  const references = payout
    ? collect(
        text,
        /(?:^|\n)\s*Payout ID\s*:\s*([A-Za-z0-9_-]+)(?=\s*(?:\n|$))/giu,
      )
    : collect(
        text,
        new RegExp(
          String.raw`(?:^|\n)\s*${refund ? "Refund Transaction ID" : "Transaction ID"}\s*:\s*([A-Z0-9]{17})(?=\s*(?:\n|$))`,
          "giu",
        ),
      );
  const reference = references.length === 1 ? references[0]! : null;
  const kind = payout ? "payout" : refund ? "refund" : "payment";
  const labels = [
    "Payment",
    "Total",
    "Amount",
    "Payout amount",
    "Net amount",
    "Gross amount",
    "Fee",
    "Fees",
    "Payout fee",
    "Refund amount",
  ];
  const components = labels.flatMap((label) =>
    readLabeledAmounts(text, label).map((literal) => ({
      label,
      literal,
      amount: noticeAmount(label, literal),
    })),
  );
  const totals =
    payout || refund
      ? components
          .filter(({ label }) =>
            payout
              ? label === "Payout amount" || label === "Net amount"
              : label === "Refund amount",
          )
          .map(({ literal }) => literal)
      : collect(
          text,
          new RegExp(
            String.raw`\b${incoming ? "You received a payment" : "You sent a payment"} of (${moneyLiteral}) ${incoming ? "from" : "to"} [^\n]`,
            "giu",
          ),
        );
  const distinctTotals = [...new Set(totals)];
  const primary = payout
    ? "Payout amount"
    : refund
      ? "Refund amount"
      : "Payment";
  const totalLiteral = distinctTotals.length === 1 ? distinctTotals[0]! : null;
  const total = totalLiteral ? noticeAmount(primary, totalLiteral) : null;
  const lines = components.flatMap(({ amount }) => (amount ? [amount] : []));
  if (
    total &&
    !lines.some(
      (line) =>
        line.label === total.label &&
        line.minor === total.minor &&
        line.currency === total.currency,
    )
  )
    lines.push(total);
  const hold = (reason: string): ExtractedNotice => ({
    status: "review",
    kind,
    reference,
    amounts: lines,
    reason,
  });
  if (
    !input.htmlComplete ||
    hasMailForwardingEvidence({ ...input, headers: input.headers ?? {} }) ||
    /(?:^|\n)\s*(?:>{1,}|-+\s*Forwarded message\s*-+|Begin forwarded message:)/iu.test(
      text,
    )
  )
    return hold("Review the complete, original settlement notice.");
  if (!reference || !lines.length)
    return hold(
      "The notice lacks a unique event ID or an explicit amount and currency.",
    );
  if (!total || !totalLiteral || total.minor <= 0)
    return hold("The notice has no unique confirmed settlement total.");
  const totalLabels = payout
    ? ["Payout amount", "Net amount", "Total", "Amount", "Gross amount"]
    : refund
      ? ["Refund amount", "Total", "Amount"]
      : ["Payment", "Total", "Amount"];
  if (
    components.some(({ amount }) => !amount) ||
    !lines.every(
      ({ label, minor, currency }) =>
        currency === total.currency &&
        (totalLabels.includes(label) ? minor === total.minor : minor === 0),
    ) ||
    /\b(?:exchange rate|currency conversion|funding sources used)\b/iu.test(
      text,
    )
  )
    return hold(
      "The notice has fees, conversion, multiple components or conflicting totals. Review the evidence.",
    );
  if (total.currency !== "USD")
    return hold("Foreign currency requires settlement review.");
  const dates = collect(
    text,
    /^\s*(?:Transaction date|Date):\s*(\d{4}-\d{2}-\d{2})\s*$/gimu,
  );
  if (dates.length > 1)
    return hold("The notice shows conflicting transaction dates.");
  return {
    status: "ready",
    kind,
    reference,
    amounts: lines,
    reason: null,
    event: {
      kind: refund
        ? "refund"
        : payout || incoming
          ? "incoming_payment"
          : "purchase_payment",
      confidence: "high",
      amountText: totalLiteral,
      currency: total.currency,
      providerEventId: reference,
      occurredOn: dates[0] ?? null,
      sourceAccountLabel: null,
      counterpartyLabel: null,
    },
  };
}

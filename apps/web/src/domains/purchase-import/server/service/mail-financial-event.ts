/**
 * Producer of the mail financial event port: declared inference on one exact
 * retained original, then host verification that every reported value is
 * copied from it. Forwarded or otherwise unattributed evidence never prepares
 * an event; the finance writer owns booking and convergence.
 */
import type { ActorContext } from "@cubby/schemas/context";
import {
  financialMailEvent,
  type FinancialMailEvent,
} from "@cubby/schemas/financial-mail-event";
import type { EmailId } from "@cubby/schemas/identifiers";
import type { MailFinancialEventModelOutput } from "@cubby/schemas/mailbox-research";
// oxlint-disable-next-line cubby/no-inline-display-format -- weekday verification and wire output
import { format, isValid, parse } from "date-fns";

import { parseSettlementNotice } from "~/domains/message-intake/server/policy/settlement-notice";
import { readMailOwnerEvidence } from "~/domains/purchase-import/server/repo/mail-owner";
import {
  missingMailFinancialLiteral,
  mintPreparedMailFinancialEvent,
  readMailFinancialSource,
  type PreparedMailFinancialEvent,
} from "~/domains/purchase-money/server/repo/mail-financial-event";
import { currencyMinorDigits } from "~/lib/number-format";
import type { DecisionPort } from "~/server/ai/decision-model";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import type { AiChatRequest } from "~/server/ai/policy/feature-identity";
import { MAIL_FINANCIAL_EVENT_FEATURE } from "~/server/ai/policy/features";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { AiRunContext } from "~/server/ai/usage";
import type { Database } from "~/server/db";

import {
  describeMailAttribution,
  judgeMailAttributions,
  mailJudgmentEvidence,
} from "./mail-source-judgment";

export type MailFinancialEventPorts = {
  decide?: DecisionPort;
  extract?: (
    request: AiChatRequest,
    usage: AiRunContext,
  ) => Promise<MailFinancialEventModelOutput>;
};

/**
 * Minor units from a copied amount. Grouping and decimal marks are read both
 * ways; a literal whose two readings differ leaves the event unverified.
 */
function literalAmountMinor(text: string, currency: string) {
  const digits = currencyMinorDigits(currency);
  const numbers = text.match(/\d[\d.,\s]*\d|\d/gu) ?? [];
  if (numbers.length !== 1 || !numbers[0]) return null;
  const number = numbers[0].replace(/\s/gu, "");
  const values = new Set<number>();
  for (const [group, decimal] of [
    [",", "."],
    [".", ","],
  ] as const) {
    const [whole = "", fraction = "", extra] = number.split(decimal);
    if (extra !== undefined || fraction.length > digits) continue;
    const grouped = whole.split(group);
    if (
      grouped.length > 1 &&
      !grouped.every((part, index) =>
        index === 0 ? /^\d{1,3}$/u.test(part) : /^\d{3}$/u.test(part),
      )
    )
      continue;
    values.add(
      Number(grouped.join("")) * 10 ** digits +
        Number(fraction.padEnd(digits, "0") || 0),
    );
  }
  const [minor] = values;
  return values.size === 1 && minor && Number.isSafeInteger(minor)
    ? minor
    : null;
}

const isoDate = (text: string | null) =>
  text && /^\d{4}-\d{2}-\d{2}$/u.test(text.trim()) ? text.trim() : null;

/** A notice supplies a calendar day, including its year. Never infer it from receipt time. */
function paymentNoticeDate(text: string | null) {
  if (!text || !/\b\d{4}\b/u.test(text)) return null;
  const literal = text.trim();
  const [, weekday, calendarDay] = /^([a-z]+),\s+(.+)$/iu.exec(literal) ?? [];
  for (const pattern of [
    "yyyy-MM-dd",
    "M/d/yyyy",
    "MMMM d, yyyy",
    "MMM d, yyyy",
    "MMMM d yyyy",
    "MMM d yyyy",
    "d MMM yyyy",
    "d MMMM yyyy",
  ]) {
    const day = parse(calendarDay ?? literal, pattern, new Date(2000, 0, 1));
    if (!isValid(day)) continue;
    if (
      weekday &&
      ![format(day, "EEE"), format(day, "EEEE")].some(
        (name) => name.toLowerCase() === weekday.toLowerCase(),
      )
    )
      return null;
    return format(day, "yyyy-MM-dd");
  }
  return null;
}

/** Outside the booking transaction: declared decisions, then literal verification. */
export async function prepareMailFinancialEvent(
  db: Database,
  input: { emailId: EmailId; dryRun?: boolean },
  actor: ActorContext,
  ports: MailFinancialEventPorts = {},
): Promise<
  | { status: "verified"; preparation: PreparedMailFinancialEvent }
  | { status: "unverified"; reason: string }
> {
  const source = await readMailFinancialSource(db, input.emailId, actor);
  if (!source)
    return {
      status: "unverified",
      reason: "The Email is not a retained, related original of this member.",
    };
  const { mail } = source;
  const paymentNotice = !actor.runId && Boolean(actor.agentId || input.dryRun);
  const usage: AiRunContext = {
    ...(paymentNotice && { funding: "included" as const }),
    ...(input.dryRun ? { applicationCache: false } : { db }),
    ...aiCallOwner(actor),
    operation: "mail-financial-event",
  };
  const [attribution] = await judgeMailAttributions(
    [mail],
    await readMailOwnerEvidence(db, {
      ledgerPartyId: mail.ledgerPartyId,
      mailboxIds: [mail.mailboxId],
      readOnly: input.dryRun,
    }),
    usage,
    ports.decide,
  );
  if (attribution?.label !== "recipient")
    return {
      status: "unverified",
      reason: `The Email's transaction is not attributed to its recipient (${attribution ? describeMailAttribution(attribution) : "uncertain"}); a forwarded copy alone never proves ownership.`,
    };
  const evidence = mailJudgmentEvidence(mail);
  const notice = parseSettlementNotice(evidence);
  if (notice?.status === "review")
    return {
      status: "unverified",
      reason: notice.reason ?? "Review the settlement notice.",
    };
  let output = notice?.event;
  if (!output) {
    const request = MAIL_FINANCIAL_EVENT_FEATURE.request(
      JSON.stringify(evidence),
      paymentNotice,
    );
    output = ports.extract
      ? await ports.extract(request, usage)
      : await runStructuredFeature(
          MAIL_FINANCIAL_EVENT_FEATURE,
          request,
          usage,
        );
  }
  if (output.kind === "none" || output.confidence !== "high")
    return {
      status: "unverified",
      reason: "The Email does not confidently confirm one financial event.",
    };
  const isPayment = output.kind === "card_repayment";
  const copied = [
    output.amountText,
    output.providerEventId,
    isPayment ? null : output.sourceAccountLabel,
    output.counterpartyLabel,
    output.occurredOn,
  ].filter((value): value is string => value !== null);
  const missing = missingMailFinancialLiteral(
    mail,
    copied,
    isPayment,
    isPayment ? output.sourceAccountLabel : null,
  );
  if (missing !== undefined)
    return {
      status: "unverified",
      reason: `A reported value is not in the original: ${missing}`,
    };
  const minor =
    output.amountText && output.currency
      ? literalAmountMinor(output.amountText, output.currency)
      : null;
  if (!minor || !output.currency)
    return {
      status: "unverified",
      reason: "The Email's amount or currency is missing or ambiguous.",
    };
  const event: FinancialMailEvent = financialMailEvent.parse({
    kind: output.kind,
    amount: { minor, currency: output.currency },
    sourceAccountLabel: output.sourceAccountLabel?.trim() || null,
    providerEventId: output.providerEventId?.trim() || null,
    occurredOn: isPayment
      ? paymentNoticeDate(output.occurredOn)
      : isoDate(output.occurredOn),
    counterpartyLabel: output.counterpartyLabel?.trim() || null,
  });
  return {
    status: "verified",
    preparation: mintPreparedMailFinancialEvent({
      event,
      paymentNotice: isPayment,
      emailId: input.emailId,
      checksum: mail.rawChecksum,
      literals: copied,
    }),
  };
}

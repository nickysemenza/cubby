/**
 * The exact sender/domain searches automatic discovery runs for a known Vendor.
 * Verified receipt senders and the Vendor's website domain seed them; a Vendor
 * name never does, so discovery never widens into free-text or all-history
 * search. Only a member's request adds the name, and only at generic senders.
 * A domain is a discovery hint: classification still decides each message and
 * attribution still gates its import.
 */
import type { VendorId } from "@cubby/schemas/identifiers";
import type { ControlledMailImportInput } from "@cubby/schemas/mail-coverage-control";
import type { MailboxScopedQuery } from "@cubby/schemas/mailbox-research";
import { GENERIC_SENDER_ADDRESSES } from "@cubby/schemas/vendor-import-fields";

import { householdDateTime, shiftPlainDate } from "~/lib/household-date";

/** Gmail system labels excluded from purchase-mail sync (keep incoming INBOX forwards). */
export const EXCLUDED_GMAIL_LABELS: ReadonlySet<string> = new Set([
  "SPAM",
  "TRASH",
  "SENT",
  "DRAFT",
]);

/** Outbound/draft Gmail labels skipped outright at sync without creating junk Email rows. */
const SENT_OR_DRAFT_GMAIL_LABELS = new Set(["SENT", "DRAFT"]);

export function hasExcludedGmailLabel(
  labelIds: readonly string[] | null | undefined,
): boolean {
  return Boolean(labelIds?.some((label) => EXCLUDED_GMAIL_LABELS.has(label)));
}

export function isSentOrDraftGmailLabel(
  labelIds: readonly string[] | null | undefined,
): boolean {
  return Boolean(
    labelIds?.some((label) => SENT_OR_DRAFT_GMAIL_LABELS.has(label)),
  );
}

/** Candidate retrieval never includes Spam, Trash, Sent, or Drafts (incoming INBOX forwards stay eligible). */
export function eligibleMailSearchQuery(query: string): string {
  const exclusions = "-in:spam -in:trash -in:sent -in:drafts";
  return query ? `(${query}) ${exclusions}` : exclusions;
}

/** Preview and import use the same inclusive household days, including DST. */
export function mailSearchDateRange(
  query: string,
  range: Pick<ControlledMailImportInput, "from" | "to">,
): string {
  if (!range.from && !range.to) return query;
  return [
    `(${query})`,
    range.from
      ? `after:${Math.floor(householdDateTime(range.from).getTime() / 1000) - 1}`
      : null,
    range.to
      ? `before:${Math.floor(householdDateTime(shiftPlainDate(range.to, 1)).getTime() / 1000)}`
      : null,
  ]
    .filter(Boolean)
    .join(" ");
}

// Gmail operators, quotes or spaces in a stored sender would widen `from:`.
const LITERAL_SENDER =
  /^(?:[a-z0-9._%+-]+@)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/u;

/**
 * Why a supporting expression could escape the host's parenthesized Vendor
 * scope, or null when it is closed.
 */
export function openMailSearchDefect(query: string): string | null {
  if (query.includes("\\")) return "it contains a backslash";
  if (/^(?:OR|AND)\b|\b(?:OR|AND)$/iu.test(query.trim()))
    return "it starts or ends with OR/AND";
  let quoted = false;
  const groups: string[] = [];
  for (const character of query) {
    if (character === '"') quoted = !quoted;
    else if (!quoted) {
      if (character === "(" || character === "{") groups.push(character);
      else if (
        (character === ")" && groups.pop() !== "(") ||
        (character === "}" && groups.pop() !== "{")
      )
        return `it closes an unopened or mismatched ${character}`;
    }
  }
  if (quoted) return 'it leaves a " quote open';
  if (groups.length > 0) return `it leaves ${groups.join("")} open`;
  return null;
}

/** One literal sender or website-domain query per verified term. */
export function vendorMailQueries(
  vendorId: VendorId,
  terms: readonly string[],
): MailboxScopedQuery[] {
  return terms
    .filter((term) => LITERAL_SENDER.test(term))
    .map((term) => ({
      // Platform mail can name the seller's domain in links while using a
      // shared sender. A literal domain searches that evidence too.
      key: `vendor:${vendorId}:${term.includes("@") ? "from" : "domain"}:${term}`,
      query: term.includes("@") ? `from:${term}` : `"${term}"`,
    }));
}

/**
 * Generic senders write for many shops, so this search also requires the
 * Vendor's name or alias. Only a member's request for the Vendor runs it:
 * automatic discovery would add one search per Vendor to every mailbox.
 */
export function genericSenderMailQueries(vendor: {
  id: VendorId;
  name: string;
  aliases: readonly string[];
}): MailboxScopedQuery[] {
  const names = [
    ...new Set(
      [vendor.name, ...vendor.aliases].map((name) =>
        name.replace(/["\\\s]+/gu, " ").trim(),
      ),
    ),
    // Gmail ignores punctuation, so a phrase without words would match all mail.
  ].filter((name) => (name.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 3);
  if (names.length === 0) return [];
  const senders = [...GENERIC_SENDER_ADDRESSES].map(
    (address) => `from:${address}`,
  );
  return [
    {
      key: `vendor:${vendor.id}:generic-senders`,
      query: `{${senders.join(" ")}} {${names.map((name) => `"${name}"`).join(" ")}}`,
    },
  ];
}

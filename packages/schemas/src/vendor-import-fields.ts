import { z } from "zod";

export const vendorOrderEvidence = z.enum([
  "online_account",
  "receipt_only",
  "not_expected",
]);

/** Business Vendors are companies and merchants; individual Vendors are people paid commercially. */
export const vendorKind = z.enum(["business", "individual"]);

export const vendorAgentHints = z.object({
  ordersListUrl: z.url().nullable().default(null),
  pagination: z.string().max(1_000).nullable().default(null),
  orderLinkPattern: z.string().max(1_000).nullable().default(null),
  trackingUrlTemplate: z.string().max(1_000).nullable().default(null),
  notes: z.array(z.string().max(1_000)).max(50).default([]),
});

export const vendorDomainList = z
  .array(
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])$/u,
      )
      .meta({ mockValue: "example.com" }),
  )
  .max(50);

export const vendorEmailSender = z
  .string()
  .trim()
  .toLowerCase()
  .check(z.email());

export const vendorEmailSenderList = z.array(vendorEmailSender).max(50);

const ADDRESS_PART = String.raw`[^ \t\r\n<>()",;:@]+`;
const ADDRESS = `${ADDRESS_PART}@${ADDRESS_PART}`;
const SPACE = String.raw`[ \t\r\n]`;
const QUOTED_NAME = String.raw`"(?:[^"\\\r\n]|\\[^\r\n])*"`;
const COMMENT = String.raw`\((?:[^()\\\r\n]|\\[^\r\n])*\)`;
const DISPLAY_NAME = String.raw`(?:[^<>()"\\,;:@]|${QUOTED_NAME}|${COMMENT})*`;
// A historical display-name form puts a literal bracketed address before the mailbox.
const LEGACY_NAME = `${SPACE}*<${ADDRESS}>${SPACE}+`;
/**
 * A bare mailbox or one angle-bracket mailbox after a display name.
 * Both branches share one capture for PostgreSQL's substring().
 */
export const SENDER_ADDRESS_PATTERN = `^(?:(?:${DISPLAY_NAME}|${LEGACY_NAME})<(?=[^<>]*>${SPACE}*$)|(?=[^<>]*$))${SPACE}*(${ADDRESS})${SPACE}*>?${SPACE}*$`;

/** SQL around the sender column; `Email_sender_address_idx` holds this text. */
export const SENDER_ADDRESS_SQL = [
  "lower(substring(",
  ` from '${SENDER_ADDRESS_PATTERN}'))`,
] as const;

/** Exact broadcast endpoints, not domain exclusions. */
export const GENERIC_SENDER_ADDRESSES: ReadonlySet<string> = new Set([
  "no-reply@squarespace.info",
  "noreply@order.online",
  "service@paypal.com",
]);

export const vendorEmailSenderAssignments = vendorEmailSenderList.refine(
  (addresses) =>
    addresses.every((address) => !GENERIC_SENDER_ADDRESSES.has(address)),
  "Known generic addresses serve multiple sellers and cannot identify one Vendor.",
);

/** Intent only; supporting source evidence stays on the original Email/Purchase links. */
export const vendorEmailSenderPolicies = z.record(
  z.email(),
  z.enum(["learned", "confirmed", "excluded"]),
);

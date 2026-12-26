import { z } from "zod";

export const vendorOrderEvidence = z.enum([
  "online_account",
  "receipt_only",
  "not_expected",
]);

/** Business Vendors are companies and merchants; individual Vendors are people paid commercially. */
export const vendorKind = z.enum(["business", "individual"]);
export type VendorKind = z.infer<typeof vendorKind>;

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

export const vendorEmailSenderList = z
  .array(z.email().trim().toLowerCase())
  .max(50);

const ADDRESS_PART = String.raw`[^ \t\r\n<>()",;:@]+`;
/**
 * The one address a From header names, captured: inside the angle brackets that
 * end it, or the whole header when it has none. A display name, comment or
 * second address never matches. JavaScript and PostgreSQL read it alike.
 */
export const SENDER_ADDRESS_PATTERN = String.raw`(?:<(?=[^<>]*>[ \t\r\n]*$)|^(?=[^<>]*$))[ \t\r\n]*(${ADDRESS_PART}@${ADDRESS_PART})[ \t\r\n]*>?[ \t\r\n]*$`;

/** SQL around the sender column; `Email_sender_address_idx` holds this text. */
export const SENDER_ADDRESS_SQL = [
  "lower(substring(",
  ` from '${SENDER_ADDRESS_PATTERN}'))`,
] as const;

/** Exact broadcast endpoints, not domain exclusions. */
export const GENERIC_SENDER_ADDRESSES: ReadonlySet<string> = new Set([
  "no-reply@order.online",
  "no-reply@toasttab.com",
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

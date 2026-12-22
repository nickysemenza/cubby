import { z } from "zod";

import { ledgerPartyShortcode } from "./identifier-fields";
import { shipmentEventKind } from "./shipment-evidence";

/**
 * Message intake: one forwarded text (SMS/RCS today) routed to a domain
 * handler. The iPhone filters on-device first; the server repeats the safety
 * guard before anything is stored.
 */
const messageIntakeChannel = z.enum(["sms"]);
export type MessageIntakeChannel = z.infer<typeof messageIntakeChannel>;

const messageIntakeHint = z
  .enum(["auto", "shipment", "receipt"])
  .describe(
    "Which domain handler to try. `auto` lets Cubby decide from the message itself.",
  );

const messageIntakeStatus = z.enum([
  "queued",
  "recorded",
  "duplicate",
  "unmatched",
  "ignored",
  "failed",
]);
export type MessageIntakeStatus = z.infer<typeof messageIntakeStatus>;

const messageIntakeDomain = z.enum(["shipment", "receipt"]);
export type MessageIntakeDomain = z.infer<typeof messageIntakeDomain>;

const messageIntakeParserStage = z.enum([
  "deterministic",
  "llm",
  "receipt_fetch",
]);
export type MessageIntakeParserStage = z.infer<typeof messageIntakeParserStage>;

/** A record a message wrote or names as a candidate. */
const messageIntakeEntityRef = z.object({
  entity: z.enum(["shipment", "purchase", "meal", "vendor"]),
  id: z.string().min(1).max(64),
});
export type MessageIntakeEntityRef = z.infer<typeof messageIntakeEntityRef>;

const MESSAGE_INTAKE_MAX_CONTENT = 4_000;

export const ingestMessageInput = z.strictObject({
  channel: messageIntakeChannel.default("sms"),
  sender: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .describe(
      "The sender as the phone reports it: a shortcode, an RBM handle, a phone number or a contact name.",
    ),
  content: z
    .string()
    .min(1)
    .max(MESSAGE_INTAKE_MAX_CONTENT)
    .refine((value) => value.trim().length > 0, "Message must not be blank.")
    .describe("The message body exactly as received."),
  receivedAt: z.iso
    .datetime({ offset: true })
    .describe(
      "When the phone received the message, stamped once at the first attempt so retries keep it.",
    ),
  hint: messageIntakeHint.default("auto"),
  dryRun: z
    .boolean()
    .default(false)
    .describe(
      "Parse and classify only: no record, receipt or queued work is written.",
    ),
});
export type IngestMessageInput = z.infer<typeof ingestMessageInput>;

export const ingestMessageOut = z.object({
  status: messageIntakeStatus,
  domain: messageIntakeDomain.nullable(),
  parserStage: messageIntakeParserStage.nullable(),
  /** Null for a dry run, which stores nothing. */
  receiptId: z.uuid().nullable(),
  summary: z.string(),
  entityRefs: z.array(messageIntakeEntityRef),
  /** Records the message could belong to when Cubby would not guess (`unmatched`). */
  candidates: z.array(messageIntakeEntityRef),
  dryRun: z.boolean(),
  /** What a dry run would have written, as readable text. */
  preview: z.string().nullable(),
});
export type IngestMessageOut = z.infer<typeof ingestMessageOut>;

const messageIntakeCue = z.object({
  domain: messageIntakeDomain,
  label: z.string(),
  /** A case-insensitive regular expression in the common ICU/ECMAScript subset. */
  pattern: z.string(),
});

/**
 * Server-managed positive cues the phone caches, so a new message domain needs
 * no app release. The OTP deny-list is repeated here for reference only: the
 * phone's own hard-coded list always applies and cannot be relaxed.
 */
export const messageIntakeRulesOut = z.object({
  version: z.int().nonnegative(),
  cues: z.array(messageIntakeCue),
  otpDenyPatterns: z.array(z.string()),
  otpAllowPatterns: z.array(z.string()),
  /** Senders at most this long, without spaces, are automated shortcodes. */
  automatedSenderMaxLength: z.int().positive(),
});
export type MessageIntakeRulesOut = z.infer<typeof messageIntakeRulesOut>;

export const messageIntakeRulesInput = z.strictObject({});

export const retryMessageIntakeInput = z.strictObject({
  receiptId: z.uuid(),
});

export const retryMessageIntakeOut = z.object({
  receiptId: z.uuid(),
  status: messageIntakeStatus,
});
export type RetryMessageIntakeOut = z.infer<typeof retryMessageIntakeOut>;

const count = z.int().nonnegative();
const messageIntakeCounts = z.object({
  total: count,
  queued: count,
  recorded: count,
  duplicate: count,
  unmatched: count,
  ignored: count,
  failed: count,
});
export type MessageIntakeCounts = z.infer<typeof messageIntakeCounts>;

const messageIntakeReceiptView = z.object({
  receiptId: z.uuid(),
  ledgerPartyId: ledgerPartyShortcode.nullable(),
  channel: messageIntakeChannel,
  sender: z.string(),
  receivedAt: z.iso.datetime(),
  status: messageIntakeStatus,
  domain: messageIntakeDomain.nullable(),
  parserStage: messageIntakeParserStage.nullable(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  entityRefs: z.array(messageIntakeEntityRef),
  /** Kept only for unmatched or failed domain texts, so a member can see what missed. */
  retainedSnippet: z.string().nullable(),
  completedAt: z.iso.datetime().nullable(),
});
export type MessageIntakeReceiptView = z.infer<typeof messageIntakeReceiptView>;

const emptyCounts = {
  total: 0,
  queued: 0,
  recorded: 0,
  duplicate: 0,
  unmatched: 0,
  ignored: 0,
  failed: 0,
};

export const messageIntakeTimeline = z
  .object({
    last7Days: messageIntakeCounts,
    last30Days: messageIntakeCounts,
    recent: z.array(messageIntakeReceiptView),
  })
  .default({ last7Days: emptyCounts, last30Days: emptyCounts, recent: [] });
export type MessageIntakeTimeline = z.infer<typeof messageIntakeTimeline>;

const nullableText = (max: number) =>
  z.string().trim().min(1).max(max).nullable();

/** The fast-tier model's reading of a carrier text no deterministic parser knew. */
export const smsShipmentExtraction = z.object({
  isShipmentNotice: z
    .boolean()
    .describe("True only for a parcel delivery or shipping status message."),
  carrierName: nullableText(100),
  trackingNumber: nullableText(60).describe(
    "Copied exactly as printed in the message, else null.",
  ),
  orderId: nullableText(100).describe(
    "Copied exactly as printed in the message, else null.",
  ),
  trackingUrl: nullableText(500).describe(
    "A link copied exactly as printed in the message, else null.",
  ),
  vendorName: nullableText(200).describe(
    "The seller the package is from, as printed, else null.",
  ),
  status: shipmentEventKind,
  statusText: z
    .string()
    .trim()
    .max(500)
    .describe(
      "The status sentence copied from the message; empty when it states none.",
    ),
  eventDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .describe(
      "YYYY-MM-DD only when the message states or clearly implies the day.",
    ),
  eventTime: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .nullable()
    .describe("24-hour HH:mm local time when printed."),
  isEstimate: z
    .boolean()
    .describe("True for forecast wording such as 'arriving' or 'expected'."),
});
export type SmsShipmentExtraction = z.infer<typeof smsShipmentExtraction>;

const toastDiningOption = z.enum(["dine_in", "takeout", "delivery", "unknown"]);
export type ToastDiningOption = z.infer<typeof toastDiningOption>;

const receiptAmount = z.number().finite();

/** A Toast digital receipt page read into money lines. */
export const toastReceiptExtraction = z.object({
  restaurantName: z.string().trim().min(1).max(200),
  streetAddress: nullableText(300),
  orderDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  orderTime: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .nullable()
    .describe("24-hour HH:mm local time printed on the receipt."),
  checkNumber: nullableText(50),
  diningOption: toastDiningOption,
  lines: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(300),
        amount: receiptAmount,
        quantity: z.number().positive().finite().nullable(),
      }),
    )
    .max(200),
  tax: receiptAmount.nullable(),
  tip: receiptAmount.nullable(),
  fees: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(200),
        amount: receiptAmount,
      }),
    )
    .max(20),
  discounts: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(200),
        amount: receiptAmount.describe("The discount as a positive amount."),
      }),
    )
    .max(20),
  grandTotal: receiptAmount.nullable(),
  payments: z
    .array(
      z.object({
        amount: receiptAmount,
        cardLastFour: z
          .string()
          .regex(/^\d{4}$/)
          .nullable(),
      }),
    )
    .max(10),
  cardSlip: z
    .object({
      amount: receiptAmount.describe("The slip's Amount, before its tip."),
      tip: receiptAmount.describe("The tip written on the slip."),
      total: receiptAmount.describe("The slip's Total: what the card paid."),
    })
    .nullable()
    .describe(
      "The card slip printed below the bill (Amount, + Tip, = Total), when the tip was added on the card rather than in the bill. Its Amount is below the bill's total when the check was split.",
    ),
});
export type ToastReceiptExtraction = z.infer<typeof toastReceiptExtraction>;

/**
 * Delivery codes a carrier or locker prints for the household to use. They are
 * removed before the verification-code test so "Your pickup code is 4821" is
 * still a delivery text.
 */
export const DELIVERY_CODE_PATTERNS = [
  String.raw`\b(?:locker|pickup|pick-up|pick up|access|gate|door|delivery|parcel|package|lobby|building)\s+(?:code|pin)\b`,
];

/**
 * Authentication and verification wording. These texts never leave the phone,
 * and the server drops them again before anything is stored.
 */
export const OTP_DENY_PATTERNS = [
  String.raw`\b(?:verification|verify|authentication|auth|security|login|log-in|log in|sign-in|sign in|signin|confirmation|activation|validation|one-time|one time|2-step|two-step|two-factor)\s+(?:code|pin|passcode|number)\b`,
  String.raw`\bone[- ]?time\s+pass(?:word|code)\b`,
  String.raw`\b(?:passcode|otp|2fa|mfa|safekey)\b`,
  String.raw`\bG-\d{4,8}\b`,
  String.raw`\b(?:your|the)\s+code\s+(?:is|:)`,
  String.raw`\b(?:do not|don't|dont|never)\s+share\s+(?:this|the|your|it)\b`,
];

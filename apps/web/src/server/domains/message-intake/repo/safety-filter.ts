import type {
  MessageIntakeDomain,
  MessageIntakeRulesOut,
} from "@cubby/schemas/message-intake";

import { trackingNumbersInText } from "./sms-shipment-parser";

/**
 * Delivery codes a carrier or locker prints for the household to use. They are
 * removed before the verification-code test so "Your pickup code is 4821" is
 * still a delivery text.
 */
const DELIVERY_CODE_PATTERNS = [
  String.raw`\b(?:locker|pickup|pick-up|pick up|access|gate|door|delivery|parcel|package|lobby|building)\s+(?:code|pin)\b`,
];

/**
 * Authentication and verification wording. These texts never leave the phone,
 * and the server drops them again before anything is stored.
 */
const OTP_DENY_PATTERNS = [
  String.raw`\b(?:verification|verify|authentication|auth|security|login|log-in|log in|sign-in|sign in|signin|confirmation|activation|validation|one-time|one time|2-step|two-step|two-factor)\s+(?:code|pin|passcode|number)\b`,
  String.raw`\bone[- ]?time\s+pass(?:word|code)\b`,
  String.raw`\b(?:passcode|otp|2fa|mfa|safekey)\b`,
  String.raw`\bG-\d{4,8}\b`,
  String.raw`\b(?:your|the)\s+code\s+(?:is|:)`,
  String.raw`\b(?:do not|don't|dont|never)\s+share\s+(?:this|the|your|it)\b`,
];

/** Positive cues: a text matching none of these is ignored without a model call. */
const CUES: MessageIntakeRulesOut["cues"] = [
  {
    domain: "receipt",
    label: "Toast receipt",
    pattern: String.raw`toasttab\.com/receipts/`,
  },
  {
    domain: "shipment",
    label: "Carrier",
    pattern: String.raw`\b(?:UPS|FedEx|USPS|OnTrac|LaserShip|GOFO|Cirro|UniUni|SpeedX|DHL|Veho|Amazon)\b`,
  },
  {
    domain: "shipment",
    label: "Retailer delivery",
    pattern: String.raw`\b(?:Home Depot|Walmart|Target|Costco|Best Buy|Lowe's|Lowes)\b`,
  },
  {
    domain: "shipment",
    label: "Delivery status",
    pattern: String.raw`\b(?:delivered|out for delivery|arriving|in transit|shipped|tracking|package|parcel|delivery)\b`,
  },
];

/** Bump when a cue changes so phones refresh their cached copy. */
const RULES_VERSION = 1;
const AUTOMATED_SENDER_MAX_LENGTH = 8;

const compile = (patterns: readonly string[]) =>
  patterns.map((pattern) => new RegExp(pattern, "iu"));
const DELIVERY_CODES = compile(DELIVERY_CODE_PATTERNS);
const OTP = compile(OTP_DENY_PATTERNS);
const CUE_PATTERNS = CUES.map((cue) => ({
  ...cue,
  regex: new RegExp(cue.pattern, "iu"),
}));

/** The canonical rules the phone caches (`imports.messageIntakeRules`). */
export function messageIntakeRules(): MessageIntakeRulesOut {
  return {
    version: RULES_VERSION,
    cues: CUES,
    otpDenyPatterns: OTP_DENY_PATTERNS,
    otpAllowPatterns: DELIVERY_CODE_PATTERNS,
    automatedSenderMaxLength: AUTOMATED_SENDER_MAX_LENGTH,
  };
}

/** True for an authentication or verification code text; delivery codes stay allowed. */
export function isVerificationCodeText(content: string): boolean {
  let text = content;
  for (const pattern of DELIVERY_CODES)
    text = text.replace(new RegExp(pattern.source, "giu"), " ");
  return OTP.some((pattern) => pattern.test(text));
}

/** Numeric shortcodes (3–8 digits), RBM agents and business URNs are automated senders; people are not. */
export function isAutomatedSender(sender: string): boolean {
  const trimmed = sender.trim();
  if (/@rbm\.goog$/iu.test(trimmed) || /^urn:biz:/iu.test(trimmed)) return true;
  return (
    trimmed.length >= 3 &&
    trimmed.length <= AUTOMATED_SENDER_MAX_LENGTH &&
    /^\d+$/u.test(trimmed)
  );
}

const TOAST_RECEIPT_URL =
  /https:\/\/(?:www\.)?toasttab\.com\/receipts\/[A-Za-z0-9_-]+/iu;

/** The domains whose positive cues a text matches, receipt first. */
function messageCueDomains(content: string): MessageIntakeDomain[] {
  const domains = new Set<MessageIntakeDomain>();
  for (const cue of CUE_PATTERNS)
    if (cue.regex.test(content)) domains.add(cue.domain);
  return (["receipt", "shipment"] as const).filter((domain) =>
    domains.has(domain),
  );
}

/**
 * The cheap server-side gate before a model reads a text: it must talk about
 * a delivery, not merely name a store.
 */
export function hasDeliveryCue(content: string): boolean {
  return /\b(?:deliver(?:ed|y|ing)?|out for delivery|arriv(?:ing|es|ed)|shipped|ships|in transit|on (?:its|the) way|cleared customs|package|parcel|tracking|picked up|label)\b/iu.test(
    content,
  );
}

/**
 * Delivery texts that never name a package: grocery runs, and Amazon's bare
 * "order delivered" with only a short link. Kept out of the unmatched queue.
 */
const UNTRACKABLE_DELIVERY = [
  /\b(?:whole foods|safeway|instacart|amazon fresh|grocery|groceries)\b/iu,
  /^\s*your amazon order has been delivered\b/iu,
];

export type MessageClassification =
  | { kind: "verification_code" }
  | { kind: "receipt" }
  | { kind: "shipment" }
  | { kind: "none" };

/** What a text is, before any parser runs. Verification codes always win. */
export function classifyMessage(
  content: string,
  hint: "auto" | "shipment" | "receipt" = "auto",
): MessageClassification {
  if (isVerificationCodeText(content)) return { kind: "verification_code" };
  if (TOAST_RECEIPT_URL.test(content) && hint !== "shipment")
    return { kind: "receipt" };
  if (hint === "receipt") return { kind: "none" };
  if (
    hint === "auto" &&
    UNTRACKABLE_DELIVERY.some((pattern) => pattern.test(content)) &&
    trackingNumbersInText(content).length === 0
  )
    return { kind: "none" };
  const domains = messageCueDomains(content);
  if (domains.includes("shipment") || hint === "shipment")
    return { kind: "shipment" };
  return { kind: "none" };
}

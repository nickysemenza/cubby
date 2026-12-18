import type { LedgerPartyId, VendorId } from "@cubby/schemas/identifiers";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";

export type WholeOrderCancellationMailInput = {
  targetCount: number;
  targetOrderId: string | null;
  targetVendorId: VendorId;
  targetAccountPartyId: LedgerPartyId | null;
  orderKeys: readonly string[];
  provenVendorId: VendorId | null;
  provenPurchaserPartyId: LedgerPartyId | null;
  subject: string | null;
  text: string;
  truncated?: boolean;
};

export type WholeOrderCancellationMailProof =
  | {
      proved: true;
      normalizedOrderId: string;
      purchaserPartyId: LedgerPartyId;
    }
  | {
      proved: false;
      scope: "partial" | "unproved";
      reason: string;
    };

const normalizeText = (value: string) =>
  value
    .toLowerCase()
    .replaceAll("’", "'")
    .replaceAll("‘", "'")
    .replace(/[ \t]+/gu, " ");

// Any wording indicating only part of an order was cancelled or that other
// items continue to fulfill disqualifies automatic whole-order cancellation.
const PARTIAL_CANCELLATION_PATTERNS: readonly RegExp[] = [
  /\bpartial(?:ly)?\b/u,
  /\bin\s+part\b/u,
  /\bpart\s+of\s+(?:(?:your|this|the)\s+)?order\b/u,
  /\b(?:remaining|other)\s+(?:item|items|product|products|shipment|shipments|package|packages|order)\b/u,
  /\brest\s+of\s+(?:(?:your|this|the)\s+)?order\b/u,
  /\b(?:will\s+still|still)\s+(?:ship|be\s+shipped|be\s+delivered|arrive|process|be\s+processed|be\s+fulfilled|on\s+the\s+way)\b/u,
  /\b\d+\s+of\s+\d+\s+items?\b/u,
  /\bitem\s+cancell?ation\b/u,
  /\bsome\s+(?:of\s+(?:your|the)\s+)?(?:items?|products?|lines?)\b/u,
  /\bone\s+or\s+more\s+(?:items?|products?|lines?)\b/u,
  /\b(?:one|an|a|the|\d+)\s+(?:item|product|line|unit|piece)\b[^.\n]{0,60}\bcancell?ed\b/u,
  /\border(?:\s+#?[a-z0-9_/-]+)?'s\s+(?:[a-z0-9-]+\s+){0,4}(?:item|items|product|products|line|lines|unit|units|shipment|package|portion)\b/u,
  /\bfollowing\s+(?:item|items|product|products|line|lines)\b[^.\n]{0,60}\bcancell?ed\b/u,
  /\b(?:item|items|product|products|line|lines|unit|units|portion)\b[^.\n]{0,60}\b(?:from|in|on|of)\s+(?:(?:your|this|the)\s+)?order\b/u,
  /\b(?:from|in|on)\s+(?:(?:your|this|the)\s+)?order\b[^.\n]{0,80}\bcancell?ed\b/u,
  /\bcancell?ed\b[^.\n]{0,80}\b(?:from|in|on)\s+(?:(?:your|this|the)\s+)?order\b/u,
];

// Plural or multi-order wording makes single-order scope ambiguous.
const MULTI_ORDER_PATTERNS: readonly RegExp[] = [
  /\b(?:your|these|the|following|multiple|both|all)\s+orders\b/u,
  /\borders\s*[:#]/u,
  /\borders\s+#?[a-z0-9][a-z0-9_-]*\d[a-z0-9_-]*\b/u,
  /\borders\b[^.\n]{0,40}\band\b/u,
  /\borders\s+(?:have\s+been|were|are)\s+cancell?ed\b/u,
];

// Requests, denials, failures, negations, conditionals, or pending notices do
// not prove a completed cancellation.
const NON_COMPLETED_CANCELLATION_PATTERNS: readonly RegExp[] = [
  /\b(?:could\s+not|couldn't|cannot|can't|unable\s+to|too\s+late\s+to|failed\s+to|fail(?:ed)?\s+to)\s+(?:be\s+)?cancell?/u,
  /\b(?:failed|unable|couldn't|could\s+not|cannot|can't|too\s+late|unsuccessful|denied|declined|rejected)\b[^.\n]{0,60}\bcancell?/u,
  /\b(?:did\s+not|didn't|do\s+not|don't|cannot|can't|could\s+not|couldn't|will\s+not|won't|not|never)\b[^.\n!?;]{0,40}\bconfirm/u,
  /\b(?:haven't|have\s+not|hasn't|has\s+not|didn't|did\s+not|won't|will\s+not|wasn't|was\s+not|isn't|is\s+not|weren't|were\s+not|never|not)\s+(?:been\s+)?cancell?ed\b/u,
  /\b(?:if|should|when|in\s+case|once|unless|before|until)\b[^.\n!?;]{0,80}\bcancell?(?:ed|ation)\b/u,
  /\bcancell?(?:ed|ation)\b[^.\n!?;]{0,80}\b(?:if|unless|when|in\s+case|should|until)\b/u,
  /\bcancell?ation\s+(?:failed|unsuccessful|denied|declined|rejected|request|requested|pending|attempt|error|issue|problem)\b/u,
  /\b(?:received|submitted|reviewing|processing)\s+(?:your\s+)?cancell?ation\s+request\b/u,
  /\brequest(?:ed|ing)?\s+(?:a\s+|to\s+)?cancell?/u,
  /\bcancell?ation\s+request\b/u,
  /\bpending\s+cancell?ation\b/u,
];

const AFFIRMATIVE_CONFIRM_PREFIX =
  "(?:(?:this\\s+(?:email|message)\\s+(?:is\\s+to\\s+)?|we(?:'re|\\s+are)?\\s+writing\\s+to\\s+|we\\s+)confirm(?:s|ing)?\\s+that\\s+)?";
const CLAUSE_END =
  "(?=$|[\\n.!?;,]|\u0020+(?:and|by|on|at|per|as|for|due|because|today|now|with|without|at\\s+your)\\b)";

// Explicit affirmative completed whole-order cancellation signals where the
// grammatical subject or object is the whole order (no possessive item suffix,
// no negated confirm prefix, no trailing conditional, no bare "order cancellation").
const WHOLE_ORDER_CANCELLATION_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `(?:^|[\\n.!?;]\\s*)${AFFIRMATIVE_CONFIRM_PREFIX}(?:your|this|the|entire|full)\\s+order(?:\\s+#?[a-z0-9_/-]+)?(?!'s\\b)\\s+(?:has\\s+been|was|is)\\s+cancell?ed${CLAUSE_END}`,
    "u",
  ),
  new RegExp(
    `(?:^|[\\n.!?;]\\s*)${AFFIRMATIVE_CONFIRM_PREFIX}order(?:\\s+#?[a-z0-9_/-]+)?(?!'s\\b)\\s+(?:has\\s+been|was|is)\\s+cancell?ed${CLAUSE_END}`,
    "u",
  ),
  /(?:^|[\n.!?;]\s*)order\s+#?[a-z0-9_/-]+(?!'s\b)\s*[:—-]\s*cancell?ed(?=$|[\n.!?;,])/u,
  /(?:^|[\n.!?;]\s*)(?:full\s+)?order\s+cancell?ation\s+(?:confirmation|confirmed|complete|completed)(?=$|[\n.!?;,]|\s+(?:for|of)\s+order\b)/u,
  /(?:^|[\n.!?;]\s*)cancell?ation\s+of\s+(?:your|this|the|entire|full)\s+order(?:\s+#?[a-z0-9_/-]+)?(?!'s\b)\s+(?:is\s+(?:complete|confirmed)|has\s+been\s+(?:completed|confirmed))(?=$|[\n.!?;,])/u,
  new RegExp(
    `(?:^|[\\n.!?;]\\s*)${AFFIRMATIVE_CONFIRM_PREFIX}(?:we(?:'ve|\\s+have)?\\s+)?cancell?ed\\s+(?:your|this|the|entire|full)\\s+order(?:\\s+#?[a-z0-9_/-]+)?(?!'s\\b)${CLAUSE_END}`,
    "u",
  ),
];

const EXPLICIT_ORDER_TOKEN_RE =
  /\borders?\s*(?:#|number\s*|no\.?\s*|id\s*)?[:#]?\s*([a-z0-9][a-z0-9_-]*\d[a-z0-9_-]*)\b/gu;

/**
 * Evaluates whether a linked cancellation Email establishes proved whole-order
 * cancellation: complete (non-truncated) body, one target Purchase, exact
 * unambiguous normalized order ID, sender-proven Vendor, proven purchaser, and
 * affirmative completed whole-order cancellation scope (never partial,
 * multi-order, failed, or request-only).
 */
export function evaluateWholeOrderCancellationMailProof(
  input: WholeOrderCancellationMailInput,
): WholeOrderCancellationMailProof {
  if (input.truncated) {
    return {
      proved: false,
      scope: "unproved",
      reason:
        "Email content was truncated; complete evidence is required for automatic whole-order cancellation.",
    };
  }

  const combined = normalizeText(
    [input.subject ?? "", input.text].filter(Boolean).join("\n"),
  );

  if (PARTIAL_CANCELLATION_PATTERNS.some((pattern) => pattern.test(combined))) {
    return {
      proved: false,
      scope: "partial",
      reason: "Email describes a partial or item-level cancellation.",
    };
  }

  if (MULTI_ORDER_PATTERNS.some((pattern) => pattern.test(combined))) {
    return {
      proved: false,
      scope: "unproved",
      reason: "Email references multiple orders.",
    };
  }

  if (input.targetCount !== 1) {
    return {
      proved: false,
      scope: "unproved",
      reason: "Whole-order cancellation requires exactly one target Purchase.",
    };
  }

  const normalizedTargetOrderId = normalizeOrderKey(input.targetOrderId ?? "");
  if (!normalizedTargetOrderId) {
    return {
      proved: false,
      scope: "unproved",
      reason: "Target Purchase has no order ID.",
    };
  }

  const explicitTokens = [...combined.matchAll(EXPLICIT_ORDER_TOKEN_RE)]
    .map((m) => normalizeOrderKey(m[1] ?? ""))
    .filter(Boolean);
  const normalizedKeys = [
    ...new Set([
      ...input.orderKeys.map(normalizeOrderKey).filter(Boolean),
      ...explicitTokens,
    ]),
  ];
  if (
    normalizedKeys.length !== 1 ||
    normalizedKeys[0] !== normalizedTargetOrderId
  ) {
    return {
      proved: false,
      scope: "unproved",
      reason:
        "Email does not uniquely prove the target Purchase's exact order ID.",
    };
  }

  if (
    input.provenVendorId === null ||
    input.provenVendorId !== input.targetVendorId
  ) {
    return {
      proved: false,
      scope: "unproved",
      reason: "Email sender does not prove the target Purchase's Vendor.",
    };
  }

  if (
    input.provenPurchaserPartyId === null ||
    (input.targetAccountPartyId !== null &&
      input.targetAccountPartyId !== input.provenPurchaserPartyId)
  ) {
    return {
      proved: false,
      scope: "unproved",
      reason: "Email does not prove the target Purchase's purchaser.",
    };
  }

  if (
    NON_COMPLETED_CANCELLATION_PATTERNS.some((pattern) =>
      pattern.test(combined),
    )
  ) {
    return {
      proved: false,
      scope: "unproved",
      reason: "Email does not confirm a completed cancellation.",
    };
  }

  if (
    !WHOLE_ORDER_CANCELLATION_PATTERNS.some((pattern) => pattern.test(combined))
  ) {
    return {
      proved: false,
      scope: "unproved",
      reason: "Email text does not establish whole-order cancellation.",
    };
  }

  return {
    proved: true,
    normalizedOrderId: normalizedTargetOrderId,
    purchaserPartyId: input.provenPurchaserPartyId,
  };
}

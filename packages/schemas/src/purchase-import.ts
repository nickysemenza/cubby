import {
  externalIdSource,
  productIdentityProofTier,
  productIdentityProvenBasis,
} from "./external-id";
import { entityIdSchema } from "./identifier-fields";
import type { RunTargetState } from "./activity-fields";
import {
  DISTINCT_FROM_QUOTE_MAX,
  DISTINCT_FROM_URL_MAX,
  PRODUCT_DECISION_REASON_MAX,
} from "@cubby/schemas/values/client-constants";
import { tradeSchema } from "./task-fields";
import { compact, partition, union } from "es-toolkit";
import { z } from "zod";
import { agentImportRunPurpose } from "./import-run-agent";
import { plainDate } from "./base-entity";

import {
  authenticatedPurchaserEvidence,
  mailAdmissionPath,
  mailEvent,
} from "./mailbox-research";
import {
  importItemOperationId,
  importOperationId,
  importSourceIdentity,
  importSourceKind,
  purchaseImportRunExecution,
  type PurchaseImportRunExecution,
} from "./import-source";
export { importSourceIdentity, importSourceKind } from "./import-source";
import { money, wholeCentAmount } from "./money";
import { cents } from "./values/money";
import {
  shipmentEvidence,
  retainedShipmentEvidence,
} from "./shipment-evidence";
import { shipmentPurpose } from "./shipment-fields";
import { contributionRole } from "./ledger-party-fields";
import { runPurpose, runStatus, runTrigger } from "./run-fields";
import { costTypeSchema } from "./expense-fields";
import { expenseLineKindSchema } from "./expense-line-kind";
import {
  imageShortcode,
  expenseShortcode,
  outingShortcode,
  productShortcode,
  projectShortcode,
  runEntityId,
  runShortcode,
  purchaseShortcode,
  vendorShortcode,
  ledgerPartyShortcode,
  financialTransactionShortcode,
} from "./identifier-fields";

/** The Source of a Distinct-from decision: its url and quoted difference. */
export const distinctFromSource = z.object({
  url: z.url().max(DISTINCT_FROM_URL_MAX),
  quote: z.string().trim().min(1).max(DISTINCT_FROM_QUOTE_MAX),
});
/**
 * A Distinct-from decision (terminology): the line is a different Product from
 * this exact name match, shown by the Source's url and quoted difference.
 */
const distinctFromProduct = <Id extends z.ZodType<string>>(productId: Id) =>
  z.object({ productId, ...distinctFromSource.shape });
/** Bounds the per-line Distinct-from list: commit resolves and records each one. */
const DISTINCT_FROM_MAX = 20;

/** A Distinct-from decision for a new Vendor beside a similar existing one. */
const distinctFromVendor = z.object({
  vendorId: vendorShortcode,
  ...distinctFromSource.shape,
});
export type DistinctFromVendor = z.infer<typeof distinctFromVendor>;

const newProductResolution = z
  .object({
    kind: z.literal("new"),
    distinctFrom: z
      .array(distinctFromProduct(productShortcode.describe("Product")))
      .max(DISTINCT_FROM_MAX)
      .optional(),
  })
  .describe(
    "Create a Product. Only direct members may distinguish exact-name or strong similar candidates with distinctFrom. Delegated Mail must omit distinctFrom and use unresolved if identity is ambiguous.",
  );

export { runPurpose, runStatus, runTrigger } from "./run-fields";
export type RunTrigger = z.infer<typeof runTrigger>;
export type RunPurpose = z.infer<typeof runPurpose>;

export { runTargetState, type RunTargetState } from "./activity-fields";

/**
 * How every client counts a run's targets: done, skipped (the member need not
 * act), blocked (waiting on the member or on evidence), or still to do.
 */
export const RUN_TARGET_BUCKET = {
  pending: "pending",
  prepared: "pending",
  completed: "completed",
  skipped: "skipped",
  unavailable: "skipped",
  unresolved: "blocked",
  needs_evidence: "blocked",
} as const satisfies Record<
  RunTargetState,
  "completed" | "skipped" | "blocked" | "pending"
>;
export function countRunTargets(states: readonly RunTargetState[]) {
  const counts = { total: 0, completed: 0, skipped: 0, blocked: 0, pending: 0 };
  for (const state of states) {
    counts.total += 1;
    counts[RUN_TARGET_BUCKET[state]] += 1;
  }
  return counts;
}

export { runShortcode };
export { purchaseImportRunExecution, type PurchaseImportRunExecution };
const stableImportItemId = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

const LINE_COST_TYPE =
  "The line's accounting role: materials for consumed or installed goods, tools for equipment that outlives the job, services for labor, travel, delivery, taxes, fees, and other non-material charges. Event tickets, airfare and other travel, lodging, rides, labor and prepared food are services.";
const LINE_AMOUNT =
  "The line's printed amount. Null only when the source prints the item without a price, under the `unpriced_itemization` review reason; never zero for an unknown price.";
const LINE_BRAND =
  "The item's marketed brand exactly as the source prints it for this line. Omit (null) when the line names no brand; never invent one or copy the selling retailer's name onto another brand's item.";
const LINE_MODEL =
  "The item's model or style identifier exactly as the source prints it (e.g. a style number). Omit (null) when the source prints none; never derive one from the title's descriptive words.";
export const extractedPurchaseLine = z.object({
  title: z.string().trim().min(1).max(500),
  amount: money.nullable().describe(LINE_AMOUNT),
  lineKind: expenseLineKindSchema.default("principal"),
  costType: costTypeSchema.optional().describe(LINE_COST_TYPE),
  quantity: z.number().positive().finite().optional(),
  productUrl: z.url().optional(),
  imageUrl: z.url().optional(),
  itemNumber: z.string().trim().min(1).max(200).optional(),
  sku: z.string().trim().min(1).max(200).optional(),
  seller: z.string().trim().min(1).max(300).optional(),
  brand: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .describe(LINE_BRAND),
  model: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .describe(LINE_MODEL),
  size: z.string().trim().min(1).max(100).nullable().optional(),
  sizeSystem: z.string().trim().min(1).max(100).nullable().optional(),
  color: z.string().trim().min(1).max(200).nullable().optional(),
  fit: z.string().trim().min(1).max(100).nullable().optional(),
  materialComposition: z.string().trim().min(1).max(500).nullable().optional(),
});
export type ExtractedPurchaseLine = z.infer<typeof extractedPurchaseLine>;

const paymentTenderValues = ["card", "stored_value", "unknown"] as const;
export const paymentTender = z
  .enum(paymentTenderValues)
  .describe(
    "What paid this line: `card` (a card number, with cardLastFour when shown), `stored_value` (gift card, account balance or store credit), or `unknown`. A gift-card line is `stored_value`, never a card with no digits.",
  );
export type PaymentTender = z.infer<typeof paymentTender>;

export const extractedPaymentEvidence = z.object({
  amount: money,
  chargedAt: z.iso.datetime().optional(),
  cardLastFour: z
    .string()
    .regex(/^\d{4}$/)
    .optional(),
  tender: paymentTender.optional(),
  description: z.string().trim().min(1).max(500).optional(),
});
export type ExtractedPaymentEvidence = z.infer<typeof extractedPaymentEvidence>;

/**
 * A completed refund the retailer printed as credited back to stored value
 * (a gift card balance) for this order. Kept on the immutable observation so
 * a held or replayed credit stays on record; it is never a card payment.
 */
export const extractedStoredValueRefund = z.strictObject({
  reference: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{4,100}$/u)
    .describe("The retailer's stable printed refund reference."),
  amount: wholeCentAmount.positive().max(1_000_000),
  creditedAt: z.iso.date().describe("The printed credit day."),
});

export const extractedOrderDate = z
  .union([
    // A refinement, not `.pipe(z.iso.date())`: a pipe advertises its output
    // side's bare `format: date`, which the MCP catalog forbids.
    plainDate.refine(
      (value) => z.iso.date().safeParse(value).success,
      "expected a real calendar day",
    ),
    z.iso.datetime({ offset: true }),
  ])
  .nullable()
  .describe(
    "Order date as YYYY-MM-DD or an ISO timestamp with timezone. Prefer a printed order date; when none is printed, leave null: the writer uses verified retained confirmation/receipt Email receivedAt as the fallback and records provenance on Purchase.date. Preserve an explicit member date override. Shipping, delivery, cancellation and refund event timestamps are not order-date fallbacks. Null when no eligible date exists.",
  );

const extractionQuote = z.string().min(1).max(2_000);
const orderSourceReferences = z.object({
  orderId: extractionQuote.nullable(),
  orderedAt: extractionQuote.nullable(),
  printedGrandTotal: extractionQuote.nullable(),
  lines: z.array(extractionQuote).max(500),
  payments: z.array(extractionQuote).max(100),
});

const orderAliasKind = z.enum([
  "platform_order_id",
  "order_status_token",
  "invoice_number",
]);
const orderAlias = z
  .object({
    source: externalIdSource,
    kind: orderAliasKind,
    value: z.string().trim().min(1).max(2048),
  })
  .overwrite((alias) =>
    alias.kind === "order_status_token"
      ? {
          ...alias,
          value: (alias.value.split(/[?#]/u, 1)[0] ?? "")
            .replace(/^.*\/orders\//u, "")
            .replace(/\/authenticate\/?$/u, "")
            .replace(/\/$/u, ""),
        }
      : alias,
  )
  .refine(
    (alias) =>
      alias.kind !== "order_status_token" ||
      /^[A-Za-z0-9_-]+$/u.test(alias.value),
    "Expected an order status token or /orders/<token> path",
  );
export const extractedOrderCandidate = z.object({
  orderAliases: z.array(orderAlias).max(50).optional(),
  orderId: z.string().trim().min(1).max(300).nullable(),
  sourceReferences: orderSourceReferences
    .optional()
    .describe(
      "Literal source excerpts for identifiers, dates, totals and each line/payment in order. Required by ordinary Email extraction; older retained extractions may omit them. Each string must be one verbatim contiguous substring copied from the Email (whitespace/line breaks are normalized, so do not add ':', ',' or ';', skip intervening lines, or join separate sections). Each line excerpt includes the printed item, quantity and amount where present.",
    ),
  orderedAt: extractedOrderDate,
  merchant: z.string().trim().min(1).max(300).nullable(),
  currency: z.string().trim().length(3).nullable(),
  printedGrandTotal: money.nullable(),
  lines: z.array(extractedPurchaseLine).max(500),
  payments: z.array(extractedPaymentEvidence).max(100),
  storedValueRefunds: z
    .array(extractedStoredValueRefund)
    .max(50)
    .optional()
    .describe(
      "Retailer receipt capture only: completed refunds credited to stored value for this order. Omit for Email extraction.",
    ),
  // Retained-only legacy evidence: old accepted extractions keep their literal
  // boolean. It grants no package identity, delivery or receiving authority.
  allShipmentsDelivered: z.boolean().nullable().optional(),
  shipments: z.array(retainedShipmentEvidence).max(50).optional(),
  sourceEvent: mailEvent
    .optional()
    .describe(
      "For an Email source: the lifecycle event it records about the order (default confirmation). A `cancelled` capture prints the merchant's cancellation: its total and lines are only what was cancelled, so a whole-order cancellation restates the order total.",
    ),
});
export type ExtractedOrderCandidate = z.infer<typeof extractedOrderCandidate>;

/**
 * `sum_mismatch`: printed item amounts disagree with the printed total.
 * `unpriced_itemization`: a USD order prints its total and item names but no
 * item prices; Cubby books the total as one aggregate Expense beside unpriced
 * item lines, with no review finding.
 * `open_total`: an order confirmation prints item prices and a higher final
 * total, and nothing explains the rest. Cubby books the total as one aggregate
 * Expense without item lines, so the order still needs its items.
 */
export const importExtractionReviewReason = z.enum([
  "missing_currency",
  "sum_mismatch",
  "unpriced_itemization",
  "open_total",
  "foreign_currency",
  "missing_total",
  "ambiguous_order",
  /** A browser-read order that failed an auto-settle gate; a member reviews it. */
  "browser_review_hold",
]);

/**
 * A Browser Companion clip that failed an auto-settle gate. It holds the
 * observation whatever its status or review reason (an unpriced or foreign
 * order would otherwise book on its own), until a member releases it.
 */
const browserReviewHold = z.object({
  detail: z.string().trim().min(1).max(2_000),
  /**
   * Durable replay aliases of the held receipt (hashed page, canonical and
   * locator URLs, normalized order keys): a later clip of the same receipt
   * from any of them, at its Vendor or a sibling, finds this hold.
   */
  aliases: z.array(z.string().min(1).max(200)).max(100).optional(),
});

/** What `open_total` needs, except that nothing marks the total as estimated:
 * only the source text shows that. The writer dates the order. */
const isOpenTotalOrder = (order: ExtractedOrderCandidate) =>
  order.currency === "USD" &&
  order.orderId !== null &&
  order.printedGrandTotal !== null &&
  (order.sourceEvent ?? "confirmation") === "confirmation" &&
  order.lines.some((line) => line.lineKind === "principal") &&
  order.lines.every((line) => line.amount !== null) &&
  order.lines.reduce((sum, line) => sum + cents(line.amount ?? 0), 0) <
    cents(order.printedGrandTotal);

export const importExtractionOutcome = z
  .discriminatedUnion("status", [
    z.object({
      status: z.literal("ready"),
      candidate: extractedOrderCandidate,
      browserReviewHold: browserReviewHold.optional(),
    }),
    z.object({
      status: z.literal("needs_review"),
      candidate: extractedOrderCandidate,
      reason: importExtractionReviewReason,
      detail: z.string().trim().min(1).max(2_000),
      browserReviewHold: browserReviewHold.optional(),
    }),
    z.object({
      status: z.literal("unreadable"),
      candidate: extractedOrderCandidate.optional(),
      detail: z.string().trim().min(1).max(2_000),
      browserReviewHold: browserReviewHold.optional(),
    }),
  ])
  .superRefine((value, context) => {
    const candidate = value.candidate;
    if (!candidate) return;
    // An unpriced line is valid only in a USD itemization with a printed total.
    if (
      value.status === "needs_review" &&
      value.reason === "unpriced_itemization"
    ) {
      if (candidate.currency !== "USD" || candidate.printedGrandTotal === null)
        context.addIssue({
          code: "custom",
          path: ["reason"],
          message:
            "unpriced_itemization requires a USD order with its printed grand total.",
        });
      // Printed item prices are itemization to reconcile, never carried by the total.
      candidate.lines.forEach((line, index) => {
        if (line.amount !== null)
          context.addIssue({
            code: "custom",
            path: ["candidate", "lines", index, "amount"],
            message:
              "unpriced_itemization lines carry no printed price; priced lines that disagree with the total are sum_mismatch.",
          });
      });
      return;
    }
    if (
      value.status === "needs_review" &&
      value.reason === "open_total" &&
      !isOpenTotalOrder(candidate)
    )
      context.addIssue({
        code: "custom",
        path: ["reason"],
        message:
          "open_total requires a USD order confirmation with its order number, item prices and a final total above their sum.",
      });
    if (value.status !== "unreadable")
      candidate.lines.forEach((line, index) => {
        if (line.amount === null)
          context.addIssue({
            code: "custom",
            path: ["candidate", "lines", index, "amount"],
            message:
              "A line without a printed price needs reason unpriced_itemization; never supply zero for an unknown price.",
          });
      });
  });
export type ImportExtractionOutcome = z.infer<typeof importExtractionOutcome>;

/**
 * Whether a member must release this extraction before it books anything:
 * a durable Browser Companion hold, independent of the arithmetic.
 */
export const isBrowserReviewHeld = (
  extraction: Pick<ImportExtractionOutcome, "browserReviewHold" | "status"> & {
    reason?: string;
  },
): boolean =>
  extraction.browserReviewHold !== undefined ||
  (extraction.status === "needs_review" &&
    extraction.reason === "browser_review_hold");

const HELD_BY = "Held by the Browser Companion: ";
export const browserHoldDetail = (reasons: readonly string[]) =>
  `${HELD_BY}${reasons.join(", ")}.`;
const reasonsIn = (detail?: string) =>
  detail?.startsWith(HELD_BY)
    ? detail.slice(HELD_BY.length, -1).split(", ")
    : compact([detail]);

const heldDetail = (extraction: ImportExtractionOutcome) =>
  extraction.browserReviewHold?.detail ??
  (isBrowserReviewHeld(extraction) && "detail" in extraction
    ? extraction.detail
    : undefined);

/** Why this extraction is held: the gates it failed, or another hold's text. */
export const browserHoldReasons = (extraction: ImportExtractionOutcome) =>
  reasonsIn(heldDetail(extraction));

const MAX_HOLD_ALIASES = 100;

/** Combines aliases while preserving every `order:` key and the newest URLs. */
function combineAliases(held: readonly string[], added: readonly string[]) {
  const [orders, urls] = partition(union(held, added), (alias) =>
    alias.startsWith("order:"),
  );
  const kept = orders.slice(0, MAX_HOLD_ALIASES);
  const room = MAX_HOLD_ALIASES - kept.length;
  return [...kept, ...(room ? urls.slice(-room) : [])];
}

/**
 * Hold an extraction for its member, or add to the hold it has: a later
 * reading's reasons and aliases join the earlier ones, and none is dropped.
 */
export function holdForReview(
  extraction: ImportExtractionOutcome,
  hold: { detail?: string; aliases?: readonly string[] },
): ImportExtractionOutcome {
  const before = browserHoldReasons(extraction);
  const reasons = union(before, reasonsIn(hold.detail));
  const detail =
    before.length && reasons.length > before.length
      ? browserHoldDetail(reasons).slice(0, 2_000)
      : (heldDetail(extraction) ?? hold.detail);
  const aliases = combineAliases(
    extraction.browserReviewHold?.aliases ?? [],
    hold.aliases ?? [],
  );
  const browserReviewHold = { detail, ...(aliases.length ? { aliases } : {}) };
  return importExtractionOutcome.parse(
    extraction.status === "ready"
      ? {
          ...extraction,
          status: "needs_review",
          reason: importExtractionReviewReason.enum.browser_review_hold,
          detail,
          browserReviewHold,
        }
      : { ...extraction, browserReviewHold },
  );
}

/**
 * The extraction with any Browser Companion hold dropped: an order held only
 * by it reads as ready again, and any arithmetic reason stays. A hold is a
 * gate on booking, never part of what the receipt says, so content identity
 * (checksums, fingerprints) is computed from this form: re-clipping the same
 * receipt without the hold finds the held observation instead of a new one.
 */
export function withoutBrowserReviewHold(
  extraction: ImportExtractionOutcome,
): ImportExtractionOutcome {
  const { browserReviewHold: _held, ...rest } = extraction;
  if (rest.status === "needs_review" && rest.reason === "browser_review_hold")
    return { status: "ready", candidate: rest.candidate };
  return rest;
}

// Collect the evidence once, next to the fact it supports. The writer and
// retained proposal digest still use ordered arrays of literal excerpts.
const quote = extractionQuote.describe(
  "One verbatim contiguous Email excerpt for this row, including the printed quantity and amount where present.",
);
const citedCandidate = extractedOrderCandidate
  .extend({
    sourceReferences: orderSourceReferences
      .omit({ lines: true, payments: true })
      .strict(),
    lines: z.array(extractedPurchaseLine.extend({ quote })).max(500),
    payments: z.array(extractedPaymentEvidence.extend({ quote })).max(100),
  })
  .transform((candidate) => ({
    ...candidate,
    sourceReferences: {
      ...candidate.sourceReferences,
      lines: candidate.lines.map((line) => line.quote),
      payments: candidate.payments.map((payment) => payment.quote),
    },
    lines: candidate.lines.map(({ quote: _quote, ...line }) => line),
    payments: candidate.payments.map(
      ({ quote: _quote, ...payment }) => payment,
    ),
  }));

// A queued turn may predate inline quotes. Never discard one of two
// competing representations by letting an object parser strip it.
const retainedCandidate = extractedOrderCandidate.extend({
  sourceReferences: orderSourceReferences,
  lines: z
    .array(extractedPurchaseLine.extend({ quote: z.never().optional() }))
    .max(500),
  payments: z
    .array(extractedPaymentEvidence.extend({ quote: z.never().optional() }))
    .max(100),
});

/**
 * The agent-facing spelling of `importExtractionOutcome`: one candidate beside
 * status, reason and detail, so the candidate schema is advertised once instead
 * of once per union branch. It parses into the union, so stored shapes and the
 * union's refinements are unchanged. It avoids `$ref` because the Anthropic
 * adapter copies only root properties.
 */
export const importExtractionAgentFields = z.object({
  status: z.enum(["ready", "needs_review", "unreadable"]),
  candidate: citedCandidate
    .optional()
    .describe("Required unless status is unreadable and nothing was read."),
  reason: importExtractionReviewReason
    .optional()
    .describe("Required when status is needs_review."),
  detail: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .optional()
    .describe("Required when status is needs_review or unreadable."),
});

export const importExtractionAgentInput = importExtractionAgentFields
  .extend({
    candidate: z.union([citedCandidate, retainedCandidate]).optional(),
  })
  .transform(
    (value) =>
      // SAFETY: the union parse piped next validates every branch's fields.
      Object.fromEntries<unknown>(
        Object.entries(value).filter(([, field]) => field !== undefined),
      ) as z.input<typeof importExtractionOutcome>,
  )
  .pipe(importExtractionOutcome);

/** Accepted ordered-item identity remains independent of later catalog or ledger edits. */
export const acceptedSourceOrder = z.object({
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
  extraction: importExtractionOutcome,
});
export type AcceptedSourceOrder = z.infer<typeof acceptedSourceOrder>;

/** An immutable extraction and the Product decisions supplied with that evidence. */
export const sourceOrderObservationBindings = z.array(
  z.object({
    lineIndex: z.number().int().nonnegative(),
    productId: entityIdSchema("product").nullable(),
    createProduct: z.boolean().optional(),
    stableLineId: z.string().optional(),
    legacyExpenseId: z.uuid().optional(),
  }),
);
export type SourceOrderObservationBindings = z.infer<
  typeof sourceOrderObservationBindings
>;

const extractedPurchaseLineModelOutput = z.object({
  title: z.string().trim().min(1).max(500),
  amount: money.nullable().describe(LINE_AMOUNT),
  lineKind: expenseLineKindSchema.nullable(),
  costType: costTypeSchema.nullable().describe(LINE_COST_TYPE),
  quantity: z.number().positive().finite().nullable(),
  productUrl: z.url().nullable(),
  imageUrl: z.url().nullable(),
  sku: z.string().trim().min(1).max(200).nullable(),
  seller: z.string().trim().min(1).max(300).nullable(),
  brand: z.string().trim().min(1).max(200).nullable().describe(LINE_BRAND),
  model: z.string().trim().min(1).max(200).nullable().describe(LINE_MODEL),
});

const extractedPaymentEvidenceModelOutput = z.object({
  amount: money,
  chargedAt: z.iso.datetime().nullable(),
  cardLastFour: z
    .string()
    .regex(/^\d{4}$/)
    .nullable(),
  tender: paymentTender.nullable(),
  description: z.string().trim().min(1).max(500).nullable(),
});

const extractedOrderCandidateModelOutput = z.object({
  orderId: z.string().trim().min(1).max(300).nullable(),
  orderedAt: extractedOrderDate,
  merchant: z.string().trim().min(1).max(300).nullable(),
  currency: z.string().trim().length(3).nullable(),
  printedGrandTotal: money.nullable(),
  lines: z.array(extractedPurchaseLineModelOutput),
  payments: z.array(extractedPaymentEvidenceModelOutput),
  shipments: z.array(shipmentEvidence).max(50),
});

/**
 * OpenAI structured outputs reject the `oneOf` emitted for a discriminated
 * union and require every object property. Keep the model wire shape as one
 * object with required nullable fields, then normalize it into the stricter
 * domain union above. In particular, optional line/payment properties must be
 * nullable on the wire because OpenAI emits them as explicit nulls.
 */
export const importExtractionModelOutput = z.object({
  status: z.enum(["ready", "needs_review", "unreadable"]),
  candidate: extractedOrderCandidateModelOutput.nullable(),
  reason: importExtractionReviewReason.nullable(),
  detail: z.string().trim().min(1).max(2_000).nullable(),
});
export type ImportExtractionModelOutput = z.infer<
  typeof importExtractionModelOutput
>;

export function normalizeImportExtractionModelOutput(
  output: ImportExtractionModelOutput,
): ImportExtractionOutcome {
  const candidate = output.candidate
    ? extractedOrderCandidate.parse({
        ...output.candidate,
        lines: output.candidate.lines.map((line) => {
          const normalized: ExtractedPurchaseLine = {
            title: line.title,
            amount: line.amount,
            lineKind: line.lineKind ?? "unclassified",
          };
          if (line.costType !== null) normalized.costType = line.costType;
          if (line.quantity !== null) normalized.quantity = line.quantity;
          if (line.productUrl !== null) normalized.productUrl = line.productUrl;
          if (line.imageUrl !== null) normalized.imageUrl = line.imageUrl;
          if (line.sku !== null) normalized.sku = line.sku;
          if (line.seller !== null) normalized.seller = line.seller;
          if (line.brand !== null) normalized.brand = line.brand;
          if (line.model !== null) normalized.model = line.model;
          return normalized;
        }),
        payments: output.candidate.payments.map((payment) => {
          const normalized: ExtractedPaymentEvidence = {
            amount: payment.amount,
          };
          if (payment.chargedAt !== null)
            normalized.chargedAt = payment.chargedAt;
          if (payment.cardLastFour !== null)
            normalized.cardLastFour = payment.cardLastFour;
          if (payment.tender !== null) normalized.tender = payment.tender;
          if (payment.description !== null)
            normalized.description = payment.description;
          return normalized;
        }),
      })
    : null;
  if (output.status === "ready" && candidate) {
    return { status: "ready", candidate };
  }
  if (output.status === "needs_review" && candidate) {
    return {
      status: "needs_review",
      candidate,
      reason: output.reason ?? "ambiguous_order",
      detail: output.detail ?? "The extracted order needs review.",
    };
  }
  const detail =
    output.detail ?? "The captured order could not be read reliably.";
  if (candidate) return { status: "unreadable", candidate, detail };
  return { status: "unreadable", detail };
}

export const runFindingEntity = z.enum([
  "shipment",
  "ledgerParty",
  "purchase",
  "expense",
  "product",
  "run",
  "email",
]);

const replacementLineIdentity = z.object({
  productId: entityIdSchema("product").nullable(),
  promote: z.boolean(),
  /** An explicit expense-only decision: the line is not a stocked item. */
  expenseOnly: z.boolean().default(false),
  variantDoubt: z.boolean(),
  unresolvedReason: z.string().nullable(),
  probability: z.number(),
  lineKind: expenseLineKindSchema,
  kitKind: z.enum(["kit_with_components", "single", "n_pack"]),
  reversalKind: z
    .enum(["return", "concession", "cancellation", "replacement"])
    .nullable(),
  /** A committed Distinct-from decision, carried into a reviewed fix. */
  distinctFrom: z.array(distinctFromProduct(z.uuid())).optional(),
});

export const replacementLineAttribution = z.object({
  lineIndex: z.number().int().nonnegative(),
  role: contributionRole,
  partyId: z.uuid().nullable(),
  partyCode: z.string(),
  amount: money,
  weight: z.number().int().positive().safe(),
});

/**
 * The public reviewed split: a LedgerParty by shortcode, unlike the stored
 * `replacementLineAttribution` whose uuid joins the aggregate approval.
 */
const sourceOrderReconciliationAttribution = replacementLineAttribution
  .omit({ partyId: true, partyCode: true })
  .extend({ partyId: ledgerPartyShortcode.nullable() })
  .meta({ id: "SourceOrderReconciliationAttribution" });

export const aggregateReplacementSnapshot = z.object({
  fingerprint: z.string(),
  expenseCode: expenseShortcode,
  title: z.string(),
  amount: money,
  notes: z.string().nullable(),
  date: z.string().nullable(),
  projectName: z.string().nullable(),
  categoryName: z.string().nullable(),
  costType: z.string(),
  trade: z.string().nullable(),
  bookingTransactionCode: z.string().nullable(),
});

const sourceReconciliationLineBinding = z.object({
  lineIndex: z.number().int().nonnegative(),
  expenseId: expenseShortcode.nullable(),
  productId: productShortcode.nullable(),
  /** Known accepted originals only; the host freezes the original preparation. */
  newProduct: newProductResolution
    .extend({
      preparedFingerprint: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    })
    .optional(),
});
const sourceOrderReconciliationResolution = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("attach_only"),
      lines: z.array(sourceReconciliationLineBinding).max(500),
    }),
    z.object({
      kind: z.literal("replace_lines"),
      expenseIds: z.array(expenseShortcode).max(500),
      lines: z.array(sourceReconciliationLineBinding).max(500),
      // Same-total replacements retain each party's exact cents. A cost correction
      // requires reviewed targets for both roles, including unattributed money.
      attributionTargets: z
        .array(
          z.object({
            role: contributionRole,
            partyId: ledgerPartyShortcode.nullable(),
            amount: money,
          }),
        )
        .max(500)
        .optional(),
    }),
  ])
  .meta({ id: "SourceOrderReconciliationResolution" });
export type SourceOrderReconciliationResolution = z.infer<
  typeof sourceOrderReconciliationResolution
>;
export const prepareSourceOrderReconciliationInput = z.union([
  z.object({ id: z.uuid(), resolution: sourceOrderReconciliationResolution }),
  z.object({
    sourceOrderId: z.uuid(),
    resolution: sourceOrderReconciliationResolution.options[0],
  }),
]);
export type PrepareSourceOrderReconciliationInput = z.infer<
  typeof prepareSourceOrderReconciliationInput
>;
export const sourceOrderReconciliationReview = z.object({
  reviewedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  resolution: sourceOrderReconciliationResolution,
  source: importSourceIdentity,
  orderKey: z.string(),
  accepted: acceptedSourceOrder.nullable(),
  proposed: acceptedSourceOrder,
  spend: z.object({
    before: money.nullable(),
    after: money.nullable(),
    delta: money.nullable(),
  }),
  expenses: z.array(
    z.object({
      id: expenseShortcode,
      title: z.string(),
      amount: money.nullable(),
      productId: productShortcode.nullable(),
    }),
  ),
  payments: z.array(extractedPaymentEvidence),
  proposedPayments: z.array(extractedPaymentEvidence),
  allocationTotal: money,
  allocations: z.array(
    z.object({
      transactionId: financialTransactionShortcode,
      amount: money,
      // Null while the charge is pending; never substituted from another date.
      postedDate: plainDate.nullable(),
    }),
  ),
  classificationChanges: z.array(z.string()).optional(),
  originalAttributions: z.array(
    z.object({
      expenseId: expenseShortcode,
      role: contributionRole,
      partyId: ledgerPartyShortcode.nullable(),
      amount: money,
    }),
  ),
  attributions: z.array(sourceOrderReconciliationAttribution),
});
export const historicalReconciliationDetails = z.object({
  fingerprint: z.string(),
  lines: z.array(extractedPurchaseLine),
  expenses: sourceOrderReconciliationReview.shape.expenses,
});
export const prepareSourceOrderReconciliationOut = z.union([
  z.object({ id: z.uuid(), ...sourceOrderReconciliationReview.shape }),
  z.object({
    sourceOrderId: z.uuid(),
    ...sourceOrderReconciliationReview.shape,
    resolution: sourceOrderReconciliationResolution.options[0],
  }),
]);
export type PrepareSourceOrderReconciliationOut = z.infer<
  typeof prepareSourceOrderReconciliationOut
>;
/** A Product-only decision; the host re-reads and validates current state. */
export const commitAcceptedSourceOrderReconciliationInput = z.object({
  sourceOrderId: z.uuid(),
  /** A current original review, never a reconstruction of historical extraction. */
  reviewedPreparation: z
    .object({
      run: runShortcode,
      stableOrderId: stableImportItemId.describe(
        "Opaque prepared-order key within the selected Run; not a Cubby entity ID.",
      ),
    })
    .optional(),
  resolution: z.object({
    kind: z.literal("attach_only"),
    lines: z
      .array(
        sourceReconciliationLineBinding.extend({
          newProduct: newProductResolution.optional(),
        }),
      )
      .max(500),
  }),
});
export type CommitAcceptedSourceOrderReconciliationInput = z.infer<
  typeof commitAcceptedSourceOrderReconciliationInput
>;
export const commitAcceptedSourceOrderReconciliationOut = z.object({
  purchaseId: purchaseShortcode,
  alreadyApplied: z.boolean(),
  findingId: z.uuid().optional(),
});

export const proposedImportFix = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("reconcile_source_order"),
    purchaseId: entityIdSchema("purchase"),
    source: importSourceIdentity,
    orderKey: z.string(),
    acceptedChecksum: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    proposedExtraction: importExtractionOutcome,
    reviewedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    retainedPreparation:
      commitAcceptedSourceOrderReconciliationInput.shape.reviewedPreparation
        .unwrap()
        .extend({
          sourceOrderId: z.uuid(),
          evidenceFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .optional(),
    otherPreparations: z
      .array(
        commitAcceptedSourceOrderReconciliationInput.shape.reviewedPreparation
          .unwrap()
          .extend({ sourceOrderId: z.uuid() }),
      )
      .optional(),
    observationId: z.uuid().optional(),
    review: sourceOrderReconciliationReview.optional(),
  }),
  z.object({
    kind: z.literal("replace_aggregate_line"),
    purchaseId: entityIdSchema("purchase"),
    // No `.min(1)`: this shape is the auditor model's output and Anthropic
    // structured outputs reject array bounds. `applyFix` refuses an empty
    // roster instead.
    lines: z.array(extractedPurchaseLine),
    // Auditor suggestions cannot authorize replacing a live ledger row. The
    // server adds the review snapshot and cent-preserving attribution preview.
    reviewSnapshot: aggregateReplacementSnapshot.optional(),
    reviewedLineIdentities: z.array(replacementLineIdentity).optional(),
    reviewedLineAttributions: z.array(replacementLineAttribution).optional(),
  }),
  z.object({
    kind: z.literal("relink_product"),
    expenseId: z.uuid(),
    productId: entityIdSchema("product"),
  }),
  z.object({
    kind: z.literal("receive_purchase"),
    purchaseId: entityIdSchema("purchase"),
  }),
  z.object({
    kind: z.literal("create_refund"),
    purchaseId: entityIdSchema("purchase"),
    amount: money.refine((value) => value < 0, "refund must be negative"),
    title: z.string().trim().min(1).max(500),
  }),
]);
export type ProposedImportFix = z.infer<typeof proposedImportFix>;

// Stored findings may still carry fix kinds ADR 0010 retired until the
// contract migration dismisses them; they read as having no executable fix.
// Any other unknown kind still fails loudly.
/** The fix recorded with review evidence, or null when it has no executable fix. */
export const storedImportFix = z
  .union([
    z
      .looseObject({
        kind: z.enum([
          "vendor_capture_profile",
          "research_field_correction",
          "validation_corrections",
        ]),
      })
      .transform(() => null),
    proposedImportFix,
  ])
  .nullable();

const browserCapture = z.object({
  url: z.url(),
  title: z.string().max(500),
  text: z.string().max(24 * 1_024),
  links: z
    .array(
      z.object({
        id: z.string().min(1).max(200),
        href: z.url(),
        text: z.string().max(500),
      }),
    )
    .max(500),
  images: z
    .array(z.object({ src: z.url(), alt: z.string().max(500) }))
    .max(500),
  capturedAt: z.iso.datetime(),
});
export type BrowserCapture = z.infer<typeof browserCapture>;

const orderMailClassification = z.object({
  event: z.enum(["placed", "shipped", "delivered", "refunded", "other"]),
  orderId: z.string().trim().min(1).max(300).nullable(),
  amount: money.nullable(),
  currency: z.string().trim().length(3).nullable(),
  occurredAt: z.iso.datetime().nullable(),
});
export const orderMailMessageClassification = z.object({
  events: z.array(orderMailClassification).max(50),
});

const agentEventBase = z.object({
  version: z.literal(1),
  runId: entityIdSchema("run"),
  purpose: agentImportRunPurpose.optional(),
  eventId: z.string().trim().min(1).max(256),
  generation: z.string().min(1),
});
const agentEventId = z.string().trim().min(1).max(256);
export const purchaseAgentEvent = z.discriminatedUnion("type", [
  agentEventBase.extend({ type: z.literal("start_or_resume") }),
  agentEventBase.extend({
    type: z.literal("retry"),
    retryOf: agentEventId.optional(),
  }),
]);
export type PurchaseAgentEvent = z.infer<typeof purchaseAgentEvent>;
/**
 * One delivery identity per event. The dispatch Pass events and the coordinator
 * operation id both derive from it, so retries converge on one event and one
 * submission. Queued Pass events and coordinator history store both spellings.
 */
export function purchaseAgentEventKeys(
  event: Pick<PurchaseAgentEvent, "runId" | "type" | "eventId">,
) {
  const identity = `${event.runId}:${event.type}:${event.eventId}`;
  return {
    job: `purchase-dispatch:${identity}`,
    operation: `purchase-agent:${identity}`,
  };
}

export const runScope = z.object({
  runId: runEntityId,
  shortcode: runShortcode,
  agentId: z.string().trim().min(1),
  trigger: runTrigger,
  purpose: runPurpose,
  status: runStatus,
  vendorAccountId: entityIdSchema("vendorAccount").nullable(),
  vendorLabel: z.string().trim().min(1).max(500).nullable(),
  allowedHosts: z.array(z.string().trim().min(1).max(253)).max(20),
  navigationHints: z.unknown(),
  /** Null for a Run no agent coordinates. */
  coordinatorModel: z.string().trim().min(1).max(200).nullable(),
  skillRevision: z.string().trim().min(1).max(200),
  runtimeRevision: z.string().trim().min(1).max(200),
  dispatchEventId: z.string().uuid().nullable(),
  dispatchError: z.string().nullable(),
  coordinatorStartedAt: z.iso.datetime().nullable(),
});

export const importWriterInput = z.object({
  orderLocator: z.string().trim().min(1).max(128).optional(),
  targetPurchaseId: entityIdSchema("purchase").nullable().optional(),
  defaultTrade: tradeSchema.optional(),
  defaultProjectId: entityIdSchema("project").optional(),
  defaultOutingId: entityIdSchema("outing").optional(),
  runId: entityIdSchema("run"),
  ledgerPartyId: entityIdSchema("ledgerParty"),
  vendorId: entityIdSchema("vendor"),
  vendorAccountId: entityIdSchema("vendorAccount").nullable(),
  source: importSourceIdentity.extend({
    kind: importSourceKind.exclude(["browser_order"]),
  }),
  extraction: importExtractionOutcome,
  primaryDocumentImageId: entityIdSchema("image").nullable(),
  screenshotImageId: entityIdSchema("image").nullable(),
  productResolutions: z
    .array(
      z.discriminatedUnion("kind", [
        z.object({
          kind: z.literal("existing"),
          lineIndex: z.number().int().nonnegative(),
          productId: entityIdSchema("product"),
        }),
        z.object({
          kind: z.literal("new"),
          lineIndex: z.number().int().nonnegative(),
          distinctFrom: z.array(distinctFromProduct(z.uuid())).optional(),
        }),
        z.object({
          kind: z.literal("unresolved"),
          lineIndex: z.number().int().nonnegative(),
          reason: z.string().trim().min(1).max(PRODUCT_DECISION_REASON_MAX),
        }),
        z.object({
          kind: z.literal("expense_only"),
          lineIndex: z.number().int().nonnegative(),
        }),
      ]),
    )
    .optional(),
});
export const retainedImportWriterInput = importWriterInput.extend({
  source: importSourceIdentity,
});
export type ImportWriterInput = z.infer<typeof importWriterInput>;
export type RetainedImportWriterInput = z.infer<
  typeof retainedImportWriterInput
>;

const preparedImportOrderInput = z
  .object({
    vendorId: vendorShortcode
      .optional()
      .describe(
        "The existing Vendor this order was bought from. Omit only when the import Run already names the Vendor.",
      ),
    vendor: z
      .object({
        name: z.string().trim().min(1).max(200),
        distinctFrom: z
          .array(distinctFromVendor)
          .max(DISTINCT_FROM_MAX)
          .optional()
          .describe(
            "Reviewed vendorCandidates this seller is not, each with a Source showing the difference.",
          ),
        website: z
          .url()
          .max(DISTINCT_FROM_URL_MAX)
          .optional()
          .describe(
            "The seller's official website as identity research found it (a research_web or browser source). Cubby reuses the one Vendor with the same registrable website domain, and a new Vendor stores it. Never a marketplace, storefront or payment page.",
          ),
        sources: z
          .array(distinctFromSource)
          .max(5)
          .optional()
          .describe(
            "Identity research sources for a new Vendor (official name, website, marketplace or not); Cubby keeps them in its notes.",
          ),
      })
      .optional()
      .describe(
        "The seller as the source names it, never the platform that sent the Email. Cubby reuses the Vendor its exact sender proves, the one Vendor whose website domain sent the Email (shared mail, storefront, payment and relay domains never count), an exact name/alias, or the one Vendor with the researched website's domain or the same normalized spelling (learning this name as an alias); a new Vendor beside a similar-name or same-domain candidate needs distinctFrom.",
      ),
    targetPurchaseId: purchaseShortcode.nullable().optional(),
    distinctFromPurchases: z
      .array(purchaseShortcode)
      .max(50)
      .optional()
      .describe(
        "Reviewed existing-order candidates (the claim's known.purchases) this order is not, after reading their identifiers, lines, totals and dates. A mail order with a candidate needs targetPurchaseId or this.",
      ),
    purchaser: authenticatedPurchaserEvidence.optional(),
    stableOrderId: stableImportItemId,
    itemOperationId: importItemOperationId,
    source: importSourceIdentity.extend({
      kind: importSourceKind.exclude(["browser_order"]),
    }),
    via: mailAdmissionPath.optional(),
    evidenceChecksum: z.string().regex(/^[a-f0-9]{64}$/),
    extractionRevision: z.string().trim().min(1).max(200),
    extraction: importExtractionOutcome
      .refine(
        (value) =>
          (value.candidate?.shipments ?? []).every(
            (packet) => shipmentPurpose.safeParse(packet.purpose).success,
          ),
        "New shipment purposes must be incoming, outgoing, return or unknown.",
      )
      .refine(
        (value) =>
          (value.candidate?.shipments ?? []).every(
            (packet) => shipmentEvidence.safeParse(packet).success,
          ),
        "New shipment observations require explicit timeBasis provenance.",
      ),
    lineIds: z.array(stableImportItemId).max(500),
    primaryDocumentImageId: imageShortcode.nullable().default(null),
    screenshotImageId: imageShortcode.nullable().default(null),
  })
  .superRefine((value, context) => {
    if (value.vendorId && value.vendor)
      context.addIssue({
        code: "custom",
        path: ["vendorId"],
        message: "Name the order's Vendor once: vendorId or vendor",
      });
    const expected = value.extraction.candidate?.lines.length ?? 0;
    if (value.lineIds.length !== expected) {
      context.addIssue({
        code: "custom",
        path: ["lineIds"],
        message: "lineIds must contain one stable id per extracted line",
      });
    }
    if (new Set(value.lineIds).size !== value.lineIds.length) {
      context.addIssue({
        code: "custom",
        path: ["lineIds"],
        message: "lineIds must be unique within an order",
      });
    }
  });

export const preparePurchaseImportInput = z
  .object({
    _runExecution: purchaseImportRunExecution,
    orders: z.array(preparedImportOrderInput).min(1).max(50),
  })
  .superRefine((value, context) => {
    const itemIds = value.orders.map((order) => order.itemOperationId);
    if (new Set(itemIds).size !== itemIds.length) {
      context.addIssue({
        code: "custom",
        path: ["orders"],
        message: "itemOperationId must be unique within a preparation",
      });
    }
    const executionIds = value._runExecution.itemOperationIds;
    if (
      executionIds &&
      (executionIds.length !== itemIds.length ||
        executionIds.some((id, index) => id !== itemIds[index]))
    ) {
      context.addIssue({
        code: "custom",
        path: ["_runExecution", "itemOperationIds"],
        message: "itemOperationIds must match orders in order",
      });
    }
  });
export type PreparePurchaseImportInput = z.infer<
  typeof preparePurchaseImportInput
>;

export const preparedProductCandidate = z.object({
  productId: productShortcode,
  name: z.string().trim().min(1).max(500),
  brandName: z.string().max(300).nullable(),
  model: z.string().max(300).nullable(),
  exactIdentifierMatch: z.boolean(),
  /** Name/alias equality at preparation; null means the historical snapshot did not record it. */
  exactNameMatch: z.boolean().nullable().default(null),
  /** Why a non-exact candidate ranks (e.g. a shared model/style number). */
  matchReason: z.string().max(300).optional(),
  /** Symmetric ProductIdentity convergence classification, when evaluated. */
  convergenceTier: z
    .enum(["auto_merge", "review_queue", "distinct_variant"])
    .optional(),
  /** Deterministic proof strength; absent on snapshots prepared before proof tiers. */
  proofTier: productIdentityProofTier.optional(),
  /** The evidence that proved the match when `proofTier` is `proven`. */
  provenBasis: productIdentityProvenBasis.nullable().optional(),
});

/** An existing Vendor an order's named seller might be (see `vendor.distinctFrom`). */
const preparedVendorCandidate = z.object({
  vendorId: vendorShortcode,
  name: z.string(),
  website: z.string().nullable(),
  exactNameMatch: z.boolean(),
  /** The Vendor's website registrable domain is the order Email sender's. */
  websiteDomainMatch: z.boolean(),
  matchReason: z.string().max(300).optional(),
});
export type PreparedVendorCandidate = z.infer<typeof preparedVendorCandidate>;

export const preparePurchaseImportOut = z.object({
  runId: runShortcode,
  operationId: importOperationId,
  status: z.literal("running"),
  orders: z.array(
    z.object({
      targetPurchaseId: purchaseShortcode.nullable().optional(),
      stableOrderId: stableImportItemId,
      itemOperationId: importItemOperationId,
      source: importSourceIdentity,
      orderId: z.string().nullable(),
      targetFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      evidenceFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      vendorCandidates: z.array(preparedVendorCandidate).max(20).default([]),
      lines: z.array(
        z.object({
          stableLineId: stableImportItemId,
          title: z.string(),
          /** Null for an unpriced itemization line, whose money the printed total carries. */
          amount: money.nullable(),
          identifiers: z.record(z.string(), z.string()),
          candidates: z.array(preparedProductCandidate).max(20),
          requiresProductResolution: z.boolean(),
        }),
      ),
    }),
  ),
});

export const preparedProductResolution = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("existing"), productId: productShortcode })
    .describe(
      "Reuse an existing Product whose exact item and variant match the source without contradicting its recorded facts. productId is the public Product shortcode returned by Cubby search.",
    ),
  newProductResolution,
  z
    .object({
      kind: z.literal("unresolved"),
      reason: z.string().trim().min(1).max(PRODUCT_DECISION_REASON_MAX),
    })
    .describe(
      "Retain a specific unresolved Product identity or variant ambiguity for review while preserving supported spending.",
    ),
  z
    .object({ kind: z.literal("expense_only") })
    .describe(
      "Spending with no tracked Product: prepared restaurant food, tickets, rides, donations or labor. Seeds, plants, ingredients, groceries, tools, supplies, tracked software and subscriptions delivering goods require a Product decision.",
    ),
]);

export const commitPurchaseImportInput = z.object({
  _runExecution: purchaseImportRunExecution,
  prepareOperationId: importOperationId,
  defaultTrade: tradeSchema.optional(),
  defaultProjectId: projectShortcode.optional(),
  defaultOutingId: outingShortcode.optional(),
  resolutions: z
    .array(
      z.object({
        stableOrderId: stableImportItemId,
        stableLineId: stableImportItemId,
        resolution: preparedProductResolution,
      }),
    )
    .max(25_000),
});
export type CommitPurchaseImportInput = z.infer<
  typeof commitPurchaseImportInput
>;

export const commitPurchaseImportOut = z.object({
  runId: runShortcode,
  operationId: importOperationId,
  status: runStatus,
  items: z.array(
    z.object({
      stableOrderId: stableImportItemId,
      outcome: z.enum([
        "created",
        "updated",
        "replayed",
        "waiting",
        "conflict",
      ]),
      purchaseId: purchaseShortcode.nullable(),
      totalMismatch: z
        .object({
          printedMinor: z.string().regex(/^-?\d+$/),
          linesMinor: z.string().regex(/^-?\d+$/),
        })
        .describe(
          "USD cents for this blocked order. Seek itemized evidence. Never infer tax, discounts or fees from the difference.",
        )
        .optional(),
      findingCount: z.number().int().nonnegative(),
    }),
  ),
});

export const importOperationStatusInput = z.object({
  _runExecution: purchaseImportRunExecution,
});
export const importOperationStatusOut = z.object({
  runId: runShortcode,
  operationId: importOperationId,
  kind: z.string().nullable(),
  state: z.enum(["started", "completed", "failed", "not_found"]),
  result: z.json().nullable(),
  error: z.string().nullable(),
  startedAt: z.iso.datetime().nullable(),
  completedAt: z.iso.datetime().nullable(),
});

export const reviewImportEvidenceInput = z.object({
  reviewedReplacement: sourceOrderReconciliationResolution.optional(),
  reviewedFingerprint: z.string().optional(),
  id: z.uuid(),
  action: z.enum(["apply", "dismiss"]),
});
export type ReviewImportEvidenceInput = z.infer<
  typeof reviewImportEvidenceInput
>;

export const reviewImportEvidenceOut = z.object({
  id: z.uuid(),
  status: z.enum(["applied", "dismissed"]),
});

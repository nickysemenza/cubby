import { z } from "zod";

import {
  RETAILER_INTAKE_RETAILERS,
  isRetailerOrderPage,
  retailerKeys,
  type RetailerIntakeKey,
  type RetailerIntakeDefinition,
} from "./retailer-registry";
import { plainDate } from "./base-entity";
import { captureConvergenceItemOut } from "./retailer-capture";
import { shipmentShortcode, vendorAccountShortcode } from "./identifier-fields";

/**
 * The private Chrome extension sends only allowlisted order
 * facts read from an order page the member is viewing: never cookies,
 * credentials, page HTML, screenshots or unrelated browsing. The server binds
 * every submission to a member and a VendorAccount it already verified; a
 * client can never choose a Purchase, Project or Product resolution here.
 */
const RETAILER_INTAKE_VERSION = 1 as const;

/** Retailers whose order pages a client may read. Each starts off per member. */
export const retailerIntakeKey = z.enum(retailerKeys);
export type { RetailerIntakeKey } from "./retailer-registry";
export {
  RETAILER_INTAKE_RETAILERS,
  isRetailerOrderPage,
} from "./retailer-registry";

/** The capture identity: one order of one retailer, whatever client saw it. */
export const retailerIntakeExternalKey = (
  retailer: RetailerIntakeKey,
  orderId: string,
) => `${retailer}:${orderId}`;

/**
 * Whether a Vendor's recorded domains prove it is this retailer. A Vendor with
 * no recorded domain is never assumed to be one.
 */
export function vendorMatchesRetailer(
  retailer: RetailerIntakeKey,
  vendor: { website: string | null; browserDomains: readonly string[] | null },
): boolean {
  const definition: RetailerIntakeDefinition =
    RETAILER_INTAKE_RETAILERS[retailer];
  const hosts = [
    ...(vendor.browserDomains ?? []),
    ...(vendor.website ? [vendor.website] : []),
  ].flatMap((value) => {
    try {
      return [
        new URL(value.includes("://") ? value : `https://${value}`).hostname,
      ];
    } catch {
      return [];
    }
  });
  return hosts.some((host) =>
    definition.vendorDomains.some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    ),
  );
}

const money = z
  .number()
  .finite()
  .refine(
    (value) => Math.abs(Math.round(value * 100) - value * 100) < 1e-6,
    "expected whole cents",
  );

/** Canonical product page; query strings and fragments are never sent. */
const productPageUrl = z
  .url({ protocol: /^https$/u })
  .max(300)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      !!url && /^https:\/\/www\.amazon\.com\/dp\/[A-Z0-9]{10}$/u.test(url.href)
    );
  }, "send the canonical product URL without query or fragment");

const imageUrl = z
  .url({ protocol: /^https$/u })
  .max(1_000)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      [
        "https://m.media-amazon.com",
        "https://images-na.ssl-images-amazon.com",
      ].includes(url.origin) &&
      url.pathname.startsWith("/images/I/") &&
      value === url.origin + url.pathname
    );
  });

const retailerIntakeLine = z.strictObject({
  title: z.string().trim().min(1).max(500),
  quantity: z.number().positive().max(10_000),
  unit: z.literal("lb").optional(),
  /** The line's printed total (unit price × quantity), in the order currency. */
  amount: money.nullable(),
  productUrl: productPageUrl.optional(),
  imageUrl: imageUrl.optional(),
  seller: z.string().trim().min(1).max(300).optional(),
});

const retailerIntakeCharge = z.strictObject({
  kind: z.enum(["shipping", "tax", "discount", "fee", "tip"]),
  label: z.string().trim().min(1).max(200),
  /** Signed: discounts are negative. */
  amount: money,
});

const amazonOrderNumber = z
  .string()
  .regex(RETAILER_INTAKE_RETAILERS.amazon.orderId);
const giftCardRefund = z.strictObject({
  reference: z.string().regex(/^[a-zA-Z0-9_-]{4,100}$/u),
  amount: money.positive().max(1000000),
  creditedAt: z.iso.date(),
});

const historySummary = z.strictObject({
  orderId: amazonOrderNumber,
  kind: z.enum(["Amazon", "Whole Foods", "Fresh"]),
  returnStatus: z.enum(["started", "refunded"]).optional(),
  orderedAt: z.iso.date().nullable(),
  total: money.nonnegative().max(1000000).nullable(),
  products: z.array(z.string().regex(/^[A-Z0-9]{10}$/u)).max(200),
});
export type HistorySummary = z.infer<typeof historySummary>;
export const historySubmission = z.strictObject({
  version: z.literal(1),
  orders: z
    .array(historySummary)
    .min(1)
    .max(50)
    .refine(
      (rows) => new Set(rows.map((row) => row.orderId)).size === rows.length,
    ),
});

/**
 * Facts a retailer page prints about an order the member already has in
 * Cubby. Every item names its order and one stable identity inside it (ASIN,
 * tracking number or the page's own event reference). Evidence is stored and
 * read back; it never creates an order, posts money or edits a record.
 */
const pageText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    // One printed line: no control characters.
    .regex(/^\P{Cc}+$/u);
const pageReference = z.string().regex(/^[a-zA-Z0-9_-]{4,100}$/u);
const pageAmount = money.max(1000000);
const pageEvidence = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("product"),
    orderId: amazonOrderNumber,
    asin: z.string().regex(/^[A-Z0-9]{10}$/u),
    title: pageText(500),
    brand: pageText(200).optional(),
    imageUrl: imageUrl.optional(),
    model: pageText(100).optional(),
  }),
  z.strictObject({
    kind: z.literal("shipment"),
    orderId: amazonOrderNumber,
    tracking: z.string().regex(/^[A-Z0-9]{6,40}$/u),
    status: z.enum([
      "shipped",
      "in_transit",
      "out_for_delivery",
      "delivered",
      "delayed",
    ]),
  }),
  z.strictObject({
    kind: z.literal("return"),
    orderId: amazonOrderNumber,
    reference: pageReference,
    status: z.enum(["started", "received", "refunded"]),
    amount: pageAmount.positive().optional(),
  }),
  z.strictObject({
    kind: z.literal("gift_card"),
    orderId: amazonOrderNumber,
    reference: pageReference,
    /**
     * Signed as the balance activity prints it: negative is balance spent on
     * the order, positive is a credit back to the balance.
     */
    amount: pageAmount.min(-1000000).refine((value) => value !== 0),
    occurredAt: z.iso.date(),
  }),
]);
export type PageEvidence = z.infer<typeof pageEvidence>;
export const pageEvidenceKind = z.enum([
  "product",
  "shipment",
  "return",
  "gift_card",
]);

export const pageEvidenceSubmission = z.strictObject({
  version: z.literal(1),
  items: z.array(pageEvidence).min(1).max(50),
});

const retailerIntakeOrder = z
  .strictObject({
    retailer: retailerIntakeKey,
    orderId: z.string().trim().min(1).max(64),
    /** The order details page the facts were read from, without fragment. */
    pageUrl: z.url({ protocol: /^https$/u }).max(1_000),
    orderedAt: plainDate
      .refine(
        (value) => z.iso.date().safeParse(value).success,
        "expected a real calendar day",
      )
      .nullable(),
    currency: z.string().trim().length(3).toUpperCase(),
    grandTotal: money.nullable(),
    giftCardApplied: money.positive().max(1000000).optional(),
    giftCardRefunds: z.array(giftCardRefund).min(1).max(50).optional(),
    lines: z.array(retailerIntakeLine).min(1).max(200),
    charges: z.array(retailerIntakeCharge).max(20).default([]),
    /** Last four digits of the card the order page names, when shown. */
    cardLastFour: z
      .string()
      .regex(/^\d{4}$/u)
      .nullable()
      .default(null),
    /** Extractor build that read the page, for replay and parser triage. */
    extractorVersion: z.string().trim().min(1).max(40),
  })
  .superRefine((order, context) => {
    const definition: RetailerIntakeDefinition =
      RETAILER_INTAKE_RETAILERS[order.retailer];
    if (!definition.orderId.test(order.orderId))
      context.addIssue({
        code: "custom",
        path: ["orderId"],
        message: `Not a ${definition.label} order number.`,
      });
    const page = URL.parse(order.pageUrl);
    const fresh = page?.pathname.startsWith("/uff/");
    const grocery = page?.pathname.startsWith("/fopo/");
    if (
      order.charges.some((charge) =>
        /gift[ -]?card|refund|payment applied|reward points|shop with points|balance applied/iu.test(
          charge.label,
        ),
      )
    )
      context.addIssue({
        code: "custom",
        path: ["charges"],
        message: "Payments and refunds cannot be submitted as order charges.",
      });
    if (order.giftCardApplied || order.giftCardRefunds) {
      const refunds = order.giftCardRefunds ?? [];
      const gross =
        Math.round((order.grandTotal ?? 0) * 100) +
        Math.round((order.giftCardApplied ?? 0) * 100);
      const rows = [...order.lines, ...order.charges];
      if (
        grocery ||
        fresh ||
        !order.orderedAt ||
        order.currency !== "USD" ||
        order.grandTotal === null ||
        order.grandTotal < 0 ||
        gross <= 0 ||
        gross > 100000000 ||
        rows.some(
          (row) => row.amount === null || Math.abs(row.amount) > 1000000,
        ) ||
        order.lines.some((line) => (line.amount ?? 0) < 0) ||
        order.charges.some((charge) =>
          charge.kind === "discount" ? charge.amount > 0 : charge.amount < 0,
        ) ||
        rows.reduce(
          (sum, row) => sum + Math.round((row.amount ?? 0) * 100),
          0,
        ) !== gross ||
        new Set(refunds.map((r) => r.reference)).size !== refunds.length ||
        refunds.some((r) => r.creditedAt < (order.orderedAt ?? "")) ||
        refunds.reduce((sum, row) => sum + Math.round(row.amount * 100), 0) >
          gross
      )
        context.addIssue({
          code: "custom",
          path: ["grandTotal"],
          message:
            "Gift card activity requires a balanced USD receipt and distinct confirmed refunds.",
        });
    }
    if (
      order.lines.some((line) =>
        line.unit ? !grocery && !fresh : !Number.isInteger(line.quantity),
      )
    )
      context.addIssue({
        code: "custom",
        path: ["lines"],
        message: "Fractional quantities require a supported weight unit.",
      });
    if (
      (grocery || fresh) &&
      (order.currency !== "USD" ||
        !order.orderedAt ||
        order.grandTotal === null ||
        order.lines.some((line) => line.amount === null || line.amount < 0) ||
        order.charges.some(
          (charge) =>
            (fresh
              ? !["tax", "shipping", "tip", "fee"].includes(charge.kind)
              : charge.kind !== "tax") || charge.amount < 0,
        ) ||
        [...order.lines, ...order.charges].reduce(
          (n, line) => n + Math.round((line.amount ?? 0) * 100),
          0,
        ) !== Math.round(order.grandTotal * 100))
    )
      context.addIssue({
        code: "custom",
        path: ["grandTotal"],
        message: "A complete, balanced store receipt is required.",
      });
    if (
      !page ||
      !isRetailerOrderPage(order.retailer, order.pageUrl) ||
      order.pageUrl !==
        page.origin + page.pathname + "?orderID=" + order.orderId
    )
      context.addIssue({
        code: "custom",
        path: ["pageUrl"],
        message: `Not a ${definition.label} order details page.`,
      });
  });
export type RetailerIntakeOrder = z.infer<typeof retailerIntakeOrder>;

/**
 * The required Chrome capture grant identifies both member and account.
 */
export const retailerIntakeSubmission = z.strictObject({
  version: z.literal(RETAILER_INTAKE_VERSION),
  client: z.literal("chrome_extension"),
  order: retailerIntakeOrder,
});

const retailerIntakeResult = z.object({
  status: z.enum(["ingested", "replayed"]),
  externalKey: z.string(),
  /** The existing preview's reading of the order before this capture. */
  match: z.enum([
    "already_captured",
    "matched_purchase",
    "matched_payment_candidate",
    "new_order",
    "ambiguous",
    "unknown",
  ]),
});
export type RetailerIntakeResult = z.infer<typeof retailerIntakeResult>;

/** Machine-readable refusals a client turns into its own status. */
const retailerIntakeErrorCode = z.enum([
  "unauthorized",
  "grant_revoked",
  "binding_invalid",
  "retailer_mismatch",
  "account_conflict",
  "invalid_payload",
  "payload_too_large",
  "origin_forbidden",
]);
export type RetailerIntakeErrorCode = z.infer<typeof retailerIntakeErrorCode>;

/** What the extension may learn about its own grant. */
const retailerCaptureGrantStatus = z.object({
  status: z.enum(["active", "revoked"]),
  retailer: retailerIntakeKey,
  accountLabel: z.string(),
  lastCaptureAt: z.iso.datetime().nullable(),
  captureCount: z.number().int().nonnegative(),
});
export type RetailerCaptureGrantStatus = z.infer<
  typeof retailerCaptureGrantStatus
>;

/** Member-facing grant management, read from Cubby web settings. */
const retailerCaptureGrantSummary = z.object({
  id: z.uuid(),
  retailer: retailerIntakeKey,
  vendorAccountId: vendorAccountShortcode,
  accountLabel: z.string(),
  createdAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  lastCaptureAt: z.iso.datetime().nullable(),
  captureCount: z.number().int().nonnegative(),
});
export type RetailerCaptureGrantSummary = z.infer<
  typeof retailerCaptureGrantSummary
>;

export const retailerCaptureSettings = z.object({
  grants: z.array(retailerCaptureGrantSummary),
  eligibleAccounts: z.array(
    z.object({
      retailer: retailerIntakeKey,
      vendorAccountId: vendorAccountShortcode,
      accountLabel: z.string(),
    }),
  ),
});
export type RetailerCaptureSettings = z.infer<typeof retailerCaptureSettings>;

export const createRetailerCaptureGrantInput = z.strictObject({
  retailer: retailerIntakeKey,
  vendorAccountId: vendorAccountShortcode,
});

export const createRetailerCaptureGrantOut = z.object({
  grant: retailerCaptureGrantSummary,
  /** Shown once; the server keeps only its hash. */
  connectionCode: z.string(),
});
export type CreateRetailerCaptureGrantOut = z.infer<
  typeof createRetailerCaptureGrantOut
>;

/**
 * `cubbycap1.<base64url origin>.<token>`: everything the extension needs to
 * reach one Cubby, so the public extension source carries no private origin.
 */
export const CAPTURE_CONNECTION_PREFIX = "cubbycap1";
export const CAPTURE_TOKEN_PATTERN = /^cct_[A-Za-z0-9_-]{43}$/u;

export const capturedOrderInput = z.object({ orderId: amazonOrderNumber });
export const capturedOrderOut = z
  .object({
    summary: historySummary.nullable(),
    receipt: z
      .object({
        merchant: z.string(),
        orderedAt: z.string().nullable(),
        total: z.number().nullable(),
        giftCardApplied: z.number(),
        legacyGift: z.boolean(),
        receivedAt: z.string(),
        lines: z.array(
          z.object({
            lineId: z.string(),
            title: z.string(),
            amount: z.number().nullable(),
            quantity: z.number().nullable(),
            productUrl: z.string().nullable(),
            imageUrl: z.string().nullable(),
            kind: z.string(),
          }),
        ),
        giftHold: z.string().nullable(),
        refunds: z.array(giftCardRefund.extend({ posted: z.boolean() })),
      })
      .nullable(),
    outcome: captureConvergenceItemOut.nullable(),
    shipments: z.array(shipmentShortcode),
    emails: z.number(),
    /** Accepted page evidence for this member's order; held items never show. */
    pageEvidence: z.array(pageEvidence).optional(),
  })
  .nullable();

export type CapturedOrderDetail = NonNullable<z.infer<typeof capturedOrderOut>>;

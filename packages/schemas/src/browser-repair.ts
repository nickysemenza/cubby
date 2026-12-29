import { financialReconciliationSummary } from "./financial-reconciliation";
import {
  BROWSER_COMMAND_MAX_IMAGES,
  BROWSER_COMMAND_MAX_LINKS,
  BROWSER_COMMAND_MAX_TEXT_CHARS,
} from "./values/browser-capture";
import { browserCaptureMs, repairAdmission } from "./browser-evidence";
import { sha256Hex } from "./values/sha256";
import { z } from "zod";

import { expenseLineBasisSchema } from "./expense-line-kind";
import { productQuantityUnitSchema } from "./expense-fields";
import {
  expenseShortcode,
  imageShortcode,
  productShortcode,
  purchaseShortcode,
  runShortcode,
  shortcodeSchema,
  vendorAccountShortcode,
  vendorShortcode,
  sha256HexSchema,
} from "./identifier-fields";

/**
 * Bounded, typed contracts for the Pi-durable Browser Companion loop and
 * member-approved `purchase_repair` Runs.
 */

// Match the existing canonical JSON digest of the two-string tuple.
export const browserEvidenceRef = (commandId: string) =>
  sha256Hex(JSON.stringify(["browserAgentCommand", commandId]));

/** The public name of one stored page. It never reveals the command id. */
export const browserPageReference = async (commandId: string) =>
  "page_" + (await sha256Hex("browser-page:" + commandId)).slice(0, 32);

// A single response must fit the compact preview budget. Reconciling an
// account may take several batches of history, order details and listings.
export const BROWSER_READ_BATCH_SIZE = 8;
export const ACCOUNT_RECONCILIATION_PAGE_LIMIT = 64;
/** Order history pages one search Run may open. */
export const ORDER_SEARCH_PAGE_LIMIT = 5;
/** Listings a Run Cubby started by itself may open for a photo. */
export const UNATTENDED_LISTING_LIMIT = 3;
/** Charges one saved billing page may name. */
export const SAVED_PAGE_TARGET_LIMIT = 30;
/** The bank may record an order some days late, and never early. */
export const PROOF_LAG_DAYS = 7;
export const browserPageLimit = (scope: {
  targetKind?: PurchaseRepairRunInput["targetKind"];
  reconciliation?: AccountReconciliationRequest;
  search?: OrderSearch;
}) => {
  // One more proves whose login the browser has.
  if (scope.search) return ORDER_SEARCH_PAGE_LIMIT + 1;
  return scope.targetKind === "vendor_account" && scope.reconciliation
    ? ACCOUNT_RECONCILIATION_PAGE_LIMIT
    : BROWSER_READ_BATCH_SIZE;
};
export const BROWSER_COMMAND_LEASE_MS = 90_000;
export const BROWSER_COMMAND_TTL_MS = 3 * 60_000;

export const browserCommandKind = z.enum(["read", "reread", "follow"]);
export type BrowserCommandKind = z.infer<typeof browserCommandKind>;

export const browserCommandStatus = z.enum([
  "pending",
  "claimed",
  "completed",
  "failed",
  "expired",
  "cancelled",
]);
export type BrowserCommandStatus = z.infer<typeof browserCommandStatus>;

const browserCommandErrorCode = z.enum([
  "login_required",
  "captcha",
  "denied_domain",
  "origin_not_approved",
  "host_changed",
  "not_found",
  "timeout",
  "tab_closed",
  "network",
  "other",
]);

const browserCommandLinkKind = z.enum(["receipt", "order", "product", "other"]);

const browserCommandLink = z.object({
  ref: z.string().min(1).max(32),
  label: z.string().max(240),
  href: z.string().url().max(2_048),
  kind: browserCommandLinkKind,
});
export type BrowserCommandLink = z.infer<typeof browserCommandLink>;

const browserCommandImage = z.object({
  ref: z.string().min(1).max(32),
  src: z.string().url().max(2_048),
  alt: z.string().max(300),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  stagedMediaKey: imageShortcode.nullable().optional(),
});
export type BrowserCommandImage = z.infer<typeof browserCommandImage>;

const browserCommandTable = z.object({
  /** Zero-based rendered row. References are local to this observation. */
  rowAssets: z
    .array(
      z.object({
        row: z.int().min(0).max(59),
        linkRefs: z.array(z.string().max(32)).max(8),
        imageRef: z.string().max(32).optional(),
      }),
    )
    .max(60)
    .optional(),
  caption: z.string().max(200).optional(),
  rows: z.array(z.array(z.string().max(400)).max(20)).max(60),
});

const browserCommandVisibleOrder = z.object({
  orderId: z.string().trim().min(1).max(64),
  linkRef: z.string().trim().min(1).max(32),
});

const browserCommandIncomplete = z.object({
  reason: z.string().trim().min(1).max(120),
  textChars: z.number().int().nonnegative(),
  linkCount: z.number().int().nonnegative(),
  retryable: z.boolean(),
});

/**
 * Bounded, sanitized page observation returned by Chrome for one Pi command.
 * Never carries raw cookies, form inputs, secrets, or arbitrary JS state.
 */
export const browserCommandObservation = z.object({
  url: z.string().url().max(2_048),
  finalUrl: z.string().url().max(2_048),
  origin: z.string().url().max(512),
  title: z.string().max(400),
  kind: z.enum(["order", "order_list", "product", "recipe", "pdf", "page"]),
  headings: z.array(z.string().max(300)).max(30),
  text: z.string().max(BROWSER_COMMAND_MAX_TEXT_CHARS),
  tables: z.array(browserCommandTable).max(12),
  identifiers: z.record(z.string().max(64), z.string().max(240)),
  labelEvidenceComplete: z.literal(true).optional(),
  jsonLdSummary: z.string().max(8_000).optional(),
  /** Untrusted mounted item cards. Separate from visible text and links. */
  collapsedItems: z.array(z.string().min(1).max(600)).max(100).optional(),
  /** Per collapsedItems row. These refs have no visible text offset. */
  collapsedRefs: z
    .array(z.array(z.string().min(1).max(32)).max(24))
    .max(100)
    .optional(),
  links: z.array(browserCommandLink).max(BROWSER_COMMAND_MAX_LINKS),
  images: z.array(browserCommandImage).max(BROWSER_COMMAND_MAX_IMAGES),
  /** Rendered order in text, including repeated photos. Never grants navigation. */
  positions: z
    .array(
      z.object({
        offset: z.int().min(0).max(BROWSER_COMMAND_MAX_TEXT_CHARS),
        /** Exclusive end of the original DOM block on saved order pages. */
        end: z.int().positive().max(BROWSER_COMMAND_MAX_TEXT_CHARS).optional(),
        ref: z.string().min(1).max(32),
      }),
    )
    .max(600)
    .optional(),
  /** What Capture opened or pressed on the page before it read it. */
  opened: z.array(z.string().max(80)).max(40).optional(),
  /** Paired `{ orderId, linkRef }` entries extracted on order-history pages. */
  visibleOrders: z.array(browserCommandVisibleOrder).max(60).optional(),
  /** Present when an SPA shell did not finish hydrating within the readiness budget. */
  incomplete: browserCommandIncomplete.optional(),
  challenge: z.object({
    detected: z.boolean(),
    reason: z.enum(["login_required", "captcha"]).optional(),
  }),
  truncated: z.boolean(),
  observedAt: z.iso.datetime(),
});
export type BrowserCommandObservation = z.infer<
  typeof browserCommandObservation
>;

/** Names one itemization, for its undo. */
export const itemizationRef = z.string().regex(/^itemization_[a-f0-9]{32}$/u);

/** Names one repair write other than an itemization, for its undo. */
export const repairWriteRef = z.string().regex(/^repair_[a-f0-9]{32}$/u);

/** Names one request of one action, so a retry never writes twice. */
export const repairRequestKey = z
  .string()
  .trim()
  .min(1)
  .max(96)
  .describe(
    "Reuse on retry of this action. The same key returns its first receipt. Each action keeps its own keys.",
  );

export const productResearchField = z.enum([
  "brand",
  "category",
  "model",
  "size",
  "color",
  "identifier",
]);

/** One change a Run made directly. `undone` once the member took it back. */
export const purchaseRunRepairWrite = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("itemize_purchase"),
    receiptRef: itemizationRef,
    purchaseShortcode,
    itemCount: z.number().int().nonnegative(),
    undone: z.boolean(),
  }),
  z.object({
    kind: z.literal("fill_from_billing"),
    receiptRef: repairWriteRef,
    purchaseShortcode,
    itemCount: z.literal(1),
    undone: z.boolean(),
  }),
  z.object({
    kind: z.literal("save_order_page"),
    receiptRef: repairWriteRef,
    purchaseShortcode,
    orderId: z.string(),
    undone: z.boolean(),
  }),
  z.object({
    kind: z.literal("link_products"),
    receiptRef: repairWriteRef,
    purchaseShortcode,
    expenseShortcode,
    productShortcode,
    /** The item had this Product already, which gained the store's page. */
    pageOnly: z.literal(true).optional(),
    undone: z.boolean(),
  }),
  z.object({
    kind: z.literal("save_product_cover"),
    receiptRef: repairWriteRef,
    purchaseShortcode,
    productShortcode,
    undone: z.boolean(),
  }),
]);
export type PurchaseRunRepairWrite = z.infer<typeof purchaseRunRepairWrite>;

export const runRepairWrite = z.discriminatedUnion("kind", [
  ...purchaseRunRepairWrite.options,
  z.object({
    kind: z.literal("save_product_fact"),
    receiptRef: repairWriteRef,
    productShortcode,
    field: productResearchField,
    value: z.string(),
    sourceUrl: z.string(),
    observedAt: z.iso.datetime(),
    evidenceHash: z.string(),
    undone: z.boolean(),
  }),
]);
export type RunRepairWrite = z.infer<typeof runRepairWrite>;

/** What a Run's changes and questions amount to now, or null when it left
 * neither. */
export function repairWritesLabel(
  writes: readonly RunRepairWrite[],
  asked = 0,
): string | null {
  const live = writes.filter((write) => !write.undone);
  const count = (kind: RunRepairWrite["kind"]) =>
    live.filter((write) => write.kind === kind).length;
  const items = live.map((write) =>
    "itemCount" in write ? write.itemCount : 0,
  );
  const pages = live.filter((write) => "pageOnly" in write).length;
  const parts = [
    ["Added", items.reduce((sum, some) => sum + some, 0), "item"],
    ["Linked", count("link_products") - pages, "item"],
    ["Added", pages, "store page"],
    ["Saved", count("save_order_page"), "order page"],
    ["Added", count("save_product_cover"), "cover photo"],
    ["Saved", count("save_product_fact"), "Product fact"],
    ["Asked you about", asked, "thing"],
  ] as const;
  return (
    parts
      .filter(([, some]) => some)
      .map(
        ([did, some, what]) => `${did} ${some} ${what}${some === 1 ? "" : "s"}`,
      )
      .join(" \u00B7 ") || null
  );
}

export const browserPageRef = z.string().regex(/^page_[a-f0-9]{32}$/u);
const browserRequest = {
  runId: runShortcode,
  requestKey: z.string().trim().min(1).max(96),
  reason: z.string().trim().min(1).max(240),
};
export const memberBrowserCommand = z.discriminatedUnion("kind", [
  z.strictObject({
    ...browserRequest,
    kind: z.literal("read"),
    url: z.string().url().max(2048).optional(),
  }),
  z.strictObject({
    ...browserRequest,
    kind: z.literal("follow"),
    pageRef: browserPageRef,
    linkRef: browserCommandLink.shape.ref,
  }),
  z.strictObject({
    ...browserRequest,
    kind: z.literal("reread"),
    pageRef: browserPageRef,
  }),
]);
export const memberBrowserReceipt = z.object({
  pageRef: browserPageRef,
  status: browserCommandStatus,
  deviceLabel: z.string().nullable(),
});
export const memberBrowserPageInput = z.strictObject({
  runId: runShortcode,
  pageRef: browserPageRef,
});
export const memberBrowserPage = memberBrowserReceipt.extend({
  observation: browserCommandObservation
    .extend({ images: z.array(browserCommandImage.omit({ src: true })) })
    .nullable(),
  errorCode: z.string().nullable(),
});

/** One leased browser command delivered to Chrome on `POST /api/capture/commands/next`. */
const browserAgentCommandClaim = z.object({
  id: z.uuid(),
  /** Unique per-claim lease nonce; Chrome must echo it when reporting results. */
  claimToken: z.uuid(),
  runShortcode: runShortcode,
  kind: browserCommandKind,
  url: z.string().url().max(2_048),
  expectedHost: z.string().min(1).max(255),
  /** The store's own approved domain. The page may move to any host of it. */
  storeDomain: z.string().min(1).max(255).optional(),
  /** The Run's approved site here. One order may link to listings on any host
   * of it. Unlike `storeDomain` it never lets the page itself move. */
  listingDomain: z.string().min(1).max(255).optional(),
  /** Always null. A Capture from before 2027 refuses a command without it. */
  sectionHint: z.null(),
  claimExpiresAt: z.iso.datetime(),
  /** Nobody asked for this read: reveal, fetch and upload no pictures. */
  skipImages: z.literal(true).optional(),
  /** Never press page controls, fetch images, or act on a sign-in page. */
  productResearch: z.literal(true).optional(),
  /** The exact same-origin order list a configured order address may redirect to. */
  productResearchHistory: z.url().max(2_048).optional(),
  /** What the Run works on, for a browser that did not start it. */
  target: z
    .object({
      kind: z.enum(["purchase", "vendor_account", "product"]),
      shortcode: z.string(),
      label: z.string(),
    })
    .optional(),
});

export const browserAgentCommandClaimOut = z.object({
  command: browserAgentCommandClaim.nullable(),
  pendingCount: z.number().int().nonnegative(),
});
export type BrowserAgentCommandClaimOut = z.infer<
  typeof browserAgentCommandClaimOut
>;

/** Chrome posts the bounded outcome to `POST /api/capture/commands/$commandId/result`. */
export const browserAgentCommandResultInput = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("completed"),
    claimToken: z.uuid(),
    captureMs: browserCaptureMs.optional(),
    observation: browserCommandObservation,
  }),
  z.object({
    outcome: z.literal("failed"),
    claimToken: z.uuid(),
    errorCode: browserCommandErrorCode,
    errorMessage: z.string().trim().min(1).max(1_000),
    /** Optional sanitized observed URL (origin + path only) for member recovery. */
    observedUrl: z.string().url().max(2_048).optional(),
  }),
]);
/** Chrome serializes unbranded keys. The endpoint validates them on receipt. */
export type BrowserAgentCommandReport = z.input<
  typeof browserAgentCommandResultInput
>;
export type BrowserAgentCommandResultInput = z.infer<
  typeof browserAgentCommandResultInput
>;

export const browserAgentCommandResultOut = z.object({
  accepted: z.boolean(),
  status: browserCommandStatus,
});
export type BrowserAgentCommandResultOut = z.infer<
  typeof browserAgentCommandResultOut
>;

// ---- Purchase repair proposal & actions ----------------------------------

const browserRepairFinding = z.object({
  id: z.string().trim().min(1).max(64),
  severity: z.enum(["info", "warning", "gap"]),
  title: z.string().trim().min(1).max(200),
  detail: z.string().trim().min(1).max(2_000),
  evidenceQuote: z.string().trim().max(500).optional(),
  sourceUrl: z.string().url().max(2_048).optional(),
  /** Present when an account-wide investigation spots an order on the store website missing from Cubby. */
  missingOrder: z
    .object({
      orderId: z.string().trim().min(1).max(64),
      orderDate: z.string().trim().max(40).optional(),
      total: z.string().trim().max(60).optional(),
      itemSummary: z.string().trim().max(300).optional(),
    })
    .optional(),
});

const browserRepairAction = z.discriminatedUnion("kind", [
  z.object({
    id: z.string().trim().min(1).max(64),
    kind: z.literal("link_expense_product"),
    /** Required for vendor_account runs; optional for single-Purchase runs. */
    purchaseShortcode: purchaseShortcode.optional(),
    label: z.string().trim().min(1).max(240),
    rationale: z.string().trim().min(1).max(1_000),
    /** Expense shortcode (e.g. EXP-...) on the target Purchase. */
    expenseShortcode: z.string().trim().min(1).max(64),
    /** Link to an existing Product shortcode, OR create a new Product below. */
    existingProductShortcode: z.string().trim().min(1).max(64).optional(),
    /** Optional line-bound verified identifiers observed on the store page (GTIN, exact-vendor SKU, listing URL). */
    evidenceIdentifiers: z
      .object({
        gtin: z.string().trim().min(8).max(18).optional(),
        sku: z.string().trim().min(1).max(120).optional(),
        productUrl: z.string().url().max(2_048).optional(),
      })
      .optional(),
    createProduct: z
      .object({
        name: z.string().trim().min(1).max(300),
        brand: z.string().trim().max(120).optional(),
        sku: z.string().trim().max(120).optional(),
        productUrl: z.string().url().max(2_048).optional(),
        stagedMediaKey: imageShortcode.optional(),
      })
      .optional(),
  }),
  z.object({
    id: z.string().trim().min(1).max(64),
    kind: z.literal("attach_product_cover"),
    purchaseShortcode: purchaseShortcode.optional(),
    label: z.string().trim().min(1).max(240),
    rationale: z.string().trim().min(1).max(1_000),
    productShortcode: z.string().trim().min(1).max(64),
    stagedMediaKey: imageShortcode,
  }),
  z.object({
    id: z.string().trim().min(1).max(64),
    kind: z.literal("update_purchase_metadata"),
    purchaseShortcode: purchaseShortcode.optional(),
    label: z.string().trim().min(1).max(240),
    rationale: z.string().trim().min(1).max(1_000),
    /** Verified merchant order detail URL saved to BrowserOrderLocator (Purchase.orderUrl is read-only). */
    orderLocatorUrl: z.string().url().max(2_048).optional(),
    orderId: z.string().trim().min(1).max(160).optional(),
    notes: z.string().trim().min(1).max(2_000).optional(),
  }),
  z.object({
    id: z.string().trim().min(1).max(64),
    kind: z.literal("record_browser_evidence"),
    purchaseShortcode: purchaseShortcode.optional(),
    label: z.string().trim().min(1).max(240),
    rationale: z.string().trim().min(1).max(1_000),
    detailUrl: z.string().url().max(2_048).optional(),
    productEvidence: z
      .array(
        z.object({
          productShortcode: z.string().trim().min(1).max(64),
          url: z.string().url().max(2_048),
          sku: z.string().trim().max(120).optional(),
        }),
      )
      .max(20)
      .optional(),
  }),
  z.object({
    id: z.string().trim().min(1).max(64),
    kind: z.literal("update_product_metadata"),
    purchaseShortcode: purchaseShortcode.optional(),
    label: z.string().trim().min(1).max(240),
    rationale: z.string().trim().min(1).max(1_000),
    productShortcode: productShortcode,
    name: z.string().trim().min(1).max(300).optional(),
    brand: z.string().trim().min(1).max(120).optional(),
    notes: z.string().trim().min(1).max(2_000).optional(),
  }),
  z.object({
    id: z.string().trim().min(1).max(64),
    kind: z.literal("note_financial_discrepancy"),
    purchaseShortcode: purchaseShortcode.optional(),
    label: z.string().trim().min(1).max(240),
    rationale: z.string().trim().min(1).max(1_000),
    /** Appended to Purchase notes as an evidence-cited audit note; never mutates spend. */
    note: z.string().trim().min(1).max(2_000),
  }),
]);
export type BrowserRepairAction = z.infer<typeof browserRepairAction>;

export const browserRepairProposalStatus = z.enum([
  "findings_only",
  "applied",
  "reverted",
]);
export type BrowserRepairProposalStatus = z.infer<
  typeof browserRepairProposalStatus
>;

const orderLead = z.object({
  purchaseShortcode,
  orderId: z.string().trim().min(1).max(64),
});
/** An order a search found for a purchase without a number. It saves nothing:
 * the order's own page still has to prove it. */
export type OrderLead = z.infer<typeof orderLead> & { url: string };

/** What Pi finishes a repair Run with. It saves changes by their own run
 * actions, so nothing in its report waits for a member. */
export const piRepairReport = z.strictObject({
  summary: z.string().trim().min(1).max(2_000),
  findings: z
    .array(browserRepairFinding)
    .max(25)
    .superRefine((findings, ctx) => {
      const ids = new Set<string>();
      for (const [idx, finding] of findings.entries()) {
        if (ids.has(finding.id))
          ctx.addIssue({
            code: "custom",
            path: [idx, "id"],
            message: `Duplicate finding id "${finding.id}"`,
          });
        ids.add(finding.id);
      }
    }),
  /** Only from a search for order numbers. */
  leads: z.array(orderLead).max(100).optional(),
});

/** A stored report. Only older ones hold actions, which were changes that a
 * member approved or Cubby made on its own. They are read and undone, never
 * written. */
export const browserRepairProposalPayload = z.object({
  ...piRepairReport.shape,
  /** Cubby adds the link its page gave each order. */
  leads: z
    .array(orderLead.extend({ url: z.url().max(2_048) }))
    .max(100)
    .optional(),
  actions: z.array(browserRepairAction).max(25),
  /** SHA-256 digests of the photos those actions used. */
  stagedMediaDigests: z.record(imageShortcode, sha256HexSchema).optional(),
});
export type BrowserRepairProposalPayload = z.infer<
  typeof browserRepairProposalPayload
>;

export const browserRepairUndoRecord = z.object({
  reversible: z.boolean(),
  undoneAt: z.string().optional(),
  kind: z.enum([
    "link_expense_product",
    "attach_product_cover",
    "update_purchase_metadata",
    "record_browser_evidence",
  ]),
  expenseShortcode: z.string().optional(),
  productShortcode: z.string().optional(),
  createdProductShortcode: z.string().optional(),
  /** Timestamp of created Product right after creation, so Undo only deletes untouched Products. */
  createdProductUpdatedAt: z.string().optional(),
  attachedImageShortcode: z.string().optional(),
  attachmentRevision: sha256HexSchema.optional(),
  purchaseShortcode: z.string().optional(),
  vendorId: z.string().optional(),
  orderKey: z.string().optional(),
  /** Newly inserted BrowserProductEvidence rows written by `record_browser_evidence`. */
  productEvidence: z
    .array(
      z.object({
        productId: z.string(),
        url: z.string(),
        sku: z.string().nullable(),
      }),
    )
    .optional(),
  before: z
    .object({
      productId: z.string().nullable().optional(),
      productShortcode: z.string().nullable().optional(),
      productQuantity: z.number().nullable().optional(),
      productQuantityUnit: productQuantityUnitSchema.nullable().optional(),
      name: z.string().optional(),
      lineBasis: expenseLineBasisSchema.optional(),
      notes: z.string().nullable().optional(),
      orderId: z.string().nullable().optional(),
      locatorDetailUrl: z.string().nullable().optional(),
      locatorVerifiedAt: z.string().nullable().optional(),
      locatorPurchaseId: z.string().nullable().optional(),
      locatorOrderId: z.string().nullable().optional(),
      locatorExisted: z.boolean().optional(),
    })
    .optional(),
  after: z
    .object({
      productId: z.string().nullable().optional(),
      productQuantity: z.number().nullable().optional(),
      productQuantityUnit: productQuantityUnitSchema.nullable().optional(),
      name: z.string().optional(),
      lineBasis: expenseLineBasisSchema.optional(),
      notes: z.string().nullable().optional(),
      orderId: z.string().nullable().optional(),
      locatorDetailUrl: z.string().nullable().optional(),
      locatorVerifiedAt: z.string().nullable().optional(),
      locatorPurchaseId: z.string().nullable().optional(),
      locatorOrderId: z.string().nullable().optional(),
    })
    .optional(),
});
export type BrowserRepairUndoRecord = z.infer<typeof browserRepairUndoRecord>;

const browserRepairActionOutcome = z.object({
  actionId: z.string(),
  kind: z.string(),
  status: z.enum(["applied", "skipped", "failed", "undone"]),
  detail: z.string(),
  entityShortcode: z.string().optional(),
  decisionSource: z.enum(["auto", "member"]).optional(),
  tier: z
    .union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)])
    .optional(),
  landedCostAttribution: z.boolean().optional(),
  /** Monotonic execution order across auto and member passes so Undo unwinds in true LIFO order. */
  appliedOrder: z.number().int().nonnegative().optional(),
  undo: browserRepairUndoRecord.optional(),
});
export type BrowserRepairActionOutcome = z.infer<
  typeof browserRepairActionOutcome
>;

export const browserRepairApplySummary = z.object({
  appliedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  undoneCount: z.number().int().nonnegative().optional(),
  decisionSource: z.enum(["auto", "member", "mixed"]).optional(),
  readbackVerified: z.boolean().optional(),
  readbackNote: z.string().optional(),
  autoApprovedActionIds: z.array(z.string()).optional(),
  pendingReviewActionIds: z.array(z.string()).optional(),
  outcomes: z.array(browserRepairActionOutcome),
});
export type BrowserRepairApplySummary = z.infer<
  typeof browserRepairApplySummary
>;

// ---- Run input & live durable state --------------------------------------

export const purchaseRepairMode = z.enum(["investigate", "repair"]);
export type PurchaseRepairMode = z.infer<typeof purchaseRepairMode>;

export const purchaseInvestigationTarget = z.discriminatedUnion("entity", [
  z.strictObject({ entity: z.literal("purchase"), id: purchaseShortcode }),
  z.strictObject({
    entity: z.literal("shipment"),
    id: shortcodeSchema("shipment"),
  }),
  z.strictObject({
    entity: z.literal("shopOrder"),
    id: shortcodeSchema("shopOrder"),
  }),
  z.strictObject({
    entity: z.literal("financialTransaction"),
    id: shortcodeSchema("financialTransaction"),
  }),
  z.strictObject({ entity: z.literal("expense"), id: expenseShortcode }),
  z.strictObject({
    entity: z.literal("product"),
    id: productShortcode,
    purchaseId: purchaseShortcode,
  }),
]);

const purchaseInvestigation = z.strictObject({
  target: purchaseInvestigationTarget,
  intent: z.enum(["find_receipt", "find_purchase"]),
});
export type PurchaseInvestigation = z.infer<typeof purchaseInvestigation>;
export const startPurchaseInvestigationInput = purchaseInvestigation.extend({
  mode: purchaseRepairMode.default("investigate"),
});
export type StartPurchaseInvestigationInput = z.infer<
  typeof startPurchaseInvestigationInput
>;

export const investigationExactAnchor = z.strictObject({
  kind: z.enum(["order", "tracking"]),
  value: z.string().trim().min(1).max(128),
});
export const investigationAnchor = z.union([
  investigationExactAnchor,
  z.strictObject({
    kind: z.literal("merchant"),
    value: z.string().trim().min(1).max(128),
    date: z.iso.date(),
  }),
]);
export const investigationPurchaseLead = z.object({
  id: purchaseShortcode,
  order: z.string().nullable(),
  vendor: z.string().nullish(),
  date: z.iso.date().nullish(),
  amount: z.number().nullish(),
  items: z.array(z.string()).optional(),
  readOnly: z.boolean().optional(),
});
export const investigationClues = z.object({
  merchant: z.string().nullish(),
  senderDomain: z.string().nullish(),
  aliases: z.array(z.string()).optional(),
  date: z.iso.date().nullish(),
  amount: z.number().nullish(),
  currency: z.string().nullish(),
  items: z.array(z.string()),
  readOnly: z.boolean(),
});
export const purchaseInvestigationContext = purchaseInvestigation.extend({
  anchors: z.array(investigationAnchor),
  purchases: z.array(purchaseShortcode),
  clues: investigationClues.optional(),
  purchaseLeads: z.array(investigationPurchaseLead).optional(),
  householdReceiptRepair: z.literal(true).optional(),
  receiptProductRepair: z
    .object({
      purchaseShortcode,
      lines: z.array(
        z.object({
          expenseShortcode,
          title: z.string(),
          reuseOnly: z.literal(true).optional(),
        }),
      ),
    })
    .optional(),
});

export const reconciliationRequest = z.strictObject({
  mode: z.enum(["fill_gaps", "refresh_all"]),
});
export const accountReconciliationRequest = reconciliationRequest
  .extend({
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
  })
  .refine(
    ({ from, to }) => !from || !to || from <= to,
    "End date must be on or after the start date.",
  );
export type AccountReconciliationRequest = z.infer<
  typeof accountReconciliationRequest
>;

export const productRepairKind = z.enum([
  "purchase_repair",
  "public_product_research",
  "included_product_research",
]);

/** Purchases without an order number, and what each order has to match. The
 * Run starts at the page of a known order, which has to prove the login before
 * any page of the history is read. */
export const orderSearch = z.object({
  history: z.url().max(2_048),
  knownPurchaseId: z.uuid(),
  wanted: z
    .array(
      z.object({
        purchaseShortcode,
        date: z.iso.date(),
        total: z.number(),
        cards: z.array(z.string()),
        /** One search answers for the facts it was given. */
        facts: z.hash("sha256"),
      }),
    )
    .min(1)
    .max(50),
});
export type OrderSearch = z.infer<typeof orderSearch>;

/**
 * One page a member's browser already saved, and all a Run may do with it: the
 * Run opens no page and asks nobody. Only the server writes this input.
 * `startPurchaseRepairInput` has no such target, so neither a member nor a
 * model can name an authority or a target here.
 */
const savedPageRunInput = z
  .object({
    kind: z.literal("purchase_repair"),
    targetKind: z.literal("saved_page"),
    mode: z.literal("repair"),
    page: z.enum(["order", "billing"]),
    /** `passive`: Capture saved the page by itself. It never overrides an undo
     * or a hold, and is no unattended Run either: nothing was navigated. */
    authority: z.enum(["member", "passive"]),
    /** Only links and photos of an already itemized order may change. */
    enrichOnly: z.literal(true).optional(),
    /** What was saved. A second delivery of it joins the same Run. */
    fingerprint: z.hash("sha256"),
    vendorId: z.uuid(),
    vendorName: z.string().trim().min(1).max(240),
    /** Null while the member has no account at the store, or several. */
    vendorAccountId: z.uuid().nullable(),
    /** The only Purchases it may change: a billing page's charges, or the one
     * Purchase a member saved an order page for. */
    targets: z
      .array(z.object({ purchaseId: z.uuid(), purchaseShortcode }))
      .max(SAVED_PAGE_TARGET_LIMIT),
    initialUrl: z.url().max(2_048),
    allowedOrigins: z.array(z.string().min(1).max(255)).length(1),
    targetGrantId: z.uuid(),
  })
  .refine(({ page, authority, targets, enrichOnly }) =>
    page === "billing"
      ? !enrichOnly && targets.length > 0
      : targets.length <= (authority === "member" ? 1 : 0),
  );
export type SavedPageRunInput = z.infer<typeof savedPageRunInput>;

export const purchaseRepairRunInput = z.union([
  z.object({
    kind: z.literal("purchase_repair"),
    targetKind: z.literal("purchase").optional(),
    reconciliation: reconciliationRequest.optional(),
    mode: purchaseRepairMode,
    purchaseId: z.uuid(),
    purchaseShortcode: purchaseShortcode,
    receiptStart: z
      .object({ url: z.url().max(2048), proof: z.string().length(64) })
      .optional(),
    initialUrl: z.string().url().max(2_048).nullable(),
    allowedOrigins: z.array(z.string().min(1).max(255)).max(12),
    includedOnly: z.literal(true).optional(),
    targetGrantId: z.uuid().optional(),
    admission: repairAdmission.optional(),
    investigation: purchaseInvestigation.optional(),
  }),
  z.object({
    kind: z.literal("purchase_repair"),
    targetKind: z.literal("vendor_account"),
    reconciliation: accountReconciliationRequest.optional(),
    mode: purchaseRepairMode,
    vendorAccountId: z.uuid(),
    vendorAccountShortcode: vendorAccountShortcode,
    vendorId: z.uuid(),
    vendorName: z.string().trim().min(1).max(240),
    initialUrl: z.string().url().max(2_048).nullable(),
    allowedOrigins: z.array(z.string().min(1).max(255)).max(12),
    focusOrderIds: z.array(z.string().trim().min(1).max(64)).max(30).optional(),
    focusPurchaseShortcodes: z.array(purchaseShortcode).max(20).optional(),
    includedOnly: z.literal(true).optional(),
    targetGrantId: z.uuid().optional(),
    search: orderSearch.optional(),
  }),
  z
    .object({
      kind: productRepairKind,
      targetKind: z.literal("product"),
      mode: purchaseRepairMode,
      productId: z.uuid(),
      productShortcode: productShortcode,
      productName: z.string().trim().min(1).max(300),
      publicResearch: z.literal(true).optional(),
      /** Browser whose idle poll admitted included public research. It grants
       * no permission for this Run to dispatch a browser command. */
      researchGrantId: z.uuid().optional(),
      vendorId: z.uuid().nullable(),
      initialUrl: z.string().url().max(2_048).nullable(),
      allowedOrigins: z.array(z.string().min(1).max(255)).max(12),
      targetGrantId: z.uuid().optional(),
    })
    .refine((input) =>
      input.kind !== "purchase_repair"
        ? input.publicResearch === true &&
          input.mode === "investigate" &&
          !input.targetGrantId &&
          !input.initialUrl &&
          input.allowedOrigins.length === 0 &&
          (!input.researchGrantId || input.kind === "included_product_research")
        : !input.publicResearch && !input.researchGrantId,
    ),
  savedPageRunInput,
  z.object({
    kind: z.literal("purchase_repair"),
    targetKind: z.literal("investigation"),
    mode: purchaseRepairMode,
    investigation: purchaseInvestigation,
    initialUrl: z.null(),
    allowedOrigins: z.tuple([]),
    targetGrantId: z.never().optional(),
  }),
]);
export type PurchaseRepairRunInput = z.infer<typeof purchaseRepairRunInput>;

export const browserInterventionKind = z.enum([
  "sign_in",
  "captcha",
  "missing_url",
  "clarification",
]);

/** Only the comparison fields of a saved purchase, at inspection time. */
export const inspectedOrder = z.object({
  shortcode: purchaseShortcode,
  orderId: z.string().nullable(),
  statedTotal: z.number().nullable(),
  settlementStatus: financialReconciliationSummary.shape.status.optional(),
  locatorDetailUrl: z.string().nullable(),
  orderUrl: z.string().nullable(),
});

// Keep account cursors, revisions and partial evidence inside Pi.
export const savedOrderProgress = z
  .object({
    loaded: z.int().nonnegative(),
    total: z.int().nonnegative(),
    // Distinct paired links seen in history, independent of saved purchases.
    storeDetails: z
      .object({ opened: z.int().nonnegative(), total: z.int().positive() })
      .refine(({ opened, total }) => opened <= total)
      .optional(),
  })
  .refine(({ loaded, total }) => loaded <= total);

/**
 * Live durable state projected from Pi's `BrowserInvestigationDoc` + `LiveDoc`
 * into `AgentConversation`, so the Run & Purchase UIs render live status,
 * sign-in interventions, and repair approval cards in real time over SSE.
 */
export const browserLiveStateSchema = z.object({
  browserCommands: z
    .array(
      z.object({
        pageRef: browserPageRef,
        deviceLabel: z.string().nullable(),
        kind: browserCommandKind,
        status: browserCommandStatus,
        source: z.enum(["Member", "Pi", "Capture"]),
        elapsedMs: z.number().int().nonnegative().optional(),
        captureMs: browserCaptureMs.optional(),
        pickupMs: z.number().int().nonnegative().optional(),
        host: z.string(),
      }),
    )
    .optional(),
  mode: purchaseRepairMode.optional(),
  purchaseShortcode: z.string().optional(),
  vendorAccountShortcode: z.string().optional(),
  productShortcode: z.string().optional(),
  targetLabel: z.string().optional(),
  stage: z
    .enum([
      "inspecting_cubby",
      "waiting_for_chrome",
      "analyzing",
      "awaiting_member",
      "awaiting_approval",
      "applying_repair",
      "completed",
    ])
    .optional(),
  stageLabel: z.string().optional(),
  savedOrders: savedOrderProgress.optional(),
  inspectedOrders: z.array(inspectedOrder).optional(),
  activeUrl: z.string().optional(),
  observationsUsed: z.number().int().nonnegative(),
  maxObservations: z.number().int().positive(),
  visitedPages: z.array(
    z.object({
      pageRef: z.string(),
      orderHeading: z.string().optional(),
      inspectedDetail: z.literal(true).optional(),
      url: z.string(),
      title: z.string(),
      kind: z.string(),
      capturedAt: z.string().optional(),
      quote: z.string().optional(),
    }),
  ),
  /** Preview metadata for staged media keys observed in this Run (for approval UI). */
  stagedImages: z
    .record(
      z.string(),
      z.object({
        src: z.string(),
        alt: z.string(),
        pageUrl: z.string(),
        width: z.number().int().nonnegative().optional(),
        height: z.number().int().nonnegative().optional(),
        clefVerified: z.boolean().optional(),
        clefConfidence: z.number().nullable().optional(),
      }),
    )
    .optional(),
  pendingIntervention: z
    .object({
      interventionId: z.string(),
      taskId: z.string(),
      kind: browserInterventionKind,
      prompt: z.string(),
      openUrl: z.string().optional(),
    })
    .nullable(),
  /** What this Run changed directly, read live from the receipts. */
  repairWrites: z.array(runRepairWrite).optional(),
  /** What the Run asked its member, also when that has been answered. */
  repairAsked: z
    .array(z.object({ slot: z.string(), purchaseShortcode, title: z.string() }))
    .optional(),
  latestProposal: z
    .object({
      proposalId: z.uuid(),
      taskId: z.string(),
      status: browserRepairProposalStatus,
      proposal: browserRepairProposalPayload,
      approvedActionIds: z.array(z.string()).nullable().optional(),
      applyResult: browserRepairApplySummary.nullable().optional(),
    })
    .nullable(),
});
export type BrowserLiveState = z.infer<typeof browserLiveStateSchema>;

// ---- Member HTTP actions -------------------------------------------------

export const startPurchaseRepairInput = z.union([
  z.strictObject({
    vendorShortcode,
    mode: purchaseRepairMode.default("repair"),
    reconciliation: accountReconciliationRequest,
    includedOnly: z.literal(true).optional(),
  }),
  z.strictObject({
    purchaseShortcode: purchaseShortcode,
    reconciliation: reconciliationRequest.optional(),
    mode: purchaseRepairMode.default("repair"),
    url: z.string().url().max(2_048).optional(),
    includedOnly: z.literal(true).optional(),
  }),
  z.strictObject({
    vendorAccountShortcode: vendorAccountShortcode,
    reconciliation: accountReconciliationRequest.optional(),
    mode: purchaseRepairMode.default("repair"),
    url: z.string().url().max(2_048).optional(),
    focusOrderNumbers: z
      .array(z.string().trim().min(1).max(64))
      .max(30)
      .optional(),
    focusPurchaseShortcodes: z.array(purchaseShortcode).max(20).optional(),
    includedOnly: z.literal(true).optional(),
  }),
  z
    .strictObject({
      productShortcode: productShortcode,
      mode: purchaseRepairMode.default("repair"),
      url: z.string().url().max(2_048).optional(),
      publicResearch: z.literal(true).optional(),
      includedOnly: z.literal(true).optional(),
    })
    .refine((input) => !input.includedOnly || input.publicResearch),
]);
export type StartPurchaseRepairInput = z.infer<typeof startPurchaseRepairInput>;

const startPurchaseRepairOut = z.object({
  runId: z.uuid(),
  runShortcode: runShortcode,
  created: z.boolean(),
});
export type StartPurchaseRepairOut = z.infer<typeof startPurchaseRepairOut>;

export const browserInterventionAction = z.enum(["continue", "cancel"]);

export const browserInterventionDecisionInput = z.object({
  interventionId: z.string().trim().min(1).max(128),
  action: browserInterventionAction,
  url: z.string().url().max(2_048).optional(),
  note: z.string().trim().max(1_000).optional(),
});
export type BrowserInterventionDecisionInput = z.infer<
  typeof browserInterventionDecisionInput
>;

export const browserUndoDecisionInput = z.object({
  proposalId: z.uuid(),
  /** Specific action IDs to undo; omit to undo every reversible applied action. */
  actionIds: z.array(z.string().trim().min(1).max(64)).max(25).optional(),
});
export type BrowserUndoDecisionInput = z.infer<typeof browserUndoDecisionInput>;

export * from "./browser-evidence";

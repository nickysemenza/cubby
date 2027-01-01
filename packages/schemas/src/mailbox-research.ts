import { aiCallCostFields } from "./ai-cost";
import {
  emailImportOutcome,
  mailImportGapCategory,
  mailImportQuestion,
  mailImportWaitingOnOut,
} from "./email-fields";
import { financialMailEventKindValues } from "./financial-mail-event";
import { currencyCode } from "./money";
import { shipmentEvidence } from "./shipment-evidence";
import { supportedDecisionModelSchema } from "@cubby/schemas/values/ai/models";
import {
  DISTINCT_FROM_QUOTE_MAX,
  DISTINCT_FROM_URL_MAX,
} from "@cubby/schemas/values/client-constants";
import { z } from "zod";
import {
  entityIdSchema,
  emailShortcode,
  purchaseShortcode,
  shipmentShortcode,
  financialTransactionShortcode,
  financialAccountShortcode,
  ledgerPartyShortcode,
  runShortcode,
  sha256HexSchema,
  vendorAccountId,
  vendorId,
} from "./identifier-fields";
import {
  importSourceIdentity,
  purchaseImportRunExecution,
} from "./import-source";
import type { MailSearchState } from "./mail-search-fields";
import { controlledMailDateRange } from "./mail-coverage-control";

export const MAILBOX_RESEARCH_VERSION = "2026-10-11.1";
export const RETAINED_MAIL_CLASSIFICATION_FEATURE = "uncertain-mail";
/** A new version re-asks Emails whose earlier classifier proof failed. */
export const UNCERTAIN_MAIL_PROMPT_VERSION = "4";
export const MAIL_CLASSIFIER_UNAVAILABLE_REASON =
  "Isolated classification exception: The model call could not complete.";
export const retainedMailClassificationWait = {
  ambiguous:
    "The classifier abstained. A new original or member review in the Email classification queue can settle relevance.",
  invalid_evidence:
    "The classifier could not verify its proof. Review the original in the Email classification queue or wait for a new original.",
  original_changed:
    "Relevance waits for the current original. A member can read it from the Email classification queue.",
  sent: "A sent classifier request has no recovered answer. Review the original in the Email classification queue or wait for a new original.",
  exhausted:
    "The classifier used its recovery attempt. Review the original in the Email classification queue or wait for a new original.",
} as const;
/** One Reclassify request records at most this many Emails in its Run. */
export const EMAIL_RECLASSIFY_LIMIT = 200;
export const MAIL_HISTORY_FALLBACK_LIMIT = 10_000;
export const mailboxClassification = z.enum([
  "related",
  "unrelated",
  "uncertain",
]);
export type MailboxClassification = z.infer<typeof mailboxClassification>;
export const mailClassificationQueueInput = z.object({
  cursor: emailShortcode.optional(),
  pageSize: z.number().int().min(1).max(100).default(50),
});
export const mailClassificationQueueOut = z.object({
  items: z.array(
    z.object({
      id: emailShortcode,
      mailboxId: z.string(),
      messageId: z.string(),
      classification: z.literal("uncertain").nullable(),
    }),
  ),
  nextCursor: emailShortcode
    .nullable()
    .describe("Continue with this cursor even if this page has no items."),
});
export const sessionMailClassificationInput = z.strictObject({
  id: emailShortcode,
  run: runShortcode.optional(),
  checksum: sha256HexSchema,
  classification: mailboxClassification.exclude(["uncertain"]),
  reason: z.string().trim().min(1).max(600),
});
/** Which step decided a classification: a deterministic rule, the decision model (Jev or Clef), the relevance model, or an Email resolution. */
export const mailboxClassificationStage = z.enum([
  "rule",
  "decision",
  "model",
  "resolution",
]);
export type MailboxClassificationStage = z.infer<
  typeof mailboxClassificationStage
>;
export const MAILBOX_CLASSIFICATION_LABEL = {
  related: "Related",
  unrelated: "Unrelated",
  uncertain: "Uncertain",
} as const satisfies Record<MailboxClassification, string>;
export const MAILBOX_CLASSIFICATION_STAGE_LABEL = {
  rule: "Rule",
  decision: "Decision model",
  model: "Relevance model",
  resolution: "Member resolution",
} as const satisfies Record<MailboxClassificationStage, string>;
export function mailboxClassificationLabel(
  value: MailboxClassification | null | undefined,
): string {
  return value ? MAILBOX_CLASSIFICATION_LABEL[value] : "Unknown";
}
export function mailboxClassificationStageLabel(
  value: MailboxClassificationStage | null | undefined,
): string {
  return value ? MAILBOX_CLASSIFICATION_STAGE_LABEL[value] : "Unknown";
}
/** The Email list cell: Relevance and the stage that decided it. */
export const relevanceLabel = (
  classification: MailboxClassification | null,
  stage: MailboxClassificationStage | null,
) =>
  classification === null
    ? null
    : [
        MAILBOX_CLASSIFICATION_LABEL[classification],
        stage && MAILBOX_CLASSIFICATION_STAGE_LABEL[stage],
      ]
        .filter(Boolean)
        .join(" · ");
/** A classification and why it was reached. */
export type MailboxClassificationDecision = {
  classification: MailboxClassification;
  stage: MailboxClassificationStage;
  reason: string;
};
export const mailboxDiscoveryStartOutput = z.object({
  started: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
});
export type MailboxDiscoveryStartOutput = z.infer<
  typeof mailboxDiscoveryStartOutput
>;
/**
 * `unsettled`: a related Email an import attempt left without accepted or
 * linked evidence. It keeps its holder Run, and only a new evidence revision
 * readmits it (`mail-import-run.ts`).
 */
export const emailStatus = z.enum([
  "pending",
  "researching",
  "completed",
  "unsettled",
  "deleted",
  "excluded",
]);
export type EmailStatus = z.infer<typeof emailStatus>;
const mailboxScopedQuery = z.object({
  key: z.string().min(1),
  query: z.string().min(1),
});
export type MailboxScopedQuery = z.infer<typeof mailboxScopedQuery>;
const pagePosition = z.object({
  pageToken: z.string().nullable(),
  completed: z.boolean(),
});
const scopedQueryPosition = mailboxScopedQuery.extend({
  ...pagePosition.shape,
  /** When the last page finished; absent on entries completed before it was recorded. */
  completedAt: z.iso.datetime().optional(),
  /** The discovery Run that committed the latest page; older checkpoints have no provenance. */
  runId: runShortcode.optional(),
  /** Emails retained from this search's pages; absent before it was recorded. */
  emailCount: z.number().int().nonnegative().optional(),
  /** All Gmail matches in committed pages; absent when older pages never counted them. */
  messageCount: z.number().int().nonnegative().optional(),
});
export type MailboxScopedPosition = z.infer<typeof scopedQueryPosition>;
/** Tokens move only after that page's acquisition and research dispatch succeed. */
export const mailboxCoverage = z.object({
  version: z.literal(1),
  baselineHistoryId: z.string().min(1),
  broad: pagePosition,
  scoped: z.array(scopedQueryPosition),
  history: z.object({
    historyId: z.string().min(1),
    pageToken: z.string().nullable(),
    targetHistoryId: z.string().nullable(),
  }),
});
export type MailboxCoverage = z.infer<typeof mailboxCoverage>;
/**
 * New targeted objectives do not reset broad or unchanged query coverage. An
 * unfinished query that is no longer a target (its charge was allocated, its
 * key format retired) is dropped so it cannot keep claiming pages; completed
 * ones stay so a returning target is not rescanned.
 */
export function mergeMailboxQueries(
  coverage: MailboxCoverage,
  queries: readonly MailboxScopedQuery[],
  scope: "roster" | "selection" = "roster",
): MailboxCoverage {
  const next = mailboxCoverage.parse(coverage);
  const current = new Set(queries.map((query) => query.key));
  const byKey = new Map(
    next.scoped
      .filter(
        (query) =>
          scope === "selection" || query.completed || current.has(query.key),
      )
      .map((query) => [query.key, query]),
  );
  for (const query of queries) {
    const prior = byKey.get(query.key);
    if (!prior || prior.query !== query.query)
      byKey.set(query.key, {
        ...query,
        pageToken: null,
        completed: false,
        messageCount: 0,
      });
  }
  next.scoped = [...byKey.values()];
  return next;
}

const mailboxHistoryEvent = z.object({
  sourceKey: z.string(),
  mailboxId: z.string(),
  historyId: z.string(),
  messageId: z.string(),
  threadId: z.string().nullable(),
  kind: z.enum([
    "message_added",
    "message_deleted",
    "labels_added",
    "labels_removed",
  ]),
  labelIds: z.array(z.string()),
});
const mailboxPage = z.object({
  messageIds: z.array(z.string()),
  /** Completed acquisition prefix; older frozen pages resume at their first message. */
  messageOffset: z.number().int().nonnegative().optional(),
  unrelatedCount: z.number().int().nonnegative().optional(),
  events: z.array(mailboxHistoryEvent),
  startCoverage: mailboxCoverage,
  nextCoverage: mailboxCoverage,
  /** The targeted search this page advanced. */
  scopedKey: z.string().min(1).optional(),
  broad: z.literal(true).optional(),
  broadListing: z
    .object({
      listed: z.number().int().nonnegative(),
      estimate: z.number().int().nonnegative().optional(),
    })
    .optional(),
  /**
   * Whether discovery continues after this page, decided against the full
   * coverage when the page was listed. A frozen page's coverage holds only the
   * positions it advances (`frozenMailboxPage`), so this cannot be re-derived
   * from it; pages frozen before this field re-derive it from their coverage.
   */
  more: z.boolean().optional(),
  /**
   * Retained sources across this page's attempts, saved before research
   * dispatch: a retry skips an Email whose import already completed, so its
   * own ingestion result would undercount the page.
   */
  retainedOrderMailIds: z.array(z.string().min(1)).optional(),
});
export type MailboxPage = z.infer<typeof mailboxPage>;
export const mailboxDiscoveryInput = z.object({
  /** Present only for Runs whose every handled Email has a durable handling receipt. */
  emailAuditVersion: z.literal(1).optional(),
  executionPolicy: z
    .enum(["classification_only", "import"])
    .default("classification_only"),
  mailboxId: z.string().min(1),
  scopedQueries: z.array(mailboxScopedQuery),
  /** Member-selected Vendors use only their searches and never the history lane. */
  controlled: controlledMailDateRange
    .extend({
      /** Absent on older requests, whose Run names their one Vendor. */
      vendorIds: z.array(vendorId).min(1).optional(),
      /** Every selected Vendor each search key serves. */
      queryVendors: z.record(z.string(), z.array(vendorId).min(1)).optional(),
      /** The selection only. The Run holds no account slot, so requests can queue. */
      vendorAccountId: vendorAccountId.optional(),
    })
    .optional(),
  /** A bounded member-triggered backfill step runs even when continuous history crawl is off. */
  backfillStep: z.literal(true).optional(),
});
/** A missing scope on retained work owns the whole mailbox until it is readmitted. */
export const HISTORICAL_MAIL_IMPORT_OFF = "historical_mail_import_off";
export const HISTORICAL_MAIL_IMPORT_OFF_LABEL =
  "Historical mailbox import is off";
export const BROAD_MAIL_DEFERRED_REASON =
  "Awaiting mailbox history classification";

export const MAIL_DISCOVERY_ADMISSION_WAIT = "mail_discovery_queued";
const mailboxDiscoveryScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("query"), key: z.string().min(1) }),
  z.object({
    kind: z.literal("mailbox"),
    /** Pins the cursor of an exclusive mailbox Run. */
    mode: z.enum(["new_mail", "broad"]).optional(),
  }),
]);
export type MailboxDiscoveryScope = z.infer<typeof mailboxDiscoveryScope>;
/**
 * Execution metadata any hosted Run may carry beside its own checkpoint. The
 * step executor, orphan recovery and member promotion own these keys, so every
 * checkpoint schema admits them and every checkpoint write keeps them.
 */
export const hostedRunExecutionProgress = z.object({
  /** When a member promoted this Run past quiet hours. */
  memberRequestedAt: z.string().nullish(),
  /** When the delayed continuation already queued for this Run runs. */
  deferredUntil: z.iso.datetime().optional(),
  orphanRecoveryAttemptedAt: z.iso.datetime().optional(),
  /** The stale `updatedAt` the last orphan recovery was sent for. */
  orphanRecoveryForUpdatedAt: z.string().optional(),
  orphanRecoveryGraceUntil: z.iso.datetime().optional(),
});
const hostedRunExecutionKeys = {
  memberRequestedAt: true,
  deferredUntil: true,
  orphanRecoveryAttemptedAt: true,
  orphanRecoveryForUpdatedAt: true,
  orphanRecoveryGraceUntil: true,
} as const satisfies Record<
  keyof typeof hostedRunExecutionProgress.shape,
  true
>;

export const mailboxDiscoveryProgress = z.object({
  ...hostedRunExecutionProgress.shape,
  attempt: z.number().int().nonnegative(),
  /** The next page's position, saved in step order by `discoveryStepSeq`. */
  discoveryStepCursor: z.json().nullable().optional(),
  discoveryStepSeq: z.number().int().nonnegative().optional(),
  /** The attempt whose completed handoff and cleanup finished. */
  hostedDiscoveryFinalizedAttempt: z.number().int().positive().optional(),
  /** Stable across page removal; the frozen query roster remains in Run input. */
  discoveryScope: mailboxDiscoveryScope.optional(),
  admissionClass: z.enum(["automatic", "recovery"]).optional(),
  /** A funding pause survives suspending acquisition. */
  historyPause: z
    .object({
      kind: z.literal("funding"),
      dispatchError: z.string().nullable(),
    })
    .optional(),
  /** FIFO demand exists only with the admission-wait failure code and live Run Pass. */
  admissionRequestedAt: z.iso.datetime().optional(),
  /** A frozen discovery checkpoint yields its slot while its database connection recovers. */
  databaseRetry: z
    .object({ failures: z.number().int().positive(), until: z.iso.datetime() })
    .optional(),
  /** A suspended slot holder waits on its Pass deadline. */
  slotYield: z.enum(["quiet_hours", "classification", "retry"]).optional(),
  /** Lost-vacancy recovery; does not alter admission priority or frozen work. */
  admissionRecovery: z
    .object({
      reason: z.enum(["capacity", "scope_busy", "broad_busy"]),
      checks: z.number().int().min(1).max(4),
      memberRequestedAt: z.string().optional(),
    })
    .optional(),
  /** An explicit budget raise releases admission, never the next funding check. */
  fundingReleasedAt: z.iso.datetime().optional(),
  phase: z.enum(["listing", "fetching", "completed", "failed", "paused"]),
  pagesDone: z.number().int().nonnegative().default(0),
  page: mailboxPage.optional(),
  saved: z.number().int().nonnegative().default(0),
  deleted: z.number().int().nonnegative().default(0),
  excluded: z.number().int().nonnegative().default(0),
  unrelated: z.number().int().nonnegative().default(0),
  events: z.number().int().nonnegative().default(0),
  droppedEvents: z.number().int().nonnegative().default(0),
});
export type MailboxDiscoveryProgress = z.infer<typeof mailboxDiscoveryProgress>;
/** Stateless relevance is resolved before original content enters a durable transcript. */
export const mailboxRelevanceDecision = z.object({
  classification: mailboxClassification,
  imageReadability: z
    .enum(["sufficient", "needs_detail", "unreadable"])
    .optional(),
  reason: z.string().optional(),
});
export type MailboxRelevanceDecision = z.infer<typeof mailboxRelevanceDecision>;

/** Model-copied literals for one Email's financial event; the host verifies each against the original. */
export const mailFinancialEventModelOutput = z.strictObject({
  kind: z.enum(["none", ...financialMailEventKindValues]),
  confidence: z.enum(["high", "medium", "low"]),
  amountText: z.string().max(80).nullable(),
  currency: currencyCode.nullable(),
  sourceAccountLabel: z.string().max(200).nullable(),
  providerEventId: z.string().max(200).nullable(),
  occurredOn: z.string().max(80).nullable(),
  counterpartyLabel: z.string().max(200).nullable(),
});
export type MailFinancialEventModelOutput = z.infer<
  typeof mailFinancialEventModelOutput
>;

/** Full normalized original context retained only after purchase relevance is resolved. */
export const retainedMailContent = z.object({
  snippet: z.string().nullable(),
  bodyText: z.string().nullable(),
  bodyHtml: z.string().nullable(),
  headers: z.record(z.string(), z.string()).optional(),
  labelIds: z.array(z.string()).optional(),
});
export type RetainedMailContent = z.infer<typeof retainedMailContent>;

/** Lifecycle event an Email records about a Purchase. */
export const mailEvent = z.enum([
  "confirmation",
  "shipped",
  "delivered",
  "cancelled",
  "refunded",
  "other",
]);
export type MailEvent = z.infer<typeof mailEvent>;

/**
 * A retained Email, named by its provider identity so a caller can correlate
 * it with its own mail connector (Gmail `messageId`; `threadId` is context).
 */
export const mailMessageRef = z.object({
  mailboxId: z.string().trim().min(1).max(320),
  messageId: z.string().trim().min(1).max(200),
});
export type MailMessageRef = z.infer<typeof mailMessageRef>;

/**
 * Retained Emails linking a supporting original to one a Mail import Run
 * admitted, judged pairwise along the path.
 */
export const mailAdmissionPath = z
  .array(mailMessageRef)
  .min(1)
  .max(3)
  .describe(
    "For an Email this Run has not admitted: the retained Emails in its mailbox that connect it to one the Run admitted, nearest the admitted Email first. Each must share an order, tracking or invoice identifier with the next (a shipping Email tying an admitted carrier notice's tracking number to this order number). Every Email on the path joins the Run as a supporting original.",
  );

/**
 * Evidence omissions in Mail triage's bounded view, supplied to the decision
 * model and exposed in previews without overriding its definite choice.
 */
const mailTriageIncompleteReason = z.enum([
  /** An amount, order/invoice number or receipt phrase fell outside the view,
   * or the body was clipped while cues past the scan bound went unchecked. */
  "purchase_cue_clipped",
  /** Body text or footer lines were omitted from the bounded view, even without
   * matching purchase-cue tokens. */
  "body_clipped",
  "attachments",
  /** Images carry the content and no readable text accompanies them. */
  "image_only",
  /** A cue-bearing link or image, or a structured-data block, was clipped. */
  "links_clipped",
  "images_clipped",
  "structured_data_clipped",
  /** The HTML compactor hit its own text bound. */
  "compactor_truncated",
  /** The normalizer keeps one text and one HTML body; this message had more. */
  "mime_parts_dropped",
  "headers_clipped",
]);
export type MailTriageIncompleteReason = z.infer<
  typeof mailTriageIncompleteReason
>;

export const mailTriagePreviewInput = mailMessageRef.extend({
  /** Pins the decision model; omitted samples the live traffic split. */
  decisionModel: supportedDecisionModelSchema.optional(),
});
export type MailTriagePreviewInput = z.infer<typeof mailTriagePreviewInput>;

const mailImageEvidence = z.object({
  attempted: z.number().int().nonnegative(),
  prepared: z.number().int().nonnegative(),
  supplied: z.number().int().nonnegative(),
  candidates: z.number().int().nonnegative(),
  sourceBytes: z.number().int().nonnegative(),
  requestBytes: z.number().int().nonnegative(),
  complete: z.boolean(),
  failures: z.array(z.string()),
  detailRetried: z.boolean(),
  imageReadability: mailboxRelevanceDecision.shape.imageReadability
    .unwrap()
    .nullable(),
  rawClassification: mailboxClassification.nullable(),
});
export type MailImageEvidence = z.infer<typeof mailImageEvidence>;

export const mailTriagePreviewOut = z.object({
  classification: mailboxClassification,
  stage: mailboxClassificationStage,
  reason: z.string(),
  /** The final deciding model, or null when no model ran. */
  model: z.string().nullable(),
  runId: runShortcode,
  triage: z.object({
    classification: mailboxClassification,
    stage: mailboxClassificationStage,
    reason: z.string(),
    model: supportedDecisionModelSchema.nullable(),
  }),
  relevance: mailboxRelevanceDecision.nullable(),
  imageEvidence: mailImageEvidence.nullable(),
  usage: z.object({
    calls: z.number().int().nonnegative(),
    accountingPending: z.boolean(),
    elapsedMs: z.number().nonnegative(),
    standardCost: aiCallCostFields.standardCost,
    chargedCost: aiCallCostFields.chargedCost,
  }),
  /** Null when the original had no readable body and no view was built. */
  view: z
    .object({
      bytes: z.number().int().nonnegative(),
      complete: z.boolean(),
      incompleteReasons: z.array(mailTriageIncompleteReason),
    })
    .nullable(),
});
export type MailTriagePreviewOut = z.infer<typeof mailTriagePreviewOut>;

/**
 * The purchase agent's output cap for an Email read. A read's serialized
 * response (text or HTML page, plus metadata) stays below it, so the agent
 * never cuts a read before its last line or total.
 */
export const MAIL_READ_RESPONSE_MAX_BYTES = 200_000;

/** Raw HTML page bound for `includeHtml` reads, measured JSON-escaped. */
export const MAIL_READ_HTML_PAGE_MAX_BYTES = 100_000;

export const mailReadInput = mailMessageRef.extend({
  attachmentId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("A provider attachment id from the message's attachment list."),
  includeHtml: z
    .boolean()
    .optional()
    .describe(
      "Return one page of the raw HTML body instead of the compact text. Omitted: only compact text.",
    ),
  byteOffset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "UTF-8 byte offset of the page to read: 0, or the previous page's nextByteOffset. Pages the compact body text, or the raw HTML with includeHtml.",
    ),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(MAIL_READ_HTML_PAGE_MAX_BYTES)
    .optional()
    .describe(
      `JSON-escaped UTF-8 bytes of raw HTML per page (includeHtml), default ${MAIL_READ_HTML_PAGE_MAX_BYTES}. A page always holds at least one whole character.`,
    ),
});
export type MailReadInput = z.infer<typeof mailReadInput>;

/** Compact text body bound, measured JSON-escaped; below MAIL_READ_RESPONSE_MAX_BYTES. */
export const MAIL_READ_TEXT_MAX_BYTES = 120_000;

/** Serialized bound for a compact read's images, and for its structured data. */
export const MAIL_READ_IMAGES_MAX_BYTES = 4_000;
export const MAIL_READ_STRUCTURED_MAX_BYTES = 4_000;

/**
 * Serialized link bound for a compact read. Click-tracking redirects run over
 * 1 KB each, so links past the bound are counted in `linksOmitted`. Members
 * reach them through includeHtml; a Run's coordinator, refused HTML, does not.
 */
export const MAIL_READ_LINKS_MAX_BYTES = 8_000;

/** Longer hrefs are click-tracking redirects, left out of compact reads. */
export const MAIL_READ_LINK_HREF_MAX_BYTES = 512;

const MAIL_ADDRESSING_HEADERS = new Set([
  "from",
  "to",
  "cc",
  "delivered-to",
  "reply-to",
  "sender",
]);

/** Any of these means the copy travelled through another mailbox first. */
export function isMailForwardingHeader(name: string): boolean {
  const key = name.toLowerCase();
  return (
    key.startsWith("x-forwarded-") ||
    key.startsWith("resent-") ||
    key === "x-google-original-from"
  );
}

/**
 * Addressing headers plus every forwarding header (prefix-matched, so a new
 * `x-forwarded-*` or `resent-*` form is never dropped) and any `also` names.
 * Transport headers (DKIM, ARC, Received) are kilobytes of noise to a reader,
 * while a dropped forwarding header would make a forwarded copy look direct.
 */
export function mailAttributionHeaders(
  headers: Record<string, string> | undefined,
  also: readonly string[] = [],
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers ?? {}).filter(
      ([name, value]) =>
        value.trim() !== "" &&
        (MAIL_ADDRESSING_HEADERS.has(name) ||
          isMailForwardingHeader(name) ||
          also.includes(name)),
    ),
  );
}

/** A row can describe a recommendation. Check it against the purchased variant. */
export const receiptImageContext = z.object({
  alt: z.string(),
  rowText: z.string().max(320).optional(),
});

/**
 * What a read returns: the body as compact text (HTML converted when the text
 * part is empty or poorer), or, when `includeHtml` pages it, one raw HTML page
 * in place of that text.
 */
const mailReadContent = z.object({
  snippet: z.string().nullable(),
  /** The hidden inbox summary before the visible body, from the HTML. */
  preheader: z.string().nullable().default(null),
  bodyText: z.string().nullable(),
  /** UTF-8 size of the whole compact body that `bodyText` pages. */
  textBytes: z.number().int().nullable().default(null),
  /** One raw HTML page, only when `includeHtml` asked for it. */
  bodyHtml: z.string().nullable(),
  /** Exact `byteOffset` of the next page of `bodyText` (or of the HTML page
   * when `includeHtml`); null at the end. */
  nextByteOffset: z.number().int().nullable(),
  headers: z.record(z.string(), z.string()).optional(),
  /** UTF-8 size of the stored HTML body. */
  htmlBytes: z.number().int().nullable(),
  /** `bodyText` was converted from the HTML body. */
  compacted: z.boolean(),
  /** More compact pages follow (`nextByteOffset`), the compact text lost
   * purchase evidence, or the HTML page is a fragment of the original. */
  truncated: z.boolean(),
  /** Cue-bearing links first, from the HTML body. */
  links: z.array(z.object({ href: z.string(), text: z.string() })).default([]),
  /** Links left out to keep the read under MAIL_READ_RESPONSE_MAX_BYTES. */
  linksOmitted: z.number().int().min(0).default(0),
  /** Content images (purchase-cue images first) with their exact `src`. */
  images: z.array(receiptImageContext.extend({ src: z.string() })).default([]),
  imagesOmitted: z.number().int().min(0).default(0),
  /** Whole JSON-LD or microdata blocks the HTML declares. */
  structuredData: z.array(z.string()).default([]),
  structuredDataOmitted: z.number().int().min(0).default(0),
  /** `headers` left out because they alone overflow the response cap. */
  headersOmitted: z.boolean().default(false),
  /** The body text or HTML page was cut further to fit the response cap;
   * an HTML read continues from `nextByteOffset`. */
  bodyShortened: z.boolean().default(false),
});
export type MailReadContent = z.infer<typeof mailReadContent>;

export const mailSearchInput = z.object({
  mailboxId: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .optional()
    .describe(
      "A connected mailbox's id exactly as mail_search (`mailboxes`) or mail_read returned it. Omit under a Mail import Run, which searches only its selected mailbox, or when one mailbox is connected.",
    ),
  query: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe(
      "Gmail search syntax, e.g. an order number or `from:shop.example`. Spam and Trash are always excluded. A Vendor-scoped Mail import ANDs it with the Vendor's sender scope, so it must be self-contained: balanced parentheses, braces and quotes, no leading or trailing OR/AND, and no backslash.",
    ),
  pageToken: z.string().min(1).max(2_000).optional(),
});
export type MailSearchInput = z.infer<typeof mailSearchInput>;

const mailFinancialReview = z.strictObject({
  transactionId: financialTransactionShortcode,
  reviewedAccountId: financialAccountShortcode,
  sourceAccountLabel: z.string().trim().min(1).max(320),
  reviewReason: z.string().trim().min(1).max(1_000),
});
const mailSettlementReview = z.strictObject({
  refundAmount: z
    .number()
    .finite()
    .negative()
    .refine(
      (amount) => Math.abs(amount * 100 - Math.round(amount * 100)) < 0.0000001,
      "Refund amount must be whole cents.",
    ),
  associations: z
    .array(mailFinancialReview)
    .min(1)
    .max(50)
    .refine(
      (rows) =>
        new Set(rows.map((row) => row.transactionId)).size === rows.length,
      "Refund references must be distinct.",
    ),
});
export type MailSettlementReview = z.infer<typeof mailSettlementReview>;
export const paymentNoticeMatch = z.strictObject({
  amountMinor: z.number().int().positive(),
  currency: z.literal("USD"),
  paymentDate: z.iso.date(),
  accountRule: z.enum(["card_last_four", "account_alias"]),
});

const reviewedMailAssociation = mailFinancialReview.extend({
  currentAccountId: financialAccountShortcode.nullable(),
  evidenceChecksum: sha256HexSchema,
  reviewedAt: z.iso.datetime(),
  transactionDeleted: z.boolean(),
  reviewedAccountDeleted: z.boolean(),
  accountChanged: z.boolean(),
});
export const mailFinancialAssociation = z.union([
  reviewedMailAssociation,
  reviewedMailAssociation
    .pick({
      transactionId: true,
      sourceAccountLabel: true,
      currentAccountId: true,
      evidenceChecksum: true,
      transactionDeleted: true,
      accountChanged: true,
    })
    .extend({
      proposedBy: z.literal("agent"),
      authority: z.literal("automatic"),
      matchedAccountId: financialAccountShortcode,
      matchedAccountDeleted: z.boolean(),
      matchedAt: z.iso.datetime(),
      match: paymentNoticeMatch,
    }),
]);
/**
 * Purchaser-identity evidence from a Member session: the order page of a
 * vendor account signed in in the calling member's own browser, quoting the
 * order id. Pi never supplies it.
 */
export const authenticatedPurchaserEvidence = z
  .object({
    kind: z.literal("authenticated_account"),
    url: z.url().max(DISTINCT_FROM_URL_MAX),
    quote: z.string().trim().min(1).max(DISTINCT_FROM_QUOTE_MAX),
  })
  .describe(
    "The order page of the vendor account signed in in your own browser: its url and a quote naming the order id. It proves you bought the order, so Cubby binds your Vendor Account. Omit unless you read that page yourself.",
  );

/** Why a related-looking Email records nothing (`dismissed_non_actionable`). */
export const mailDismissalCategory = z.enum([
  "review_request",
  "thank_you",
  "marketing",
  "account_notice",
  "statement_notice",
  "duplicate_echo",
  "other",
]);

const mailResolveDisposition = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("linked"),
      purchaseIds: z
        .array(purchaseShortcode)
        .min(1)
        .max(50)
        .refine(
          (ids) => new Set(ids).size === ids.length,
          "Purchase links must be distinct.",
        ),
      event: mailEvent,
      shipments: z
        .array(
          z.object({
            purchaseId: purchaseShortcode,
            shipments: z.array(shipmentEvidence).min(1).max(50),
          }),
        )
        .max(50)
        .optional()
        .describe(
          "Package observations from this exact Email, each assigned to one of purchaseIds. No money or inventory writes.",
        ),
      settlement: mailSettlementReview.optional(),
      via: mailAdmissionPath.optional(),
      purchaser: authenticatedPurchaserEvidence.optional(),
    })
    .refine(
      (value) =>
        value.shipments?.every((packet) =>
          value.purchaseIds.includes(packet.purchaseId),
        ) ?? true,
      {
        message: "Shipment packets must name a linked Purchase.",
        path: ["shipments"],
      },
    )
    .refine((value) => !value.settlement || value.event === "refunded", {
      message: "Settlement evidence requires a refunded lifecycle event.",
      path: ["settlement"],
    })
    .describe(
      "The Email records this lifecycle event of existing Purchases. Writes no Expenses.",
    ),
  z
    .strictObject({
      kind: z.literal("shipment"),
      shipmentId: shipmentShortcode,
    })
    .describe(
      "A carrier-only Email has already supplied its exact retained Shipment observation. Completes the Email without a Purchase, Expense or stock write.",
    ),
  z
    .object({
      kind: z.literal("financial"),
      transactionId: financialTransactionShortcode.optional(),
      reason: z.string().trim().min(1).max(1_000),
      review: z
        .strictObject({
          reviewedAccountId: financialAccountShortcode,
          sourceAccountLabel: z.string().trim().min(1).max(320),
        })
        .optional()
        .describe(
          "A member's review: the transaction's account and its label as the Email shows it. Member sessions and Mail import Runs omit it.",
        ),
    })
    .describe(
      "For an automatic card payment notice, omit review and optionally assert the posted card credit with transactionId. Cubby waits for both legs when they have yet to post. Other financial events require transactionId and a current member-accepted account review or the member’s explicit correction.",
    ),
  z
    .object({
      kind: z.literal("unresolved"),
      category: mailImportGapCategory.default("unknown"),
      reason: z.string().trim().min(1).max(1_000),
      waitingOn: mailImportWaitingOnOut
        .optional()
        .describe(
          "What an Evidence wait (missing_evidence) or a held source proves when it arrives, by public code: the bank charge (payment), the Purchase it would itemize or settle, the receipt identity, the order, or another Email. Required for missing_evidence. Name an order only when the evidence identifies it.",
        ),
      question: mailImportQuestion
        .optional()
        .describe(
          "purchaser: with identity_ambiguity, asks which member bought it. purchase_link: asks whether a source belongs to an existing Purchase or is a distinct Purchase; name the sole order and Vendor in waitingOn. When a Run leaves an Email open and a booked charge of its proven Vendor fits, Cubby asks this itself. These questions remain member-owned until explicitly answered.",
        ),
    })
    .describe(
      "An order Email whose Purchase cannot be established yet; the reason names the gap.",
    ),
  z
    .object({
      kind: z.literal("unrelated"),
      reason: z.string().trim().min(1).max(1_000),
    })
    .describe(
      "Member confirmation that an Email is unrelated. Cubby deletes its retained copy unless a reviewed decision or import already uses it.",
    ),
  z
    .strictObject({
      kind: z.literal("dismissed_non_actionable"),
      category: mailDismissalCategory,
      reason: z.string().trim().min(1).max(1_000),
    })
    .describe(
      "A confirmed false positive that records nothing: a review request, a thank-you without order details, an account, security or statement notice, or a duplicate echo of evidence Cubby already holds. Completes the Email with its outcome history, keeps the retained copy and classification so a member can reprocess it, and writes no Purchase, Shipment or money. Never use it for an order, payment, shipment, cancellation, return or refund.",
    ),
]);
/**
 * An Email's state as a caller read it: status, derived import outcome (null
 * before Cubby derives one), the Run it is stamped with, and the revision of its
 * newest recorded outcome, so a change within one outcome (a wait that now
 * names other evidence) also reads as changed.
 */
export const mailState = z.strictObject({
  status: emailStatus,
  outcome: emailImportOutcome.nullable(),
  runId: runShortcode.nullable(),
  revision: z.string().nullable(),
});
export const mailResolveInput = mailMessageRef.extend({
  checksum: sha256HexSchema.describe(
    "The checksum purchase_import_read.mail_read returned for this Email.",
  ),
  disposition: mailResolveDisposition,
  dryRun: z
    .boolean()
    .optional()
    .describe(
      "Preview both posted legs of a card-payment notice. Supply expected and omit _runExecution. The preview writes nothing.",
    ),
  expected: mailState
    .optional()
    .describe(
      "The Email's `state` as purchase_import_read.mail_read returned it. Required from a member session; a change since refuses MAIL_EVIDENCE_STALE with the current state.",
    ),
  _runExecution: purchaseImportRunExecution
    .optional()
    .describe(
      "operationId: one stable id per intended outcome; a retry with it replays the recorded result and a changed request under it refuses. Required when a Mail import Run agent or a Member session writes. runId: a Mail import Run agent's own delegated Run id, required from that agent; a member never sends it. run: the Run this batch already has, the runId an earlier resolve or a preparation returned; every resolve of one batch names it, so the batch keeps one Run. Without run Cubby opens a Run for this operation id (purchase_import_read.operation_status then reads it back by operationId alone; with run, name it there too).",
    ),
});
export type MailResolveInput = z.infer<typeof mailResolveInput>;

export const mailResolveOut = mailMessageRef.extend({
  /** The Run holding this resolve's receipt, when it carried an operation id. */
  runId: runShortcode.optional(),
  status: emailStatus,
  disposition: z.enum([
    "linked",
    "shipment",
    "financial",
    "unresolved",
    "unrelated",
    "dismissed_non_actionable",
  ]),
  shipmentId: shipmentShortcode.optional(),
  purchaseIds: z.array(purchaseShortcode),
  financialAssociations: z.array(mailFinancialAssociation),
  preview: z
    .strictObject({
      emailId: emailShortcode,
      transactionId: financialTransactionShortcode,
      matchedAccountId: financialAccountShortcode,
      fundingTransactionId: financialTransactionShortcode,
    })
    .optional(),
});
export const MAIL_ATTACHMENT_MAX_BYTES = 3 * 1024 * 1024;
/** A retained attachment's original bytes, read through `purchase_import_read.mail_read`. */
export const mailAttachmentOriginal = z.strictObject({
  attachmentId: z.string().min(1).max(200),
  filename: z.string().max(1_000),
  mimeType: z.string().regex(/^(?:application\/pdf|image\/[A-Za-z0-9.+-]+)$/u),
  checksum: sha256HexSchema,
  dataBase64: z.string().max(Math.ceil(MAIL_ATTACHMENT_MAX_BYTES / 3) * 4),
  markdownText: z.string().max(32_000).optional(),
});
export type MailAttachmentOriginal = z.infer<typeof mailAttachmentOriginal>;

/**
 * The text the purchase agent receives for a tool result: the result as JSON
 * with an original attachment's bytes moved out to media. The agent adapter
 * emits exactly this and the Email read cap measures exactly this.
 */
export function mailReadAgentText<
  T extends { originalAttachment?: MailAttachmentOriginal | undefined },
>(result: T): string {
  if (!result.originalAttachment) return JSON.stringify(result);
  const { dataBase64: _bytes, ...descriptor } = result.originalAttachment;
  return JSON.stringify({ ...result, originalAttachment: descriptor });
}

/**
 * `accepted`: an import accepted the Email as the Purchase's source.
 * `linked`: a reviewed link on one of its order events. Both are links;
 * Relevance and import outcome are separate facts (`entity_read` on email).
 */
const mailPurchaseAssociation = z.object({
  purchaseId: purchaseShortcode,
  purchaseDeleted: z.boolean(),
  kind: z.enum(["accepted", "linked"]),
});

/**
 * The live Run processing an Email: running, queued or paused, never retired
 * or deleted. A Run that ended (completed, failed or needs review) holds
 * nothing, and `purchase_import.mail_resolve` accepts the Email it left. The
 * Email's Run stamp, live or ended, stays `state.runId`.
 */
const mailHolder = z
  .object({ run: runShortcode, status: z.string() })
  .nullable()
  .default(null);

/** Shared eligibility for the ordinary Pi writer and its retained evidence. */
export const completeMailClaim = z.object({
  read: z.object({
    subject: z.string().nullable().optional(),
    boundToRun: z.literal(true),
    attachments: z.array(z.unknown()).length(0),
    content: z.object({
      preheader: z.string().nullable().optional(),
      bodyText: z.string().min(1),
      truncated: z.literal(false),
      nextByteOffset: z.null(),
      bodyShortened: z.literal(false),
      headersOmitted: z.literal(false),
      linksOmitted: z.literal(0),
      imagesOmitted: z.literal(0),
      structuredDataOmitted: z.literal(0),
    }),
  }),
});

export const mailReadOut = mailMessageRef.extend({
  /** The Email's EML- code: what purchase_import.email_import and purchase_import.email_purchase_decide take. */
  id: emailShortcode,
  threadId: z.string().nullable(),
  checksum: sha256HexSchema,
  sender: z.string().nullable(),
  subject: z.string().nullable(),
  receivedAt: z.iso.datetime().nullable(),
  content: mailReadContent,
  attachments: z.array(
    z.object({
      attachmentId: z.string(),
      filename: z.string(),
      mimeType: z.string(),
      checksum: z.string().nullable(),
    }),
  ),
  originalAttachment: mailAttachmentOriginal.optional(),
  /** True when Pi reads an Email its Mail import Run admitted. */
  boundToRun: z.boolean(),
  /** What a member session's `purchase_import.mail_resolve` names as `expected`. */
  state: mailState.optional(),
  heldBy: mailHolder,
  purchaseIds: z.array(purchaseShortcode).default([]),
  purchaseAssociations: z.array(mailPurchaseAssociation).default([]),
  acceptedSourceOrders: z
    .array(
      z.object({
        sourceOrderId: z.uuid(),
        /** Null when a deleted Purchase was accepted before observations named it. */
        purchaseId: purchaseShortcode.nullable(),
        purchaseDeleted: z.boolean(),
        source: importSourceIdentity,
      }),
    )
    .default([]),
  financialAssociations: z.array(mailFinancialAssociation).default([]),
});
export type MailReadOut = z.infer<typeof mailReadOut>;
export const mailSearchOut = z.object({
  status: z.enum(["ok", "mailbox_required", "gmail_reconnect_required"]),
  mailboxes: z.array(z.string()),
  messages: z.array(
    mailMessageRef.extend({
      /** With `checksum`, the exact selection purchase_import.email_import takes. */
      id: emailShortcode,
      checksum: sha256HexSchema,
      threadId: z.string().nullable(),
      classification: mailboxClassification.nullable(),
      status: emailStatus,
      sender: z.string().nullable(),
      subject: z.string().nullable(),
      receivedAt: z.iso.datetime().nullable(),
      /** Name the holder instead of calling its Email "not admitted". */
      heldBy: mailHolder,
    }),
  ),
  /** Matches whose evidence write lost a contention race; search again to retry. */
  retryableMessageIds: z.array(z.string()).default([]),
  nextPageToken: z.string().nullable(),
});

/** Stored execution evidence is separate from the Email's later state. */
export const discoveryEmailReceipt = z.object({
  id: emailShortcode,
  emailId: entityIdSchema("email"),
  sourceChecksum: z.string().nullable(),
  handledAt: z.iso.datetime(),
  observationId: z.uuid().nullable(),
  outcome: z.enum([
    "classified",
    "reused",
    "frozen",
    "removed",
    "excluded",
    "changed",
  ]),
  classification: mailboxClassification.nullable(),
  stage: mailboxClassificationStage.nullable(),
  ownershipAtExecution: z.object({
    memberId: ledgerPartyShortcode.nullable(),
    mailboxId: z.string(),
  }),
});
export const discoveryEmailAuditPage = z.object({
  coverage: z.enum(["complete", "incomplete"]),
  total: z.number().int().nonnegative(),
  nextCursor: z.number().int().nonnegative().nullable(),
  items: z.array(
    discoveryEmailReceipt.omit({ emailId: true, observationId: true }).extend({
      evidence: z.enum(["observation", "receipt"]),
      currentAvailability: z.enum([
        "available",
        "removed",
        "ownership_changed",
      ]),
      current: z
        .object({
          classification: mailboxClassification.nullable(),
          stage: mailboxClassificationStage.nullable(),
          status: emailStatus,
          checksum: z.string().nullable(),
        })
        .nullable(),
    }),
  ),
});

const QUERY_SAMPLE = 10;
/** A bounded view of a long query list: counts plus the first few entries. */
export const mailboxQueryListSummary = z.object({
  total: z.number().int().nonnegative(),
  sample: z.array(mailboxScopedQuery).max(QUERY_SAMPLE),
});
export const mailboxCoverageSummary = mailboxCoverage
  .omit({ scoped: true })
  .extend({
    scoped: z.object({
      total: z.number().int().nonnegative(),
      completed: z.number().int().nonnegative(),
      pending: z.number().int().nonnegative(),
      /** The next pending queries in search order. */
      nextPending: z.array(scopedQueryPosition).max(QUERY_SAMPLE),
    }),
  });
export const mailboxDiscoveryProgressSummary = mailboxDiscoveryProgress
  .omit({
    ...hostedRunExecutionKeys,
    discoveryStepCursor: true,
    discoveryStepSeq: true,
    hostedDiscoveryFinalizedAttempt: true,
    page: true,
    fundingReleasedAt: true,
    discoveryScope: true,
    admissionClass: true,
    admissionRequestedAt: true,
    admissionRecovery: true,
  })
  .extend({
    page: z
      .object({
        messageCount: z.number().int().nonnegative(),
        eventCount: z.number().int().nonnegative(),
      })
      .nullable(),
  });

export const summarizeQueryList = (
  queries: readonly MailboxScopedQuery[],
): z.infer<typeof mailboxQueryListSummary> => ({
  total: queries.length,
  sample: queries
    .slice(0, QUERY_SAMPLE)
    .map(({ key, query }) => ({ key, query })),
});
export const summarizeMailboxCoverage = ({
  scoped,
  ...coverage
}: MailboxCoverage): z.infer<typeof mailboxCoverageSummary> => {
  const pending = scoped.filter((query) => !query.completed);
  return {
    ...coverage,
    scoped: {
      total: scoped.length,
      completed: scoped.length - pending.length,
      pending: pending.length,
      nextPending: pending.slice(0, QUERY_SAMPLE),
    },
  };
};
export const summarizeDiscoveryProgress = ({
  page,
  ...progress
}: z.infer<typeof mailboxDiscoveryProgress>): z.infer<
  typeof mailboxDiscoveryProgressSummary
> =>
  mailboxDiscoveryProgressSummary.parse({
    ...progress,
    page: page
      ? { messageCount: page.messageIds.length, eventCount: page.events.length }
      : null,
  });

export {
  MAIL_SEARCH_STATE_LABEL,
  type MailSearchState,
} from "./mail-search-fields";

export type ScopedPositionIndex = {
  readonly byKeyQuery: ReadonlyMap<string, MailboxScopedPosition>;
  readonly completedByKeyQuery: ReadonlyMap<string, MailboxScopedPosition>;
};

export const scopedPositionKey = (key: string, query: string) =>
  `${key}\0${query}`;

/** Pre-index `coverage.scoped` once for O(1) repeated `currentScopedPositionFromIndex` lookups. */
export const indexScopedPositions = (
  coverage: MailboxCoverage | null,
): ScopedPositionIndex => {
  const byKeyQuery = new Map<string, MailboxScopedPosition>();
  const completedByKeyQuery = new Map<string, MailboxScopedPosition>();
  for (const entry of coverage?.scoped ?? []) {
    const composite = scopedPositionKey(entry.key, entry.query);
    if (!byKeyQuery.has(composite)) byKeyQuery.set(composite, entry);
    if (entry.completed && !completedByKeyQuery.has(composite))
      completedByKeyQuery.set(composite, entry);
  }
  return { byKeyQuery, completedByKeyQuery };
};

const scopedPositionWithReceipt = (
  position: MailboxScopedPosition | undefined,
  receipt: MailboxScopedPosition | undefined,
  completedPosition: (key: string) => MailboxScopedPosition | undefined,
): MailboxScopedPosition | undefined => {
  if (
    receipt &&
    !(
      position?.completedAt &&
      position.completedAt > (receipt.completedAt ?? "")
    )
  ) {
    const saved = completedPosition(receipt.key);
    return saved && !saved.runId && receipt.runId
      ? { ...saved, runId: receipt.runId }
      : (saved ?? receipt);
  }
  return position;
};

/** Same semantics as `currentScopedPosition`, using a pre-built `ScopedPositionIndex`. */
export const currentScopedPositionFromIndex = (
  index: ScopedPositionIndex,
  query: MailboxScopedQuery,
  completedSearches?: ReadonlyMap<string, MailboxScopedPosition>,
): MailboxScopedPosition | undefined => {
  const position = index.byKeyQuery.get(
    scopedPositionKey(query.key, query.query),
  );
  return scopedPositionWithReceipt(
    position,
    completedSearches?.get(query.query),
    (key) => index.completedByKeyQuery.get(scopedPositionKey(key, query.query)),
  );
};

/**
 * The stored position of a current search, or undefined. A changed query text
 * restarts the search (`mergeMailboxQueries`), so its old position is not it.
 */
export const currentScopedPosition = (
  coverage: MailboxCoverage | null,
  query: MailboxScopedQuery,
  completedSearches?: ReadonlyMap<string, MailboxScopedPosition>,
): MailboxScopedPosition | undefined => {
  const position = coverage?.scoped.find(
    (entry) => entry.key === query.key && entry.query === query.query,
  );
  return scopedPositionWithReceipt(
    position,
    completedSearches?.get(query.query),
    (key) =>
      coverage?.scoped.find(
        (entry) =>
          entry.key === key && entry.query === query.query && entry.completed,
      ),
  );
};

export const scopedPositionState = (
  position: MailboxScopedPosition | undefined,
): MailSearchState =>
  position?.completed
    ? "done"
    : position?.pageToken
      ? "in_progress"
      : "not_started";

/** `vendor:<uuid>:…` searches a known Vendor's senders; `merchant:`/`descriptor:` search an unmatched charge. */
const isVendorMailSearchKey = (key: string) => key.startsWith("vendor:");

const PENDING_SAMPLE = 5;
const searchCount = z.object({
  completed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
/** One mailbox's targeted-search progress over the current targets only. */
export const mailSearchProgress = z.strictObject({
  vendors: searchCount,
  charges: searchCount,
  senders: searchCount,
  /** The search part-way through its pages, if any. */
  inProgress: mailboxScopedQuery.nullable(),
  /** The next untouched searches in search order. */
  nextPending: z.array(mailboxScopedQuery).max(PENDING_SAMPLE),
});
export type MailSearchProgress = z.infer<typeof mailSearchProgress>;

export type MailSearchPriority = ReadonlyMap<
  string,
  { score: number } | { snoozed: true }
>;

/** Rank only existing targets. Preserve the order of page continuations.
 * Untouched queries return to current roster order when a charge gap closes. */
export function orderedMailSearches<Q extends MailboxScopedQuery>(
  coverage: MailboxCoverage | null,
  targets: readonly Q[],
  recentChargeKeys: readonly string[] = [],
  priorities?: MailSearchPriority,
) {
  const stored = new Map(
    (coverage?.scoped ?? []).map((entry, index) => [
      entry.key,
      { entry, index },
    ]),
  );
  const ranks = new Map(recentChargeKeys.map((key, index) => [key, index]));
  return targets
    .map((query, index) => {
      const saved = stored.get(query.key);
      const position =
        saved?.entry.query === query.query ? saved.entry : undefined;
      const state = scopedPositionState(position);
      const priority =
        state === "not_started"
          ? priorities?.get(scopedPositionKey(query.key, query.query))
          : undefined;
      const snoozed = priority !== undefined && "snoozed" in priority;
      const rank =
        state === "in_progress" ? -1 : (ranks.get(query.key) ?? ranks.size);
      return {
        query,
        state,
        snoozed,
        score: priority && "score" in priority ? priority.score : 0,
        rank,
        order: state === "in_progress" ? (saved?.index ?? index) : index,
      };
    })
    .sort(
      (a, b) =>
        Number(b.state === "in_progress") - Number(a.state === "in_progress") ||
        Number(a.snoozed) - Number(b.snoozed) ||
        b.score - a.score ||
        a.rank - b.rank ||
        a.order - b.order,
    );
}

export const summarizeMailSearchProgress = (
  coverage: MailboxCoverage | null,
  targets: readonly MailboxScopedQuery[],
  recentChargeKeys?: readonly string[],
  priorities?: MailSearchPriority,
): MailSearchProgress => {
  const states = orderedMailSearches(
    coverage,
    targets,
    recentChargeKeys,
    priorities,
  );
  const count = (kind: "vendor" | "charge" | "sender") => {
    const group = states.filter(({ query }) =>
      kind === "vendor"
        ? isVendorMailSearchKey(query.key)
        : kind === "sender"
          ? query.key.startsWith("sender:")
          : query.key.startsWith("merchant:") ||
            query.key.startsWith("descriptor:"),
    );
    return {
      completed: group.filter(({ state }) => state === "done").length,
      total: group.length,
    };
  };
  const inProgress =
    states.find(({ state }) => state === "in_progress")?.query ?? null;
  return {
    vendors: count("vendor"),
    charges: count("charge"),
    senders: count("sender"),
    inProgress,
    nextPending: states
      .filter(({ state, snoozed }) => state === "not_started" && !snoozed)
      .slice(0, PENDING_SAMPLE)
      .map(({ query }) => query),
  };
};

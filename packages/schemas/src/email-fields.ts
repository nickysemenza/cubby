import type { RecordStage as KernelStage } from "./field-provenance";
import { z } from "zod";
import {
  entityIdSchema,
  purchaseShortcode,
  shortcodeSchema,
} from "./identifier-fields.js";
import { shipmentEventKind as shipmentSignalStatus } from "./shipment-evidence.js";
import { shipmentCarrierFamily } from "./shipment-fields.js";

/**
 * Persisted import gaps distinguish missing facts from execution and member
 * choices. `missing_evidence` is an Evidence wait: open until the fact it
 * names arrives, never a member question. `identity_ambiguity` (identity or a
 * likely duplicate) and `member_decision` (a settlement conflict) are the
 * Member holds.
 */
export const mailImportGapCategory = z.enum([
  "missing_evidence",
  "invalid_extraction",
  "identity_ambiguity",
  "member_decision",
  "source_held",
  "transient_failure",
  "attempt_limit",
  "unknown",
]);

/** A typed member question an unresolved mail outcome asks. */
export const mailImportQuestion = z.enum(["purchaser", "purchase_link"]);

/** Retained content never grants import authorization. Historical policy stays unknown. */
const emailExecutionPolicy = z.enum(["classification_only", "import"]);
export type EmailExecutionPolicy = z.infer<typeof emailExecutionPolicy>;

/** Search-cache expiry is explicit, independent of unrelated metadata updates. */
const emailSearchOrigin = z.enum(["member_search", "discovery"]);
export type EmailSearchOrigin = z.infer<typeof emailSearchOrigin>;

/**
 * Normalized order numbers an Email prints (trimmed, leading `#` removed,
 * upper-cased), never a tracking number (`mail-rule-evidence.ts`).
 */
const emailOrderKeys = z.array(z.string().min(1));
export type EmailOrderKeys = z.infer<typeof emailOrderKeys>;
/** Carrier tracking numbers an Email prints, upper-cased without whitespace. */
const emailTrackingKeys = z.array(
  z.object({
    carrier: shipmentCarrierFamily.nullable(),
    number: z.string().min(1),
  }),
);
export type EmailTrackingKeys = z.infer<typeof emailTrackingKeys>;

/** Where a deterministic structured signal came from. */
const emailStructuredSignalSource = z.enum([
  "json_ld",
  "microdata",
  "carrier_email",
]);
/** A carrier-direct notification feed Cubby parses without a model. */
const emailCarrierFeed = z.enum([
  "usps_informed_delivery",
  "usps_expected_delivery",
  "ups_my_choice",
  "fedex_delivery_manager",
  "dhl_on_demand",
]);
export type EmailCarrierFeed = z.infer<typeof emailCarrierFeed>;
const signalText = z.string().trim().min(1).max(500);
/**
 * One parcel a schema.org `ParcelDelivery` or a carrier notification states.
 * `status` uses the Shipment event vocabulary; `null` when the source names none.
 */
const emailStructuredParcel = z.object({
  source: emailStructuredSignalSource,
  trackingNumber: signalText.nullable(),
  carrierName: signalText.nullable(),
  status: shipmentSignalStatus.nullable(),
  rawStatus: signalText.nullable(),
  /** Calendar day (YYYY-MM-DD) the source states the event happened. */
  eventDay: z.string().nullable(),
  expectedArrivalFrom: z.string().nullable(),
  expectedArrivalUntil: z.string().nullable(),
  trackingUrl: z.string().max(2000).nullable(),
  orderNumber: signalText.nullable(),
  items: z.array(signalText).max(50),
});
export type EmailStructuredParcel = z.infer<typeof emailStructuredParcel>;
/** A schema.org `Order` or `Invoice` an Email embeds. */
const emailStructuredOrder = z.object({
  source: emailStructuredSignalSource,
  kind: z.enum(["order", "invoice"]),
  orderNumber: signalText.nullable(),
  /** The schema.org status token, e.g. `OrderDelivered`, without its URL. */
  orderStatus: signalText.nullable(),
  merchantName: signalText.nullable(),
  /** Offers or line items the order lists; any means new purchase lines. */
  lineItemCount: z.number().int().nonnegative(),
  totalPrice: signalText.nullable(),
  currency: signalText.nullable(),
});
export type EmailStructuredOrder = z.infer<typeof emailStructuredOrder>;
/** A link whose anchor names tracking, kept for unwrapping and the operator view. */
const emailTrackingLinkCandidate = z.object({
  /** The href with secret-looking query values redacted. */
  href: z.string().max(2000),
  text: z.string().max(200),
  /** A known click-tracking wrapper that must be followed to its target. */
  wrapped: z.boolean(),
});
/**
 * Deterministic structured signals read from an Email's retained original at
 * `mailKeysChecksum`: schema.org markup, a carrier-direct feed's packages and
 * tracking-cue links. They are evidence hints; writers still verify them.
 */
export const emailStructuredSignals = z.object({
  version: z.literal(1),
  parcels: z.array(emailStructuredParcel).max(50),
  orders: z.array(emailStructuredOrder).max(20),
  carrierFeed: emailCarrierFeed.nullable(),
  /** A carrier digest that lists only letters or mailpieces, no parcel. */
  letterOnly: z.boolean(),
  trackingLinks: z.array(emailTrackingLinkCandidate).max(20),
  trackingLinksChecked: z.boolean().optional(),
  trackingIndexVersion: z.literal(2).optional(),
  amazonOrderKeyVersion: z.literal(1).optional(),
  /** Order-bound tracker evidence. Never treat these as printed mail keys. */
  resolvedTracking: z
    .array(
      z.object({
        order: z.string().min(1).max(100),
        number: z.string().min(1).max(40),
        carrier: shipmentCarrierFamily.nullable(),
      }),
    )
    .max(50)
    .optional(),
});
export type EmailStructuredSignals = z.infer<typeof emailStructuredSignals>;
/**
 * How many Mail import Runs admitted this Email at one evidence revision:
 * `revision` is its checksum, followed by `:<evidenceRevision>` when a sender,
 * accepted-order or retained-source recheck admitted it. A new revision
 * restarts the count; the bound applies per revision (`mail-run-membership.ts`).
 */
export const emailImportAttempts = z.object({
  revision: z.string().min(1),
  count: z.number().int().nonnegative(),
  /** Retries after a transient coordinator end; bounded apart from `count`. */
  transient: z.number().int().nonnegative().optional(),
});
export type EmailImportAttempts = z.infer<typeof emailImportAttempts>;

/**
 * How one Email relates to one Purchase, derived from stored evidence (ADR
 * 0011): an accepted import source or a reviewed link wins, then a live
 * suggestion, then a dismissal. Dismissing one order event never hides
 * another event of the same Email that still suggests the Purchase.
 */
export const emailPurchaseLinkState = z.enum([
  "linked",
  "suggested",
  "dismissed",
  "distinct",
]);
export type EmailPurchaseLinkState = z.infer<typeof emailPurchaseLinkState>;

/** What one row of an Email's Purchase evidence is (server SQL vocabulary). */
export const emailLinkEvidenceKind = z.enum([
  "accepted",
  "linked",
  "dismissed",
  "distinct",
  "suggested",
]);

/** The scope-relative state a list row shows; `none` is an Email with no pair in scope. */
export const emailLinkState = z.enum([
  "linked",
  "suggested",
  "dismissed",
  "distinct",
  "none",
]);
export type EmailLinkState = z.infer<typeof emailLinkState>;

export const EMAIL_LINK_STATE_LABEL = {
  linked: "Linked",
  suggested: "Suggested",
  dismissed: "Dismissed",
  distinct: "Marked distinct",
  none: "No Purchase match",
} as const satisfies Record<EmailLinkState, string>;

/**
 * Who proposed a reviewed Email↔Purchase link: a member in the app, an agent
 * session or Pi through `purchase_import.mail_resolve`, an import commit, or the suggestion
 * heuristic a member then accepted or dismissed. A dismissal keeps the
 * proposer, so a dismissed agent link stays measurable as an agent error.
 * Decisions recorded before this column existed are null.
 */
export const emailLinkProposer = z.enum([
  "member",
  "agent",
  "import",
  "heuristic",
]);
export type EmailLinkProposer = z.infer<typeof emailLinkProposer>;
export type EmailPurchaseDecisionValue = "linked" | "dismissed" | "distinct";

/**
 * What a mail import did with the Email, from accepted source facts, a
 * reviewed Purchase link and the newest retained outcome for its current
 * checksum; the holding Run's status only supplies `importing` (Run still
 * running, no outcome yet) and `failed` (Run ended without an outcome).
 * Processing `status: completed` alone never means imported.
 * - `imported`: an import accepted it as a Purchase source.
 * - `linked`: associated with existing Purchases or a financial transaction;
 *   a reviewed link at the current checksum settles an earlier unresolved
 *   outcome.
 * - `waiting`: unresolved, and Cubby re-runs it by itself (`automatic`).
 * - `needs_research`: unresolved; an agent researches it (`agent`).
 * - `needs_member`: only the member can decide (`human`): it is unresolved, or a
 *   review of its order is open, even when that order was accepted.
 * - `unresolved_exhausted`: unresolved after reaching the max retry cap without new evidence; settles out of the agent retry backlog until new evidence arrives.
 * - `unrelated`: the import judged it not a purchase.
 * - `not_imported`: no Run holds it and no outcome or source exists.
 */
export const emailImportOutcome = z.enum([
  "imported",
  "linked",
  "waiting",
  "needs_research",
  "needs_member",
  "unresolved_exhausted",
  "importing",
  "failed",
  "unrelated",
  "not_imported",
]);
export type EmailImportOutcome = z.infer<typeof emailImportOutcome>;
export const EMAIL_IMPORT_OUTCOME_DETAIL_LABEL = {
  imported: "Imported",
  linked: "Linked",
  waiting: "Waiting",
  needs_research: "Needs research",
  needs_member: "Needs you",
  unresolved_exhausted: "Unresolved (max attempts)",
  importing: "Importing",
  failed: "Import failed",
  unrelated: "Unrelated",
  not_imported: "Not imported",
} as const satisfies Record<EmailImportOutcome, string>;

/** The declared stage of each ordinary import outcome option. */
export const EMAIL_IMPORT_OUTCOME_STAGE = {
  imported: "done",
  linked: "done",
  waiting: "waiting",
  needs_research: "waiting",
  needs_member: "needs_you",
  unresolved_exhausted: "ended",
  importing: "working",
  failed: "stuck",
  unrelated: "ended",
  not_imported: "waiting",
} as const satisfies Record<EmailImportOutcome, KernelStage>;

/** The import's stage; the detailed outcome remains its own filter. */
const EMAIL_IMPORT_OUTCOME_LABEL = {
  imported: "Done",
  linked: "Done",
  waiting: "Waiting",
  needs_research: "Waiting",
  needs_member: "Needs you",
  unresolved_exhausted: "Ended",
  importing: "Working",
  failed: "Stuck",
  unrelated: "Ended",
  not_imported: "Waiting",
} as const satisfies Record<EmailImportOutcome, string>;

/**
 * Outcome stage label for a viewer. When another member owns the Email,
 * `needs_member` names that owner instead of addressing the viewer.
 */
export const emailImportOutcomeLabel = (
  outcome: EmailImportOutcome,
  ownerName?: string | null,
): string =>
  outcome === "needs_member" && ownerName
    ? `Needs ${ownerName}`
    : EMAIL_IMPORT_OUTCOME_LABEL[outcome];

/**
 * Who can settle the unresolved outcome. The Work queue may route a
 * researchable identity ambiguity through an agent before this member hold.
 * An Evidence wait reopens by itself when its `waitingOn` evidence is accepted.
 */
const mailImportGapExecutor = z.enum(["automatic", "agent", "human"]);
export type MailImportGapExecutor = z.infer<typeof mailImportGapExecutor>;
export const MAIL_IMPORT_GAP_EXECUTOR = {
  source_held: "automatic",
  transient_failure: "automatic",
  missing_evidence: "automatic",
  invalid_extraction: "agent",
  attempt_limit: "agent",
  unknown: "agent",
  identity_ambiguity: "human",
  member_decision: "human",
} as const satisfies Record<
  z.infer<typeof mailImportGapCategory>,
  MailImportGapExecutor
>;
export const MAIL_IMPORT_GAP_OUTCOME = {
  automatic: "waiting",
  agent: "needs_research",
  human: "needs_member",
} as const satisfies Record<MailImportGapExecutor, EmailImportOutcome>;

const plainDate = z.iso.date();

/**
 * What an unresolved Email waits on, and so what it proves once it arrives:
 * another Email (its order confirmation); an order number at a Vendor that no
 * Purchase holds yet; the bank charge the Email proves (`amountMinor` signed
 * as the bank transaction records it, posted within 14 days of `on`); the
 * Purchase it would itemize or settle; or the id-less receipt it matches
 * (Vendor, household date and printed total). Accepting that evidence
 * re-admits the waiting Email once per evidence revision.
 */
export const mailImportWaitingOn = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("email"), emailId: entityIdSchema("email") }),
  z.object({
    kind: z.literal("order"),
    orderId: z.string().min(1),
    vendorId: entityIdSchema("vendor").nullable(),
  }),
  z.object({
    kind: z.literal("payment"),
    amountMinor: z.number().int(),
    currency: z.string().length(3),
    on: plainDate,
    vendorId: entityIdSchema("vendor").nullable(),
    accountId: entityIdSchema("financialAccount").nullable(),
  }),
  z.object({
    kind: z.literal("purchase"),
    purchaseId: entityIdSchema("purchase"),
  }),
  z.object({
    kind: z.literal("receipt"),
    vendorId: entityIdSchema("vendor"),
    on: plainDate,
    totalMinor: z.number().int(),
  }),
]);

/** `mailImportWaitingOn` as a read shows it: public codes, never stored UUIDs. */
export const mailImportWaitingOnOut = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("email"), emailId: shortcodeSchema("email") }),
  z.object({
    kind: z.literal("order"),
    orderId: z.string().min(1),
    vendorId: shortcodeSchema("vendor").nullable(),
  }),
  z.object({
    kind: z.literal("payment"),
    amountMinor: z.number().int(),
    currency: z.string().length(3),
    on: plainDate,
    vendorId: shortcodeSchema("vendor").nullable(),
    accountId: shortcodeSchema("financialAccount").nullable(),
  }),
  z.object({
    kind: z.literal("purchase"),
    purchaseId: shortcodeSchema("purchase").nullable(),
  }),
  z.object({
    kind: z.literal("receipt"),
    vendorId: shortcodeSchema("vendor").nullable(),
    on: plainDate,
    totalMinor: z.number().int(),
  }),
]);

/**
 * The member-facing name of an open import gap: an Evidence wait or a Member hold.
 * When another member owns the Email, names the owner instead of addressing the viewer.
 */
export const mailImportGapLabel = (
  category: z.infer<typeof mailImportGapCategory>,
  ownerName?: string | null,
): string | null =>
  category === "missing_evidence"
    ? "Waiting for evidence"
    : category === "identity_ambiguity" || category === "member_decision"
      ? ownerName
        ? `${ownerName}'s call`
        : "Your call"
      : null;

/** The Email's import outcome with the reason a member or agent reads beside it. */
export const emailImportOutcomeDetail = z.object({
  outcome: emailImportOutcome,
  category: mailImportGapCategory.nullable(),
  executor: mailImportGapExecutor.nullable(),
  reason: z.string().nullable(),
  waitingOn: mailImportWaitingOnOut.nullable(),
  /** The Run that produced the outcome, or that holds the Email now. */
  runId: shortcodeSchema("run").nullable(),
});
export type EmailImportOutcomeDetail = z.infer<typeof emailImportOutcomeDetail>;

/** Per-outcome Email counts of one mail_import Run, derived from its target outcomes. */
export const mailRunOutcomeCounts = z.object({
  imported: z.number().int().nonnegative(),
  linked: z.number().int().nonnegative(),
  unrelated: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  needsResearch: z.number().int().nonnegative(),
  needsMember: z.number().int().nonnegative(),
});
export type MailRunOutcomeCounts = z.infer<typeof mailRunOutcomeCounts>;

/** One (Email, Purchase) pair as an Email list or detail read shows it. */
export const emailPurchaseLink = z
  .object({
    purchaseId: purchaseShortcode,
    state: emailPurchaseLinkState,
    /** Opaque basis used to reject stale link choices without exposing row IDs. */
    choiceBasis: z
      .string()
      .regex(/^v1:[a-f0-9]{64}$/u)
      .nullable(),
    /** An import accepted this Email as the Purchase's source; a review cannot undo it. */
    accepted: z.boolean(),
    /** The original changed after this pair was reviewed or accepted. */
    changedSinceReview: z.boolean(),
    /** Purchases whose link on the same order events a Link here would replace. */
    replacesPurchaseIds: z.array(purchaseShortcode),
    proposedBy: emailLinkProposer.nullable(),
    /** "PUR-… (Linked)": the pair's own state for the native generic list cell; agents read `state`. */
    label: z.string(),
  })
  .strict();
export type EmailPurchaseLink = z.infer<typeof emailPurchaseLink>;

export const emailPurchaseLinkLabel = (
  purchaseId: string,
  state: EmailPurchaseLinkState,
) => `${purchaseId} (${EMAIL_LINK_STATE_LABEL[state]})`;

export const emailProvider = z.enum(["gmail"]);

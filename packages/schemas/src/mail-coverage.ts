import { z } from "zod";
import { plainDate } from "./base-entity";
import { money } from "./money";

import {
  shortcodeSchema,
  ledgerPartyShortcode,
  runShortcode,
  purchaseShortcode,
  vendorAccountShortcode,
  vendorShortcode,
  emailShortcode,
} from "./identifiers";
import { runStatus } from "./run-fields";

/**
 * Mail coverage views, one per gap the member can act on: charges with no
 * order, order mail with no order, Vendors that can't be searched, and Runs.
 */
export const mailCoverageView = z.enum([
  "all",
  "charges",
  "order_mail",
  "cant_search",
  "runs",
]);
export type MailCoverageView = z.infer<typeof mailCoverageView>;

const count = z.number().int().nonnegative();

export const senderAttribution = z.strictObject({
  sender: z.string(),
  state: z.enum(["unmapped", "verified", "shared", "disputed", "excluded"]),
  origin: z.enum(["learned", "member"]).nullable(),
  vendorId: vendorShortcode.nullable(),
  vendors: z.array(z.object({ id: vendorShortcode, name: z.string() })),
  evidenceCount: count,
  evidence: z.array(
    z.object({
      emailId: emailShortcode,
      purchaseId: purchaseShortcode,
      vendorId: vendorShortcode,
      vendorName: z.string(),
    }),
  ),
});
export type SenderAttribution = z.infer<typeof senderAttribution>;

export const mailCoverageState = z.enum([
  "no_search_identity",
  "not_started",
  "in_progress",
  "no_matches",
  "matches_found",
  "complete",
]);
export type MailCoverageState = z.infer<typeof mailCoverageState>;

/**
 * Each search state's label, stage role and glyph. The glyph shape carries the
 * state on its own, so a cell never differs from its neighbour by colour alone.
 */
export const mailCoverageStatePresentation = {
  complete: { label: "Searched", role: "done", glyph: "filled" },
  matches_found: { label: "Mail found", role: "done", glyph: "ring" },
  no_matches: { label: "No mail", role: "done", glyph: "dash" },
  in_progress: { label: "Searching", role: "working", glyph: "half" },
  not_started: { label: "Not searched", role: "waiting", glyph: "hollow" },
  no_search_identity: {
    label: "Can't search",
    role: "needs_you",
    glyph: "dotted",
  },
} as const satisfies Record<
  MailCoverageState,
  {
    label: string;
    role: "done" | "working" | "waiting" | "needs_you";
    glyph: "filled" | "ring" | "dash" | "half" | "hollow" | "dotted";
  }
>;

const mailCoverageMailbox = z.strictObject({
  mailboxId: z.string(),
  memberId: ledgerPartyShortcode,
  memberName: z.string(),
  label: z.string(),
  enabled: z.boolean(),
  resumeEnabled: z.boolean().nullable(),
  canControl: z.boolean(),
});

export const mailCoverageRow = z.strictObject({
  key: z.string(),
  vendorId: vendorShortcode,
  vendorName: z.string(),
  vendorAccountId: vendorAccountShortcode.nullable(),
  vendorAccountName: z.string().nullable(),
  mailboxId: z.string(),
  memberId: ledgerPartyShortcode,
  searchTerms: z.array(z.string()),
  domains: z.array(z.string()),
  senderAddresses: z.array(z.string()),
  state: mailCoverageState,
  searchesCompleted: count,
  searchesTotal: count,
  searches: z.array(
    z.strictObject({
      query: z.string(),
      state: z.enum(["not_started", "in_progress", "complete"]),
      completedAt: z.iso.datetime().nullable(),
      runId: runShortcode.nullable(),
      queuePosition: count.nullable(),
    }),
  ),
  /** Why the Vendor has no search, and which fix unlocks one. */
  searchGap: z
    .strictObject({
      problem: z.string(),
      fix: z.enum(["attribute_sender", "add_identity", "add_sender"]),
    })
    .nullable(),
  queue: z.strictObject({
    state: z.enum(["running", "queued", "paused", "idle"]),
    position: count.nullable(),
    runId: runShortcode.nullable(),
    reason: z.string().nullable(),
  }),
  lastSearchedAt: z.iso.datetime().nullable(),
  controlledRun: z
    .strictObject({
      id: runShortcode,
      status: runStatus,
      queued: z.boolean(),
      phase: z.string().nullable(),
      from: plainDate.nullable(),
      to: plainDate.nullable(),
      imports: z.strictObject({
        running: count,
        paused: count,
        needsReview: count,
        failed: count,
        completed: count,
      }),
    })
    .nullable(),
  /** Known local sender/domain matches or attributed evidence, not a Gmail total. */
  scanned: count,
  classified: count,
  retained: count,
  linkedEmails: count,
  /** Linked Emails whose original content is still retained. */
  linkedRetainedEmails: count,
  /** Retained order Emails linked to no Purchase: order mail not yet imported. */
  unlinkedOrderEmails: count,
  /** Distinct linked Purchases; several Emails can link the same Purchase. */
  linkedPurchases: count,
  linkedPurchaseIds: z.array(purchaseShortcode),
  /**
   * The member's purchase charges with no Purchase whose merchant resolves to
   * this Vendor. Charges belong to the member, not a mailbox, so only the
   * member's first mailbox row carries them and row totals add up.
   */
  unallocatedCharges: z.strictObject({ count, amount: money }),
});

export const orderCoverageLead = z.strictObject({
  shopOrderId: shortcodeSchema("shopOrder"),
  vendorId: vendorShortcode.nullable(),
  vendorName: z.string().nullable(),
  vendorDomain: z.string().nullable(),
  placedDate: plainDate.nullable(),
  orderRef: z.string(),
  sourceKind: z.literal("shop_order"),
  memberId: ledgerPartyShortcode,
});
export type OrderCoverageLead = z.infer<typeof orderCoverageLead>;

export const mailCoverage = z.strictObject({
  orderCoverageLeads: z.array(orderCoverageLead),
  senderAttributions: z.array(senderAttribution),
  mailboxes: z.array(mailCoverageMailbox),
  rows: z.array(mailCoverageRow),
  discovery: z.array(
    z.strictObject({
      mailboxId: z.string(),
      lastPolledAt: z.iso.datetime().nullable(),
      newMailCatchupPending: z.boolean().nullable(),
      runId: runShortcode.nullable(),
      runStatus: runStatus.nullable(),
      searchesCompleted: count,
      searchesTotal: count,
      scanned: count,
      classified: count,
      retained: count,
      pending: count,
      unsettled: count,
      imported: count,
      sellerUnresolved: count,
    }),
  ),
  senderCoverage: z.array(
    z.strictObject({
      mailboxId: z.string(),
      sender: z.string(),
      attribution: senderAttribution,
      query: z.string(),
      state: z.enum(["not_started", "in_progress", "complete"]),
      completedAt: z.iso.datetime().nullable(),
      runId: runShortcode.nullable(),
      scanned: count,
      classified: count,
      retained: count,
      related: count,
      imported: count,
      linkedEmails: count,
      linkedPurchases: count,
      sellerUnresolved: count,
    }),
  ),
  /**
   * Merchants of the mailbox member's purchase charges with no Purchase that
   * resolve to no single Vendor, with the state of their merchant mail search.
   * Like row charges, only the member's first mailbox lists them.
   */
  unmatchedMerchants: z.array(
    z.strictObject({
      mailboxId: z.string(),
      key: z.string(),
      merchant: z.string(),
      charges: count,
      amount: money,
      candidates: z.array(z.object({ id: vendorShortcode, name: z.string() })),
      state: z.enum(["not_started", "in_progress", "complete"]),
      completedAt: z.iso.datetime().nullable(),
      runId: runShortcode.nullable(),
    }),
  ),
  /** Latest 50 per connected mailbox; discovery.sellerUnresolved is the full local count. */
  unresolvedEmails: z.array(
    z.strictObject({
      id: emailShortcode,
      mailboxId: z.string(),
      sender: z.string().nullable(),
      subject: z.string().nullable(),
      receivedAt: z.iso.datetime().nullable(),
    }),
  ),
});
export type MailCoverage = z.infer<typeof mailCoverage>;
export type MailCoverageRow = z.infer<typeof mailCoverageRow>;

/** Presentation of search progress and attribution, shared by coverage surfaces. */
export function mailCoverageLabel(value: string): string {
  const labels = {
    no_search_identity: "No search identity",
    not_started: "Waiting",
    in_progress: "Working",
    no_matches: "No matches",
    matches_found: "Matches found",
    complete: "Done",
    unmapped: "Unmapped",
    verified: "Verified",
    shared: "Shared",
    disputed: "Disputed",
    excluded: "Excluded",
    running: "Working",
    queued: "Waiting",
    paused: "Waiting",
    idle: "Done",
    paused_auth: "Needs you",
    paused_offline: "Waiting",
    needs_review: "Needs you",
    completed: "Done",
    failed: "Stuck",
    dispatch_failed: "Stuck",
    retried: "Ended",
    waiting_for_funding: "Waiting",
    listing: "Finding messages",
    fetching: "Reading messages",
  };
  return (
    Object.entries(labels).find(([key]) => key === value)?.[1] ??
    "Progress unavailable"
  );
}

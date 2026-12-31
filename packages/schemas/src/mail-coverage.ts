import { z } from "zod";
import { plainDate } from "./base-entity";
import { money } from "./money";

import {
  shortcodeSchema,
  ledgerPartyShortcode,
  runShortcode,
  type RunShortcode,
  purchaseShortcode,
  vendorAccountShortcode,
  vendorShortcode,
  emailShortcode,
} from "./identifiers";
import { runStatus } from "./run-fields";
import { syncActivityDay } from "./sync-activity";
import { ACTIVE_RUN_STATUSES } from "./values/client-constants";

/**
 * Mail coverage views, one per gap the member can act on: charges with no
 * order, order emails with no Purchase, Shop orders with no Purchase,
 * unknown senders, Vendors that can't be searched, and all Vendors.
 */
export const mailCoverageView = z.enum([
  "charges",
  "order_mail",
  "shop_orders",
  "unknown_senders",
  "cant_search",
  "all",
]);
export type MailCoverageView = z.infer<typeof mailCoverageView>;

/** Trailing household weeks covered by each row's `weeklyMail` sparkline. */
export const MAIL_COVERAGE_WEEKLY_WEEKS = 12;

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
  isSelf: z.boolean(),
  canControl: z.boolean(),
});

const mailCoverageSearch = z.strictObject({
  query: z.string(),
  state: z.enum(["not_started", "in_progress", "complete"]),
  completedAt: z.iso.datetime().nullable(),
  runId: runShortcode.nullable(),
  queuePosition: count.nullable(),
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
  searches: z.array(mailCoverageSearch),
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
  /**
   * Emails received per week for this Vendor and mailbox across the last 12
   * trailing household weeks, oldest first. Omitted when all 12 counts are zero.
   */
  weeklyMail: z.array(count).length(MAIL_COVERAGE_WEEKLY_WEEKS).optional(),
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

const mailCoverageSection = z.enum([
  "senderAttributions",
  "senderCoverage",
  "unmatchedMerchants",
  "orderCoverageLeads",
  "unresolvedEmails",
]);
export type MailCoverageSection = z.infer<typeof mailCoverageSection>;

export const mailCoverageInput = z.strictObject({
  /** Filter rows and discovery metrics to one mailbox. */
  mailboxId: z.string().min(1).optional(),
  /** Filter rows and order leads to one Vendor. */
  vendorId: vendorShortcode.optional(),
  /** Filter rows to one actionable coverage view. */
  view: mailCoverageView.optional(),
  /** Filter rows to one search coverage state. */
  state: mailCoverageState.optional(),
  /** Case-insensitive substring filter on Vendor name or search terms. */
  search: z.string().trim().min(1).max(200).optional(),
  /**
   * Optional secondary detail sections to include alongside `mailboxes`,
   * `discovery`, `rows`, and `summary`. Omitted on direct web calls returns
   * all sections; MCP defaults to `[]` so pages stay compact.
   */
  include: z.array(mailCoverageSection).optional(),
  /** Zero-based row offset for `rows` pagination (MCP publishes `cursor`). */
  offset: z.number().int().min(0).optional(),
  /** Maximum `rows` per page (MCP publishes `pageSize`). */
  limit: z.number().int().min(1).max(200).optional(),
  /** Cap secondary detail arrays and per-row `linkedPurchaseIds` when set. */
  detailLimit: z.number().int().min(0).max(200).optional(),
});
export type MailCoverageInput = z.infer<typeof mailCoverageInput>;

const mailCoverageSummary = z.strictObject({
  totalRows: count,
  rowsByState: z.strictObject({
    no_search_identity: count,
    not_started: count,
    in_progress: count,
    no_matches: count,
    matches_found: count,
    complete: count,
  }),
  /** Null when `senderAttributions` was not loaded in this scoped read. */
  senderAttributionCount: count.nullable(),
  senderCoverageCount: count,
  unmatchedMerchantCount: count,
  orderCoverageLeadCount: count,
  unresolvedEmailCount: count,
  /** Secondary sections omitted by `include` or capped by `detailLimit`. */
  truncatedSections: z.array(mailCoverageSection),
});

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
      /** Targeted searches finished per household day over the last SYNC_ACTIVITY_DAYS. */
      searchDays: z.array(syncActivityDay),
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
  summary: mailCoverageSummary.optional(),
  totalCount: count.optional(),
  nextOffset: count.nullable().optional(),
});
export type MailCoverage = z.infer<typeof mailCoverage>;
export type MailCoverageRow = z.infer<typeof mailCoverageRow>;

/** Why a Vendor has no mailbox rows, in the words every client shows. */
export const vendorMailSearchNotice = {
  generic_brand:
    "Generic / Unbranded is a Brand only and has no order-mail searches.",
  no_search_terms:
    "No Mail searches: add a verified order Email sender or a website.",
  no_mailbox: "No member has connected a Google mailbox.",
} as const;

/**
 * One Vendor in one mailbox: the coverage row without what a Vendor's own page
 * already shows (its account, purchases and charges). It names no place in the
 * mailbox's queue, which only the household-wide read can rank.
 */
const vendorMailSearchRow = mailCoverageRow
  .pick({
    key: true,
    vendorId: true,
    vendorName: true,
    mailboxId: true,
    memberId: true,
    searchTerms: true,
    state: true,
    searchesCompleted: true,
    searchesTotal: true,
    queue: true,
    lastSearchedAt: true,
    controlledRun: true,
    scanned: true,
    unlinkedOrderEmails: true,
  })
  .extend({
    searches: z.array(
      mailCoverageSearch
        .omit({ queuePosition: true })
        .extend({
          /** Emails this search kept; null before searches recorded it. */
          emailCount: count.nullable(),
        })
        .strip(),
    ),
  })
  .strip();

export const vendorMailSearch = z.strictObject({
  notice: z.enum(["generic_brand", "no_search_terms", "no_mailbox"]).nullable(),
  mailboxes: z.array(mailCoverageMailbox),
  rows: z.array(vendorMailSearchRow),
});
export type VendorMailSearch = z.infer<typeof vendorMailSearch>;
export type VendorMailSearchRow = z.infer<typeof vendorMailSearchRow>;

type MailCoverageRowViewShape = Pick<
  MailCoverageRow,
  "state" | "unallocatedCharges" | "unlinkedOrderEmails" | "queue"
> & {
  controlledRun: MailCoverageRow["controlledRun"];
};

/** Whether a coverage row belongs to a given actionable coverage view. */
export function mailCoverageRowInView(
  row: MailCoverageRowViewShape,
  view: MailCoverageView,
): boolean {
  switch (view) {
    case "all":
      return true;
    case "charges":
      return row.unallocatedCharges.count > 0;
    case "order_mail":
      return row.unlinkedOrderEmails > 0;
    case "cant_search":
      return row.state === "no_search_identity";
    case "shop_orders":
    case "unknown_senders":
      return false;
  }
}

const controlledRunHasProblem = (row: MailCoverageRowViewShape) =>
  row.controlledRun !== null &&
  (row.controlledRun.imports.failed > 0 ||
    row.controlledRun.imports.needsReview > 0 ||
    ["failed", "dispatch_failed", "paused_auth"].includes(
      row.controlledRun.status,
    ));

const mailCoverageRowUrgency = (row: MailCoverageRowViewShape) =>
  row.unallocatedCharges.count
    ? 0
    : row.unlinkedOrderEmails
      ? 1
      : controlledRunHasProblem(row)
        ? 2
        : row.state === "no_search_identity"
          ? 3
          : row.queue.state === "running" || row.queue.state === "queued"
            ? 4
            : row.state === "in_progress" || row.state === "not_started"
              ? 5
              : 6;

type MailCoverageRowUrgencyShape = MailCoverageRowViewShape &
  Pick<MailCoverageRow, "key" | "vendorName">;

/** Rows the member can act on first: money, then mail, then blocked searches. */
export function compareMailCoverageRowsByUrgency(
  a: MailCoverageRowUrgencyShape,
  b: MailCoverageRowUrgencyShape,
): number {
  return (
    mailCoverageRowUrgency(a) - mailCoverageRowUrgency(b) ||
    b.unallocatedCharges.amount - a.unallocatedCharges.amount ||
    b.unlinkedOrderEmails - a.unlinkedOrderEmails ||
    a.vendorName.localeCompare(b.vendorName) ||
    a.key.localeCompare(b.key)
  );
}

/**
 * The Run working in a mailbox for this Vendor, or the one that needs a
 * member, in the words every client shows. Null when neither is true.
 */
export function mailSearchActivity(
  row: Pick<MailCoverageRow, "controlledRun" | "queue">,
): {
  label: string;
  problem: boolean;
  run: { id: RunShortcode; label: string } | null;
  reason: string | null;
} | null {
  const controlled = row.controlledRun;
  if (controlled) {
    const { imports, status } = controlled;
    const stuck =
      imports.failed > 0 || status === "failed" || status === "dispatch_failed";
    const problem =
      stuck || imports.needsReview > 0 || status === "paused_auth";
    if (
      problem ||
      controlled.queued ||
      imports.running > 0 ||
      imports.paused > 0 ||
      ACTIVE_RUN_STATUSES.some((active) => active === status)
    )
      return {
        label: problem
          ? stuck
            ? "Import stuck"
            : "Needs review"
          : controlled.queued
            ? "Import queued"
            : imports.running > 0
              ? "Importing"
              : mailCoverageLabel(status),
        problem,
        run: {
          id: controlled.id,
          label: mailCoverageLabel(controlled.phase ?? status),
        },
        reason: null,
      };
  }
  if (row.queue.state !== "running") return null;
  return {
    label: "Searching now",
    problem: false,
    run: row.queue.runId
      ? { id: row.queue.runId, label: mailCoverageLabel(row.queue.state) }
      : null,
    reason: row.queue.reason,
  };
}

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

import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type {
  MailCoverage,
  MailCoverageRow,
  MailCoverageView,
} from "@cubby/schemas/mail-coverage";
import { CONTROLLED_MAIL_MAX_VENDORS } from "@cubby/schemas/mail-coverage-control";
import type { RowSelectionState } from "@tanstack/react-table";

import { householdLocalDate } from "~/lib/household-date";
import { formatCount, formatCurrency } from "~/lib/number-format";

export type MailCoverageMailbox = MailCoverage["mailboxes"][number];
/** What search status, counts and controlled import read of a row, on any page. */
export type MailSearchRow = Pick<
  MailCoverageRow,
  | "vendorId"
  | "vendorName"
  | "mailboxId"
  | "memberId"
  | "searchTerms"
  | "searchesCompleted"
  | "searchesTotal"
  | "queue"
  | "lastSearchedAt"
  | "controlledRun"
>;
export type MailCoverageDiscovery = MailCoverage["discovery"][number];
export type MailCoverageSenderRow = MailCoverage["senderCoverage"][number];
export type MailCoverageMerchantRow =
  MailCoverage["unmatchedMerchants"][number];

/** Order of tabs on the Mail view; fall-through opens the first non-empty one. */
const MAIL_VIEW_ORDER = [
  "charges",
  "order_mail",
  "shop_orders",
  "unknown_senders",
  "cant_search",
  "all",
] as const satisfies readonly MailCoverageView[];

export const MAIL_VIEWS: readonly {
  key: MailCoverageView;
  label: string;
  description: string;
  emptyTitle: string;
  emptyDescription: string;
}[] = [
  {
    key: "charges",
    label: "Charges",
    description: "Card charges with no linked Purchase.",
    emptyTitle: "Nothing needs you here",
    emptyDescription: "Every card charge has a linked Purchase.",
  },
  {
    key: "order_mail",
    label: "Order emails",
    description: "Vendors with order emails not linked to a Purchase.",
    emptyTitle: "Nothing needs you here",
    emptyDescription: "Every retained order email is linked to a Purchase.",
  },
  {
    key: "shop_orders",
    label: "Shop orders",
    description: "Shop orders with no linked Purchase.",
    emptyTitle: "Nothing needs you here",
    emptyDescription: "Every Shop order is linked to a Purchase.",
  },
  {
    key: "unknown_senders",
    label: "Unknown senders",
    description: "Order email senders not yet matched to a Vendor.",
    emptyTitle: "Nothing needs you here",
    emptyDescription: "Every order email sender is matched to a Vendor.",
  },
  {
    key: "cant_search",
    label: "Can't search",
    description: "Vendors with no website or sender address to search.",
    emptyTitle: "Nothing needs you here",
    emptyDescription: "Every Vendor has a website or sender to search.",
  },
  {
    key: "all",
    label: "All Vendors",
    description: "Every Vendor, gaps first.",
    emptyTitle: "No Vendors",
    emptyDescription: "Connect Gmail in Settings to see Mail coverage.",
  },
];

/**
 * Opens on Charges; when Charges is empty and the URL names no tab, falls
 * through to the next tab that has rows.
 */
export function resolveActiveMailView(
  requested: MailCoverageView | undefined,
  counts: Readonly<Record<MailCoverageView, number>>,
): MailCoverageView {
  if (requested) return requested;
  for (const view of MAIL_VIEW_ORDER) {
    if (counts[view] > 0) return view;
  }
  return "charges";
}

export type Selection =
  | { kind: "row"; key: string; address?: string }
  | { kind: "batch"; mailboxId: string }
  | { kind: "sender"; mailboxId: string; sender: string }
  | { kind: "merchant"; mailboxId: string; merchantKey: string };

export type ChargeGapRow =
  | {
      kind: "vendor";
      id: string;
      row: MailCoverageRow;
      memberId: LedgerPartyShortcode;
      mailboxId: string;
      label: string;
      chargeCount: number;
      chargeAmount: number;
      unlinkedOrderEmails: number;
    }
  | {
      kind: "merchant";
      id: string;
      merchant: MailCoverageMerchantRow;
      memberId: LedgerPartyShortcode | null;
      mailboxId: string;
      label: string;
      chargeCount: number;
      chargeAmount: number;
      unlinkedOrderEmails: 0;
    };

export interface ControlledMailDraft {
  from: string;
  to: string;
  previewEnabled: boolean;
  revision: number;
}

export function initialControlledMailDraft(): ControlledMailDraft {
  return {
    from: "",
    to: householdLocalDate(),
    previewEnabled: false,
    revision: 0,
  };
}

export function initialBatchControlledMailDraft(): ControlledMailDraft {
  return {
    from: "",
    to: householdLocalDate(),
    previewEnabled: true,
    revision: 0,
  };
}

function isSelectableCoverageRow(
  row: MailCoverageRow,
  mailboxById: ReadonlyMap<string, MailCoverageMailbox>,
): boolean {
  if (row.searchesTotal <= 0) return false;
  const mailbox = mailboxById.get(row.mailboxId);
  return mailbox ? mailbox.canControl : false;
}

export function selectionDisabledReason(
  row: MailCoverageRow,
  {
    isSelected,
    mailboxById,
    anchoredMailboxId,
    selectedVendorIds,
  }: {
    isSelected: boolean;
    mailboxById: ReadonlyMap<string, MailCoverageMailbox>;
    anchoredMailboxId: string | null;
    selectedVendorIds: ReadonlySet<string>;
  },
): string | null {
  if (isSelected) return null;
  if (row.searchesTotal <= 0) {
    return "No website or order sender to search";
  }
  const mailbox = mailboxById.get(row.mailboxId);
  if (mailbox && !mailbox.canControl) {
    return `Only ${mailbox.memberName} can run imports on this mailbox`;
  }
  if (anchoredMailboxId && row.mailboxId !== anchoredMailboxId) {
    const anchoredLabel =
      mailboxById.get(anchoredMailboxId)?.label ?? "current mailbox";
    return `Clear selection to switch from ${anchoredLabel}`;
  }
  if (selectedVendorIds.has(row.vendorId)) {
    return `${row.vendorName} is already selected`;
  }
  if (selectedVendorIds.size >= CONTROLLED_MAIL_MAX_VENDORS) {
    return `Limit of ${formatCount(CONTROLLED_MAIL_MAX_VENDORS)} Vendors per batch reached`;
  }
  return null;
}

/**
 * Enforces searchability, mailbox control, single-mailbox anchoring, distinct
 * Vendor deduplication, and the 20-Vendor batch cap on any candidate selection.
 */
export function normalizeVendorRowSelection(
  candidate: RowSelectionState,
  orderedRows: readonly MailCoverageRow[],
  mailboxById: ReadonlyMap<string, MailCoverageMailbox>,
  options?: {
    current?: RowSelectionState;
    preferredMailboxId?: string | null;
  },
): RowSelectionState {
  const rowByKey = new Map(orderedRows.map((row) => [row.key, row]));
  const current = options?.current;
  const preferredMailboxId = options?.preferredMailboxId ?? null;

  let anchorMailboxId: string | null = null;
  if (
    preferredMailboxId &&
    Object.entries(candidate).some(([key, selected]) => {
      if (!selected) return false;
      const row = rowByKey.get(key);
      return (
        row !== undefined &&
        row.mailboxId === preferredMailboxId &&
        isSelectableCoverageRow(row, mailboxById)
      );
    })
  ) {
    anchorMailboxId = preferredMailboxId;
  } else {
    for (const row of orderedRows) {
      if (candidate[row.key] && isSelectableCoverageRow(row, mailboxById)) {
        anchorMailboxId = row.mailboxId;
        break;
      }
    }
  }
  if (!anchorMailboxId) return {};

  const seenVendors = new Set<string>();
  const next: RowSelectionState = {};

  const tryAdd = (row: MailCoverageRow) => {
    if (row.mailboxId !== anchorMailboxId) return;
    if (!isSelectableCoverageRow(row, mailboxById)) return;
    if (seenVendors.has(row.vendorId)) return;
    if (seenVendors.size >= CONTROLLED_MAIL_MAX_VENDORS) return;
    seenVendors.add(row.vendorId);
    next[row.key] = true;
  };

  // Preserve already-selected rows first so adding a row higher in the table
  // never evicts an existing selection when near the 20-Vendor cap.
  if (current) {
    for (const row of orderedRows) {
      if (current[row.key] && candidate[row.key]) {
        tryAdd(row);
      }
    }
  }
  for (const row of orderedRows) {
    if (candidate[row.key] && !next[row.key]) {
      tryAdd(row);
    }
  }
  return next;
}

export function selectedDistinctVendorRows(
  orderedRows: readonly MailCoverageRow[],
  selection: RowSelectionState,
): MailCoverageRow[] {
  const seenVendors = new Set<string>();
  const selected: MailCoverageRow[] = [];
  for (const row of orderedRows) {
    if (!selection[row.key]) continue;
    if (seenVendors.has(row.vendorId)) continue;
    seenVendors.add(row.vendorId);
    selected.push(row);
  }
  return selected;
}

export function selectTargetMailboxRows(
  visibleRows: readonly MailCoverageRow[],
  current: RowSelectionState,
  mailboxById: ReadonlyMap<string, MailCoverageMailbox>,
  anchoredMailboxId: string | null,
  selectedVendorIds: ReadonlySet<string>,
): {
  targetMailboxId: string | null;
  selectAllSelection: RowSelectionState;
  deselectVisibleSelection: RowSelectionState;
  visibleTargetVendorCount: number;
  visibleSelectedCount: number;
  addableVisibleCount: number;
} {
  const targetMailboxId =
    anchoredMailboxId ??
    visibleRows.find((row) => isSelectableCoverageRow(row, mailboxById))
      ?.mailboxId ??
    null;

  const currentSelected: RowSelectionState = {};
  for (const [key, selected] of Object.entries(current)) {
    if (selected) currentSelected[key] = true;
  }

  if (!targetMailboxId) {
    return {
      targetMailboxId: null,
      selectAllSelection: currentSelected,
      deselectVisibleSelection: currentSelected,
      visibleTargetVendorCount: 0,
      visibleSelectedCount: 0,
      addableVisibleCount: 0,
    };
  }

  const visibleRowKeys = new Set<string>();
  const visibleTargetVendors = new Set<string>();
  const visibleSelectedVendors = new Set<string>();

  for (const row of visibleRows) {
    visibleRowKeys.add(row.key);
    if (row.mailboxId !== targetMailboxId) continue;
    if (!isSelectableCoverageRow(row, mailboxById)) continue;
    visibleTargetVendors.add(row.vendorId);
    if (currentSelected[row.key]) {
      visibleSelectedVendors.add(row.vendorId);
    }
  }

  const selectAllSelection: RowSelectionState = { ...currentSelected };
  const seenVendors = new Set<string>(selectedVendorIds);
  for (const vendorId of visibleSelectedVendors) {
    seenVendors.add(vendorId);
  }

  let addableVisibleCount = 0;
  for (const row of visibleRows) {
    if (row.mailboxId !== targetMailboxId) continue;
    if (!isSelectableCoverageRow(row, mailboxById)) continue;
    if (seenVendors.has(row.vendorId)) continue;
    if (seenVendors.size >= CONTROLLED_MAIL_MAX_VENDORS) break;
    seenVendors.add(row.vendorId);
    selectAllSelection[row.key] = true;
    addableVisibleCount += 1;
  }

  const deselectVisibleSelection: RowSelectionState = {};
  for (const key of Object.keys(currentSelected)) {
    if (!visibleRowKeys.has(key)) {
      deselectVisibleSelection[key] = true;
    }
  }

  return {
    targetMailboxId,
    selectAllSelection,
    deselectVisibleSelection,
    visibleTargetVendorCount: visibleTargetVendors.size,
    visibleSelectedCount: visibleSelectedVendors.size,
    addableVisibleCount,
  };
}

export function sameRowSelection(
  a: RowSelectionState,
  b: RowSelectionState,
): boolean {
  const aKeys = Object.keys(a).filter((key) => a[key]);
  const bKeys = Object.keys(b).filter((key) => b[key]);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => Boolean(b[key]));
}

/** Days on either side of a Shop order date when searching mail for it. */
export const SHOP_ORDER_SEARCH_WINDOW_DAYS = 2;

/** Round dollar charge totals to integer cents so IEEE-754 sums never leak extra digits. */
export const formatChargeCurrency = (value: number): string =>
  formatCurrency(Math.round(value * 100) / 100, 2, { fixedCents: true });

export const needsAttribution = (row: MailCoverageSenderRow): boolean =>
  row.attribution.state === "unmapped" || row.attribution.state === "disputed";

/** The account's own label, without the Vendor name it repeats. */
export const accountLabel = (row: MailCoverageRow): string =>
  row.vendorAccountName?.startsWith(`${row.vendorName} · `)
    ? row.vendorAccountName.slice(row.vendorName.length + 3)
    : (row.vendorAccountName ?? "Account");

export const coverageVendors = (coverage: MailCoverage) => [
  ...new Map(
    coverage.rows.map((row) => [
      row.vendorId,
      { id: row.vendorId, name: row.vendorName },
    ]),
  ).values(),
];

export const queueLabel = (
  row: Pick<MailCoverageRow, "queue">,
): string | null =>
  row.queue.state === "running"
    ? "Running now"
    : row.queue.state === "queued"
      ? row.queue.position === null
        ? "Waiting"
        : `Next · #${formatCount(row.queue.position)}`
      : row.queue.state === "paused"
        ? "Paused"
        : null;

/** Controlled work follows the member's Run; automatic discovery follows its windows. */
export const mailCoverageRefetchInterval = (
  coverage:
    | {
        rows: readonly Pick<MailCoverageRow, "controlledRun" | "queue">[];
        discovery?: readonly Pick<MailCoverageDiscovery, "runStatus">[];
      }
    | undefined,
): number | false => {
  if (
    coverage?.rows.some(
      ({ controlledRun }) =>
        controlledRun &&
        ((!controlledRun.queued && controlledRun.status === "running") ||
          controlledRun.imports.running > 0),
    )
  ) {
    return 30_000;
  }
  return coverage?.discovery?.some((row) => row.runStatus === "running") ||
    coverage?.rows.some((row) => row.queue.state === "running")
    ? 30_000
    : false;
};

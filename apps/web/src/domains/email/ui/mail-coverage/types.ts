import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type {
  MailCoverage,
  MailCoverageRow,
  MailCoverageView,
} from "@cubby/schemas/mail-coverage";

import { householdLocalDate } from "~/lib/household-date";
import { formatCount, formatCurrency } from "~/lib/number-format";

export type MailCoverageMailbox = MailCoverage["mailboxes"][number];
export type MailCoverageDiscovery = MailCoverage["discovery"][number];
export type MailCoverageSenderRow = MailCoverage["senderCoverage"][number];
export type MailCoverageMerchantRow =
  MailCoverage["unmatchedMerchants"][number];

/** Order of tabs on the Mail view; fall-through opens the first non-empty one. */
export const MAIL_VIEW_ORDER = [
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
  | { kind: "sender"; mailboxId: string; sender: string }
  | { kind: "senders"; mailboxId: string }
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

export const queueLabel = (row: MailCoverageRow): string | null =>
  row.queue.state === "running"
    ? "Running now"
    : row.queue.state === "queued"
      ? `Next · #${formatCount(row.queue.position ?? 1)}`
      : row.queue.state === "paused"
        ? "Paused"
        : null;

/** Controlled work follows the member's Run; automatic discovery follows its windows. */
export const mailCoverageRefetchInterval = (
  coverage: MailCoverage | undefined,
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
  return coverage?.discovery.some((row) => row.runStatus === "running") ||
    coverage?.rows.some((row) => row.queue.state === "running")
    ? 30_000
    : false;
};

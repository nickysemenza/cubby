import {
  type HouseholdContributionGapCode,
  type HouseholdContributionGapOut,
  isInformationalContributionGapCode,
} from "@cubby/schemas/household-contribution";
import { contributionGapLabels } from "@cubby/schemas/household-contribution-labels";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";

import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { formatCurrency } from "~/lib/number-format";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { InfoIcon } from "~/ui/icons/info.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { ContributionGapsTable } from "./household-contribution-format";

const GAP_GUIDANCE: Record<HouseholdContributionGapCode, string> = {
  missing_beneficiaries: "Assign who benefited from these expenses.",
  missing_funders: "Record which party or account originally paid.",
  partial_beneficiaries: "Complete the remaining beneficiary split.",
  partial_funders: "Complete the remaining original funding split.",
  unpriced_expense: "Add a cost so these expenses count in totals.",
  transfer_evidence_one_sided:
    "Matching unlinked bank transaction found — link it to complete the transfer.",
  transfer_evidence_single_account:
    "Recorded from one tracked account with no matching leg in Cubby (for example, direct payroll deposits or external brokerages).",
  beneficiary_assumed_household:
    "Defaulted to household because no explicit beneficiary was recorded.",
  funder_account_unowned:
    "Set an owner on the paying account so funding attributes automatically.",
  funder_not_yet_paid:
    "Scheduled future commitments not yet paid by any party.",
};

export interface ContributionGapGroup {
  code: HouseholdContributionGapCode;
  label: string;
  guidance: string;
  actionable: boolean;
  recordCount: number;
  /** Exact sum of gap amounts in USD when at least one gap carries an amount. */
  totalAmount: number | undefined;
  items: HouseholdContributionGapOut[];
  hasExpandableRecords: boolean;
}

/**
 * Groups contribution gaps by reason code, summing exact cents per group and
 * ordering actionable reconciliation work before informational statuses.
 */
export function groupContributionGaps(
  gaps: readonly HouseholdContributionGapOut[],
): ContributionGapGroup[] {
  const byCode = new Map<
    HouseholdContributionGapCode,
    {
      items: HouseholdContributionGapOut[];
      recordCount: number;
      amountCents: number;
      hasAmount: boolean;
    }
  >();

  for (const gap of gaps) {
    const existing = byCode.get(gap.code) ?? {
      items: [],
      recordCount: 0,
      amountCents: 0,
      hasAmount: false,
    };
    existing.items.push(gap);
    existing.recordCount += gap.count ?? Math.max(1, gap.targetIds.length);
    if (gap.amount !== undefined) {
      existing.amountCents += Math.round(gap.amount * 100);
      existing.hasAmount = true;
    }
    byCode.set(gap.code, existing);
  }

  const groups: ContributionGapGroup[] = [];
  for (const [code, bucket] of byCode) {
    const actionable = !isInformationalContributionGapCode(code);
    groups.push({
      code,
      label: contributionGapLabels[code],
      guidance: GAP_GUIDANCE[code],
      actionable,
      recordCount: bucket.recordCount,
      totalAmount: bucket.hasAmount ? bucket.amountCents / 100 : undefined,
      items: bucket.items,
      hasExpandableRecords: bucket.items.some(
        (item) => item.targetIds.length > 0,
      ),
    });
  }

  return groups.sort((a, b) => {
    if (a.actionable !== b.actionable) return a.actionable ? -1 : 1;
    const amountDiff =
      Math.abs(b.totalAmount ?? 0) - Math.abs(a.totalAmount ?? 0);
    if (amountDiff !== 0) return amountDiff;
    return b.recordCount - a.recordCount;
  });
}

const EXPANDED_PAGE_SIZE = 20;

/**
 * Reconciliation gaps grouped by reason and amount with expandable records.
 * The household ledger can switch between this summary and the shared records table.
 */
export function ContributionGapReview({
  gaps,
  since,
  asOf,
}: {
  gaps: HouseholdContributionGapOut[];
  since?: string | null;
  asOf?: string | null;
}) {
  const [showRecords, setShowRecords] = useState(false);
  return (
    <Stack gap="sm">
      <Row justify="end">
        <Button
          type="button"
          variant="outline"
          size="xs"
          aria-pressed={showRecords}
          onClick={() => setShowRecords((value) => !value)}
        >
          {showRecords ? "Show reconciliation summary" : "Browse all records"}
        </Button>
      </Row>
      {showRecords ? (
        <ContributionGapsTable gaps={gaps} />
      ) : (
        <ContributionGapSummary gaps={gaps} since={since} asOf={asOf} />
      )}
    </Stack>
  );
}
function ContributionGapSummary({
  gaps,
  since,
  asOf,
}: {
  gaps: HouseholdContributionGapOut[];
  since?: string | null;
  asOf?: string | null;
}) {
  const baseId = useId();
  const groups = groupContributionGaps(gaps);
  const [expandedCodes, setExpandedCodes] = useState<
    ReadonlySet<HouseholdContributionGapCode>
  >(() => {
    const firstActionable = groups.find(
      (group) => group.actionable && group.hasExpandableRecords,
    );
    return firstActionable ? new Set([firstActionable.code]) : new Set();
  });
  const [limits, setLimits] = useState<Record<string, number>>({});

  const toggle = (code: HouseholdContributionGapCode) => {
    setExpandedCodes((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  };

  return (
    <Panel
      tone="default"
      flush
      className="divide-y divide-border overflow-hidden"
    >
      {groups.map((group) => {
        const isOpen = expandedCodes.has(group.code);
        const panelId = `${baseId}-${group.code}`;
        const limit = limits[group.code] ?? EXPANDED_PAGE_SIZE;
        const visibleItems = group.items.slice(0, limit);
        const remaining = group.items.length - visibleItems.length;
        const recordNoun =
          group.code === "transfer_evidence_one_sided" ||
          group.code === "transfer_evidence_single_account"
            ? "transfer"
            : "expense";

        return (
          <div key={group.code} className="min-w-0">
            <div className="flex flex-wrap items-start justify-between gap-3 px-3.5 py-2.5">
              <div className="flex min-w-0 grow basis-48 items-start gap-2">
                {group.hasExpandableRecords ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-expanded={isOpen}
                    aria-controls={panelId}
                    aria-label={`${isOpen ? "Collapse" : "Expand"} ${group.label}`}
                    onClick={() => toggle(group.code)}
                    className="mt-0.5 shrink-0"
                  >
                    {isOpen ? (
                      <ChevronDownIcon
                        className="size-3.5"
                        aria-hidden="true"
                      />
                    ) : (
                      <ChevronRightIcon
                        className="size-3.5"
                        aria-hidden="true"
                      />
                    )}
                  </Button>
                ) : (
                  <span
                    className="mt-1 inline-flex size-5 shrink-0 items-center justify-center"
                    aria-hidden="true"
                  >
                    <InfoIcon className="size-3.5 text-muted-foreground" />
                  </span>
                )}
                <Stack gap="tight" className="min-w-0">
                  <Row align="center" wrap gap="xs">
                    {group.actionable ? (
                      <WarningIcon
                        className="size-3.5 shrink-0 text-warning-ink"
                        aria-hidden="true"
                      />
                    ) : null}
                    <span className="text-sm font-medium text-foreground-strong">
                      {group.label}
                    </span>
                    <Badge
                      variant={group.actionable ? "warning" : "secondary"}
                      size="xs"
                      radius="full"
                    >
                      {group.actionable ? "Reconcile" : "Status"}
                    </Badge>
                  </Row>
                  <p className="my-0 text-xs text-muted-foreground">
                    {group.guidance}
                  </p>
                </Stack>
              </div>
              <div className="flex shrink-0 items-center gap-3 pl-7 sm:pl-0">
                <span className="font-mono text-xs text-muted-foreground tabular-nums">
                  {countLabel(group.recordCount, recordNoun)}
                </span>
                <span className="min-w-[5.5rem] text-right font-mono text-xs font-medium text-foreground-strong tabular-nums">
                  {group.totalAmount === undefined
                    ? "—"
                    : formatCurrency(group.totalAmount, 2, {
                        fixedCents: true,
                      })}
                </span>
                {group.hasExpandableRecords ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    aria-expanded={isOpen}
                    aria-controls={panelId}
                    onClick={() => toggle(group.code)}
                  >
                    {isOpen ? "Hide records" : "Records"}
                  </Button>
                ) : group.code === "beneficiary_assumed_household" ? (
                  <Link
                    to="/finance/expenses"
                    search={{
                      ...(since ? { dateFrom: since } : {}),
                      ...(asOf ? { dateTo: asOf } : {}),
                      future: "false",
                      view: "table",
                    }}
                    className="text-xs font-medium text-link hover:underline"
                  >
                    Open expenses ›
                  </Link>
                ) : group.code === "transfer_evidence_single_account" ? (
                  <Link
                    to="/ledger-transfers"
                    search={{
                      ...(since ? { dateFrom: since } : {}),
                      ...(asOf ? { dateTo: asOf } : {}),
                      view: "table",
                    }}
                    className="text-xs font-medium text-link hover:underline"
                  >
                    Open all transfers ›
                  </Link>
                ) : null}
              </div>
            </div>

            {group.hasExpandableRecords && isOpen ? (
              <div
                id={panelId}
                className="border-t border-border bg-well/40 px-3.5 py-2"
              >
                <div className="divide-y divide-border">
                  {visibleItems.map((gap) => (
                    <div
                      key={`${gap.code}:${gap.targetIds.join(":")}`}
                      className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-xs"
                    >
                      <div className="min-w-0">
                        <ShortcodeProse>
                          {gap.targetIds.join(", ")}
                        </ShortcodeProse>
                      </div>
                      <span className="shrink-0 font-mono tabular-nums">
                        {gap.amount === undefined
                          ? "—"
                          : formatCurrency(gap.amount, 2, { fixedCents: true })}
                      </span>
                    </div>
                  ))}
                </div>
                {remaining > 0 ? (
                  <div className="pt-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        setLimits((prev) => ({
                          ...prev,
                          [group.code]: limit + EXPANDED_PAGE_SIZE * 2,
                        }))
                      }
                    >
                      Show {Math.min(remaining, EXPANDED_PAGE_SIZE * 2)} more of{" "}
                      {remaining}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </Panel>
  );
}

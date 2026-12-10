import type { HouseholdContributionGapOut } from "@cubby/schemas/household-contribution";
import { contributionGapLabels } from "@cubby/schemas/household-contribution-labels";
import { countLabel } from "@cubby/shared/pluralize";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";

import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { formatCurrency } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Row } from "~/ui/surfaces/row";

/** The gap list shared by the household ledger and the project contribution panel. */
export function ContributionGapsTable({
  gaps,
}: {
  gaps: HouseholdContributionGapOut[];
}) {
  return (
    <StaticTable
      rows={gaps}
      rowKey={(gap) => `${gap.code}:${gap.targetIds.join(":")}`}
      columns={[
        {
          id: "column-0",
          header: "Issue",
          cellClassName: "whitespace-normal",
          cell: (gap) => (
            <Row align="center" gap="xs">
              <WarningIcon className="size-3.5 shrink-0 text-warning-ink" />
              {contributionGapLabels[gap.code]}
            </Row>
          ),
        },
        {
          id: "column-1",
          header: "Amount",
          headClassName: "w-28 text-right",
          cellClassName: "text-right font-mono text-xs tabular-nums",
          cell: (gap) =>
            gap.amount === undefined
              ? "—"
              : formatCurrency(gap.amount, 2, { fixedCents: true }),
        },
        {
          id: "column-2",
          header: "Records",
          headClassName: "w-48",
          cell: (gap) => (
            <>
              {/* Aggregated codes stand for many expenses and carry no
                  targets — a count is the honest thing to show. */}
              {gap.count === undefined ? (
                <ShortcodeProse>{gap.targetIds.join(", ")}</ShortcodeProse>
              ) : (
                countLabel(gap.count, "expense")
              )}
            </>
          ),
        },
      ]}
    />
  );
}

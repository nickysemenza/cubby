import type { ExpenseFilters } from "@cubby/schemas/project";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";

import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { formatCurrency } from "~/lib/number-format";
import { Description } from "~/ui/primitives/description";

/**
 * How much of the filtered net is a share of a lump sum (`lineBasis:
 * "allocation"`): one charge split across lines by estimate rather than an
 * itemized receipt. Disclosed, never excluded: those shares stay in every
 * total and breakdown, so materials-versus-labor splits read as estimates.
 */
export function AllocationShareNote({
  filters,
  net,
  onOpenLedger,
}: {
  filters: ExpenseFilters;
  net: number;
  onOpenLedger: (filter: Record<string, string>) => void;
}) {
  const excluded =
    filters.lineBasisExclude?.includes("allocation") === true ||
    (filters.lineBasis !== undefined &&
      !filters.lineBasis.includes("allocation"));
  const query = useQuery({
    ...expense.spendSummary.queryOptions({
      ...filters,
      lineBasis: ["allocation"],
    }),
    enabled: !excluded,
  });
  const share = query.data;
  if (excluded || !share || share.count === 0) return null;
  return (
    <Description size="xs">
      {`${formatCurrency(share.net)} of ${formatCurrency(net)} net (${countLabel(share.count, "line")}) is a share of a lump sum: one charge split by estimate, still counted in every total and chart below.`}{" "}
      <button
        type="button"
        className="underline underline-offset-2 transition-colors hover:text-foreground"
        onClick={() => onOpenLedger({ lineBasis: "allocation" })}
      >
        Show these lines
      </button>
    </Description>
  );
}

import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProjectStatus, TaskStatus } from "@cubby/schemas/project";
import { type QueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { VendorOrderLink } from "~/entity/components/entity-ref-link";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { manifestFilterConfig } from "~/entity/filter-manifest";
import { createTextColumn } from "~/entity/table/column-helpers";
import { getStatusBadgeProps } from "~/ui/data-ink/status-tone";
import { type CubbyColumnHelper as ColumnHelper } from "~/ui/data-ink/table/table-features";
import { FilterIcon } from "~/ui/icons/filter.gen";
import { badgeVariantColor } from "~/ui/primitives/badge";
import { NoneValue } from "~/ui/primitives/none-value";

export function StatusIcon({ status }: { status: ProjectStatus | TaskStatus }) {
  const { icon: Icon, variant } = getStatusBadgeProps("project", status);
  return (
    <Icon
      className="size-4 shrink-0"
      style={{ color: badgeVariantColor[variant] }}
    />
  );
}

/** Filter linked lines by Purchase, or by order text when no Purchase is linked. */
export function expenseOrderIdColumn(
  queryClient: QueryClient,
  helper: ColumnHelper<ExpenseOut>,
  save: (orderId: string | null, expense: ExpenseOut) => Promise<void>,
) {
  return createTextColumn(helper, "orderId", {
    header: "Order #",
    placeholder: "Vendor order #",
    className: "w-32",
    filterConfig: manifestFilterConfig(queryClient, "expense", "orderId"),
    trigger: "pencil",
    renderValue: (v, expense) => {
      const purchaseId = fieldValueOf(expense.fields.purchaseId);
      const effectiveExpenseOrderUrl = expense.orderUrl;
      const effectiveExpenseVendor = fieldValueOf(expense.fields.vendor);
      return v ? (
        <>
          <span className="font-mono">{v}</span>
          <Link
            to="/finance/expenses"
            search={purchaseId ? { purchaseId } : { order: v }}
            className="text-muted-foreground hover:text-foreground"
            aria-label={`Show the rest of order ${v}`}
          >
            <FilterIcon className="size-3.5" />
          </Link>
          <VendorOrderLink
            orderUrl={effectiveExpenseOrderUrl}
            orderId={v}
            vendorName={effectiveExpenseVendor}
          />
        </>
      ) : (
        <NoneValue />
      );
    },
    editable: {
      onSave: save,
    },
  });
}

type ExpenseOut = ListRowOf<"expense">;

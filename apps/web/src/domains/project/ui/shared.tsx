import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProjectStatus, TaskStatus } from "@cubby/schemas/project";
import { type QueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import {
  EntityRefLink,
  VendorOrderLink,
} from "~/entity/components/entity-ref-link";
import { VendorCell } from "~/entity/components/vendor-cell";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { manifestFilterConfig } from "~/entity/filter-manifest";
import { multiSelectFilterFnBy, type FilterValue } from "~/entity/filters";
import {
  type VendorName,
  WithVendorSearch,
} from "~/entity/picker/with-vendor-search";
import { createTextColumn } from "~/entity/table/column-helpers";
import { EditableEntityCell } from "~/entity/table/editable-entity-cell";
import { purchaseLabel } from "~/lib/purchase-label";
import { persistedVendorId } from "~/lib/vendor-logo";
import { getStatusBadgeProps } from "~/ui/data-ink/status-tone";
import {
  type CubbyColumnHelper as ColumnHelper,
  type CubbyFilterFn as FilterFn,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import type { PickerOption } from "~/ui/forms/picker-option";
import { FilterIcon } from "~/ui/icons/filter.gen";
import { badgeVariantColor } from "~/ui/primitives/badge";
import { NoneValue } from "~/ui/primitives/none-value";

export function StatusIcon({ status }: { status: ProjectStatus | TaskStatus }) {
  const { icon: Icon, variant } = getStatusBadgeProps("project", status);
  return Icon ? (
    <Icon
      className="size-4 shrink-0"
      style={{ color: badgeVariantColor[variant] }}
    />
  ) : null;
}

/** Match id-valued Vendor options against `row.vendorId`, not the displayed name. */
const matchesVendorId = multiSelectFilterFnBy<string | null, FilterValue>(
  (v) => v,
);
const vendorIdFilterFn: FilterFn<ExpenseOut> = (row, columnId, filterValue) =>
  matchesVendorId(
    { getValue: () => row.original.vendorId },
    columnId,
    filterValue,
  );

/**
 * Vendor edits use the full roster to avoid case-variant duplicates; filtering
 * uses id-valued options supplied by each list surface.
 */
export function expenseVendorColumn(
  queryClient: QueryClient,
  helper: ColumnHelper<ExpenseOut>,
  save: (vendor: string | null, expense: ExpenseOut) => Promise<void>,
  opts?: {
    id?: string;
    vendorOptions?: PickerOption[];
    /** Render the charge identity/link while retaining vendor editing/filtering. */
    asPurchase?: boolean;
  },
) {
  return helper.accessor(
    (row) => {
      const effectiveRowVendor = fieldValueOf(row.fields.vendor);
      return effectiveRowVendor;
    },
    {
      id: opts?.id ?? "vendor",
      header: opts?.asPurchase ? "Purchase" : "Vendor",
      filterFn: vendorIdFilterFn,
      meta: attachCubbyColumnMeta({
        className: opts?.asPurchase ? "w-56" : "w-40",
        filterConfig: manifestFilterConfig(
          queryClient,
          "expense",
          opts?.id ?? "vendor",
          opts?.vendorOptions ? { vendor: opts.vendorOptions } : undefined,
        ),
      }),
      cell: (info) => {
        const expense = info.row.original;
        const vendor = info.getValue();
        return (
          <EditableEntityCell<VendorName>
            value={vendor ? { id: vendor, name: vendor } : null}
            label="vendor"
            clearable
            // Keep editing outside the link trigger.
            trigger="pencil"
            onSave={(newVendor) => save(newVendor, expense)}
            SearchProvider={WithVendorSearch}
            renderValue={(v) => {
              if (opts?.asPurchase) {
                const purchaseId = fieldValueOf(expense.fields.purchaseId);
                if (purchaseId) {
                  const label = purchaseLabel({
                    orderId: fieldValueOf(expense.fields.orderId),
                    displayLabel: expense.purchaseDisplayLabel,
                    vendorName: v?.name ?? fieldValueOf(expense.fields.vendor),
                    date: expense.purchaseDate,
                  });
                  return (
                    <EntityRefLink
                      entity="purchase"
                      id={purchaseId}
                      name={label}
                    />
                  );
                }
                return v ? (
                  <span className="truncate">{v.name}</span>
                ) : (
                  <NoneValue />
                );
              }
              return v ? (
                <VendorCell
                  vendor={v.name}
                  vendorId={persistedVendorId(v.name, {
                    vendor: fieldValueOf(expense.fields.vendor),
                    vendorId: expense.vendorId,
                  })}
                  logo={expense.vendorLogo}
                />
              ) : (
                <NoneValue />
              );
            }}
          />
        );
      },
    },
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
      onSave: async (newOrderId, expense) => {
        await save(newOrderId, expense);
      },
    },
  });
}

type ExpenseOut = ListRowOf<"expense">;

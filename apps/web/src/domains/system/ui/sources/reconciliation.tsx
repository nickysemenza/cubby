import type { SourcesOverview } from "@cubby/schemas/observability";
import { Link } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import RTable from "~/entity/table/table";
import { formatCount } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { Facts } from "~/ui/domain/facts";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

type Data = NonNullable<SourcesOverview["data"]>;
type Convergence = Data["purchaseConvergence"];
type PurchaseRow = Convergence["recent"][number];
type RecoveryItem = Data["orderRecoveryInbox"][number];

const SUMMARY = [
  ["threeWayMatched", "3-way matched"],
  ["twoWayMatched", "2-way matched"],
  ["singleSource", "Single source"],
  ["shippingNotExpected", "Shipping not expected"],
  ["missingEvidence", "Missing evidence"],
] as const satisfies readonly (readonly [keyof Convergence, string])[];

/** Present or absent in words as well as marks, so the column never reads by colour. */
function Evidence({
  present,
  label,
  independent = true,
}: {
  present: boolean;
  label?: string;
  independent?: boolean;
}) {
  if (!present) return <span className="text-muted-foreground">— Missing</span>;
  if (!independent)
    return (
      <span className="text-muted-foreground">≈ {label ?? "Email mirror"}</span>
    );
  return <span className="text-positive">✓ {label ?? "Yes"}</span>;
}

/** Which of Email, Shop, bank and Shipment back each recent Purchase. */
export function PurchaseConvergence({
  convergence,
}: {
  convergence: Convergence;
}) {
  return (
    <Section
      headingAs="h2"
      title="Purchase evidence"
      count={convergence.total}
      caption="A Purchase converges when Email, Shop, bank and Shipment evidence agree. Shop orders mirrored from Email are not independent evidence."
    >
      <Stack gap="md">
        <ProgressMeter
          value={countedProgress({
            done: convergence.threeWayMatched,
            total: convergence.total,
            unit: "Purchases 3-way matched",
          })}
          label={
            <>
              <b className="font-medium text-foreground">
                {formatCount(convergence.threeWayMatched)}
              </b>{" "}
              of {formatCount(convergence.total)} Purchases 3-way matched
            </>
          }
        />
        <Facts
          layout="inline"
          facts={SUMMARY.map(([key, label]) => ({
            id: key,
            label,
            value: formatCount(convergence[key]),
            className: "font-mono tabular-nums",
            tone:
              key === "missingEvidence" && convergence[key]
                ? ("warning" as const)
                : undefined,
          }))}
        />
        <StaticTable
          rows={convergence.recent}
          rowKey={(row) => row.shortcode}
          aria-label="Recent Purchase evidence"
          className="min-w-3xl"
          emptyMessage="No recent Purchases."
          columns={[
            {
              id: "purchase",
              header: "Purchase",
              rowHeader: true,
              cell: (row) => (
                <EntityRefLink entity="purchase" id={row.shortcode} />
              ),
            },
            {
              id: "vendor",
              header: "Vendor",
              cell: (row) =>
                row.vendorName ?? (
                  <span className="text-muted-foreground">—</span>
                ),
            },
            {
              id: "email",
              header: "Email",
              cell: (row) => <Evidence present={row.hasEmail} />,
            },
            {
              id: "shop",
              header: "Shop",
              cell: (row) => (
                <Evidence
                  present={row.hasShop}
                  independent={row.shopOriginIndependent}
                  label={
                    row.shopOriginIndependent ? "Independent" : "Email mirror"
                  }
                />
              ),
            },
            {
              id: "bank",
              header: "Bank",
              cell: (row) => <Evidence present={row.hasBank} />,
            },
            {
              id: "shipment",
              header: "Shipment",
              cell: (row: PurchaseRow) =>
                row.shippingExpected ? (
                  <Evidence present={row.hasShipment} />
                ) : (
                  <span className="text-muted-foreground">Not expected</span>
                ),
            },
          ]}
        />
      </Stack>
    </Section>
  );
}

const KIND = {
  unallocated_charge: "Unallocated charge",
  shop_email_lead: "Shop email lead",
  retailer_shortlist: "Retailer shortlist",
} as const satisfies Record<RecoveryItem["kind"], string>;

const EFFORT = {
  low: "Low",
  medium: "Medium",
  high: "High",
} as const satisfies Record<RecoveryItem["effort"], string>;

const EFFORT_RANK: Record<RecoveryItem["effort"], number> = {
  low: 1,
  medium: 2,
  high: 3,
};

const recoveryHelper = createCubbyColumnHelper<RecoveryItem>();

const recoveryColumns = createCubbyColumnCollection<RecoveryItem>((add) => {
  add(
    recoveryHelper.accessor("vendorName", {
      id: "vendor",
      header: "Vendor",
      size: 200,
      meta: attachCubbyColumnMeta<RecoveryItem>({
        entityColumnRole: "identity",
      }),
      cell: ({ row }) =>
        row.original.vendorShortcode ? (
          <EntityRefLink
            entity="vendor"
            id={row.original.vendorShortcode}
            name={row.original.vendorName}
          />
        ) : (
          <span className="font-medium">{row.original.vendorName}</span>
        ),
    }),
  );
  add(
    recoveryHelper.accessor((row) => KIND[row.kind], {
      id: "kind",
      header: "Lead",
      size: 165,
      meta: attachCubbyColumnMeta<RecoveryItem>({ valueKind: "enum" }),
      cell: ({ getValue }) => (
        <span className="text-muted-foreground">{getValue()}</span>
      ),
    }),
  );
  add(
    recoveryHelper.accessor("orderCount", {
      id: "orders",
      header: "Orders",
      size: 85,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<RecoveryItem>({ numeric: true }),
      cell: ({ getValue }) => formatCount(getValue()),
    }),
  );
  add(
    recoveryHelper.accessor("totalCents", {
      id: "value",
      header: "Value",
      size: 115,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<RecoveryItem>({ numeric: true }),
      cell: ({ getValue }) => (
        <CurrencyValue value={getValue() / 100} tone={false} />
      ),
    }),
  );
  add(
    recoveryHelper.accessor((row) => EFFORT_RANK[row.effort], {
      id: "effort",
      header: "Effort",
      size: 90,
      meta: attachCubbyColumnMeta<RecoveryItem>({ valueKind: "enum" }),
      cell: ({ row }) => EFFORT[row.original.effort],
    }),
  );
  add(
    recoveryHelper.display({
      id: "action",
      header: "Next step",
      size: 155,
      cell: ({ row }) => {
        const [to, query] = row.original.targetLink.split("?");
        return (
          <Link
            to={to}
            search={Object.fromEntries(new URLSearchParams(query)) as never}
            className="text-link hover:underline"
          >
            {row.original.actionLabel}
          </Link>
        );
      },
    }),
  );
});

const recoverySearch = {
  text: (row: RecoveryItem) =>
    `${row.vendorName} ${KIND[row.kind]} ${row.actionLabel}`,
  placeholder: "Filter recovery leads…",
};

/** Unallocated charges, Shop email leads and retailers to chase, in a sortable RTable. */
export function OrderRecoveryInbox({
  items,
}: {
  items: readonly RecoveryItem[];
}) {
  const table = useLocalTable({
    rows: items,
    columns: recoveryColumns,
    getRowId: (row) =>
      `${row.kind}-${row.vendorShortcode ?? row.vendorName}-${row.orderCount}-${row.totalCents}`,
    initialSorting: [{ id: "value", desc: true }],
    search: recoverySearch,
  });

  return (
    <Section
      headingAs="h2"
      title="Order recovery"
      count={items.length}
      caption="Ranked by recoverable value, then order count; effort says how much work each lead takes."
    >
      <RTable
        table={table}
        embedded
        ariaLabel="Order recovery inbox"
        emptyState="Nothing to recover: every charge and Shop lead has a Purchase."
        withoutImages="Rows are unallocated charges and order leads to reconcile."
      />
    </Section>
  );
}

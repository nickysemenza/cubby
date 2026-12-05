import type { SourcesOverview } from "@cubby/schemas/observability";
import { Link } from "@tanstack/react-router";

import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-table/static-table";
import { countedProgress, ProgressMeter } from "~/ui/feedback/progress-meter";
import { Section } from "~/ui/layout/section";
import { Stack } from "~/ui/layout/stack";
import { Facts } from "~/ui/records/facts";
import { CurrencyValue } from "~/ui/values/currency-value";

type Data = NonNullable<SourcesOverview["data"]>;
type Convergence = Data["purchaseConvergence"];
type PurchaseRow = Convergence["recent"][number];
type RecoveryItem = Data["orderRecoveryInbox"][number];

const MONO = "font-mono tabular-nums whitespace-nowrap";
const NUM = `${MONO} text-right`;

const SUMMARY = [
  ["threeWayMatched", "3-way matched"],
  ["twoWayMatched", "2-way matched"],
  ["singleSource", "Single source"],
  ["shippingNotExpected", "Shipping not expected"],
  ["missingEvidence", "Missing evidence"],
] as const satisfies readonly (readonly [keyof Convergence, string])[];

/** Present or absent in words as well as marks, so the column never reads by colour. */
function Evidence({ present, label }: { present: boolean; label?: string }) {
  return present ? (
    <span className="text-positive">✓ {label ?? "Yes"}</span>
  ) : (
    <span className="text-muted-foreground">— Missing</span>
  );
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
                <Link
                  to="/purchases/$shortcode"
                  params={{ shortcode: row.shortcode }}
                  className={`${MONO} text-link hover:underline`}
                >
                  {row.shortcode}
                </Link>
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

/** Unallocated charges, Shop email leads and retailers to chase, in the server's value order. */
export function OrderRecoveryInbox({
  items,
}: {
  items: readonly RecoveryItem[];
}) {
  return (
    <Section
      headingAs="h2"
      title="Order recovery"
      count={items.length}
      caption="Ranked by recoverable value, then order count; effort says how much work each lead takes."
    >
      <StaticTable
        rows={items}
        rowKey={(row, index) => `${row.kind}-${row.vendorName}-${index}`}
        aria-label="Order recovery inbox"
        className="min-w-3xl"
        emptyMessage="Nothing to recover: every charge and Shop lead has a Purchase."
        columns={[
          {
            id: "vendor",
            header: "Vendor",
            rowHeader: true,
            cell: (row) =>
              row.vendorShortcode ? (
                <Link
                  to="/vendors/$shortcode"
                  params={{ shortcode: row.vendorShortcode }}
                  className="text-link hover:underline"
                >
                  {row.vendorName}
                </Link>
              ) : (
                row.vendorName
              ),
          },
          {
            id: "kind",
            header: "Lead",
            cellClassName: "whitespace-nowrap text-muted-foreground",
            cell: (row) => KIND[row.kind],
          },
          {
            id: "orders",
            header: "Orders",
            headClassName: "text-right",
            cellClassName: NUM,
            cell: (row) => formatCount(row.orderCount),
          },
          {
            id: "value",
            header: "Value",
            headClassName: "text-right",
            cellClassName: "text-right",
            cell: (row) => (
              <CurrencyValue value={row.totalCents / 100} tone={false} />
            ),
          },
          {
            id: "effort",
            header: "Effort",
            cellClassName: "whitespace-nowrap",
            cell: (row) => EFFORT[row.effort],
          },
          {
            id: "action",
            header: "Next step",
            cell: (row) => (
              <Link to={row.targetLink} className="text-link hover:underline">
                {row.actionLabel}
              </Link>
            ),
          },
        ]}
      />
    </Section>
  );
}

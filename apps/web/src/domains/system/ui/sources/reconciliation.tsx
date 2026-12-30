import type { SourcesOverview } from "@cubby/schemas/observability";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import {
  type MemberScope,
  useMemberScope,
} from "~/domains/ledger-party/ui/member-scope";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCount } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { HouseholdFacts, inScope, OwnedValue, PagedTable } from "./paged-table";

type Data = NonNullable<SourcesOverview["data"]>;
type Convergence = Data["purchaseConvergence"];
type PurchaseRow = Convergence["recent"][number];
type RecoveryItem = Data["orderRecoveryInbox"][number];

const SUMMARY = [
  ["twoWayMatched", "Two sources", "Two of email, Shop and bank"],
  ["singleSource", "One source", "Only one of email, Shop or bank"],
  [
    "shippingNotExpected",
    "No delivery expected",
    "Purchases with nothing to ship",
  ],
  [
    "missingEvidence",
    "Evidence missing",
    "No source at all, or a delivery was expected and never seen",
  ],
] as const satisfies readonly (readonly [keyof Convergence, string, string])[];

/** Present or absent in words as well as marks, so the column never reads by colour. */
function Evidence({ state }: { state: EvidenceState }) {
  if (state === "Yes") return <span className="text-positive">✓ Yes</span>;
  return (
    <span className="text-muted-foreground">
      {state === "Missing" ? "— Missing" : state}
    </span>
  );
}

type EvidenceState = "Yes" | "Missing" | "From email" | "Not expected";
const found = (present: boolean): EvidenceState =>
  present ? "Yes" : "Missing";

/** Painted label, the full meaning the header keeps, then the row's state. */
const EVIDENCE = [
  ["email", "Email", "An order email", (row) => found(row.hasEmail)],
  [
    "shop",
    "Shop",
    "An order in Shop; one Shop read from email adds nothing new",
    (row) =>
      row.hasShop && !row.shopOriginIndependent
        ? "From email"
        : found(row.hasShop),
  ],
  ["bank", "Bank", "A bank transaction", (row) => found(row.hasBank)],
  [
    "shipment",
    "Delivery",
    "A Shipment, where one is expected",
    (row) => (row.shippingExpected ? found(row.hasShipment) : "Not expected"),
  ],
] as const satisfies readonly (readonly [
  string,
  string,
  string,
  (row: PurchaseRow) => EvidenceState,
])[];

const purchaseHelper = createCubbyColumnHelper<PurchaseRow>();

const purchaseColumns = (scope: MemberScope) =>
  createCubbyColumnCollection<PurchaseRow>((add) => {
    add(
      purchaseHelper.accessor("shortcode", {
        id: "purchase",
        header: "Purchase",
        size: 300,
        enableSorting: false,
        meta: attachCubbyColumnMeta<PurchaseRow>({
          entityColumnRole: "identity",
        }),
        cell: ({ row }) => (
          <EntityRefLink entity="purchase" id={row.original.shortcode} />
        ),
      }),
    );
    add(
      purchaseHelper.accessor((row) => row.vendorName ?? "", {
        id: "vendor",
        header: "Vendor",
        size: 200,
        // Room for a Vendor name and the Household tag, which shows on Mine.
        minSize: scope.isBoth ? 160 : 240,
        cell: ({ row: { original } }) => (
          <OwnedValue scope={scope} owners={original.ledgerPartyIds}>
            {original.vendorName ? (
              <span className="truncate" title={original.vendorName}>
                {original.vendorName}
              </span>
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
          </OwnedValue>
        ),
      }),
    );
    for (const [id, shortHeader, header, stateOf] of EVIDENCE)
      add(
        purchaseHelper.accessor((row): EvidenceState => stateOf(row), {
          id,
          header,
          size: 120,
          meta: attachCubbyColumnMeta<PurchaseRow>({
            shortHeader,
            valueKind: "enum",
          }),
          cell: ({ getValue }) => <Evidence state={getValue()} />,
        }),
      );
  });

const purchaseOwners = (row: PurchaseRow) => row.ledgerPartyIds;
const purchaseId = (row: PurchaseRow) => row.shortcode;

/** Which of email, Shop, bank and delivery back each recent Purchase. */
export function PurchaseConvergence({
  convergence,
}: {
  convergence: Convergence;
}) {
  const scope = useMemberScope();
  const columns = useMemo(() => purchaseColumns(scope), [scope]);
  return (
    <Section
      headingAs="h2"
      title="Purchase evidence"
      caption="A Purchase is best proven when an order email, Shop and the bank each show it separately."
    >
      <Stack gap="md">
        <Stack gap="xs">
          <HouseholdFacts
            facts={[
              {
                label: "All three sources",
                title: "An order email, Shop and the bank",
                value: `${formatCount(convergence.threeWayMatched)} of ${formatCount(convergence.total)}`,
                className: "font-mono tabular-nums",
              },
              ...SUMMARY.map(([key, label, title]) => ({
                label,
                title,
                value: formatCount(convergence[key]),
                className: "font-mono tabular-nums",
                tone:
                  key === "missingEvidence" && convergence[key]
                    ? ("warning" as const)
                    : undefined,
              })),
            ]}
          />
          <ProgressMeter
            label={null}
            value={countedProgress({
              done: convergence.threeWayMatched,
              total: convergence.total,
              unit: "Purchases have all three",
            })}
          />
        </Stack>
        <PagedTable
          rows={convergence.recent}
          columns={columns}
          scope={scope}
          ownersOf={purchaseOwners}
          getRowId={purchaseId}
          initialSorting={[]}
          ariaLabel="Recent Purchase evidence"
          emptyState="No recent Purchases."
          withoutImages="Each Purchase pill carries its own picture."
        />
      </Stack>
    </Section>
  );
}

const KIND = {
  unallocated_charge: "Charges with no Purchase",
  shop_email_lead: "Shop orders with no Purchase",
  retailer_shortlist: "Retailer with open Purchases",
} as const satisfies Record<RecoveryItem["kind"], string>;

const EFFORT = {
  low: { label: "Low", rank: 1 },
  medium: { label: "Medium", rank: 2 },
  high: { label: "High", rank: 3 },
} as const satisfies Record<
  RecoveryItem["effort"],
  { label: string; rank: number }
>;

const recoveryHelper = createCubbyColumnHelper<RecoveryItem>();

const recoveryColumns = (scope: MemberScope) =>
  createCubbyColumnCollection<RecoveryItem>((add) => {
    add(
      recoveryHelper.accessor("vendorName", {
        id: "vendor",
        header: "Vendor",
        size: 280,
        meta: attachCubbyColumnMeta<RecoveryItem>({
          entityColumnRole: "identity",
        }),
        // An identity cell drops the logo unless the link asks for its pill.
        cell: ({ row }) =>
          row.original.vendorShortcode ? (
            <EntityRefLink
              entity="vendor"
              id={row.original.vendorShortcode}
              name={row.original.vendorName}
              bare={false}
            />
          ) : (
            <span
              className="truncate font-medium"
              title={row.original.vendorName}
            >
              {row.original.vendorName}
            </span>
          ),
      }),
    );
    add(
      recoveryHelper.accessor((row) => KIND[row.kind], {
        id: "kind",
        header: "What was found",
        size: 210,
        meta: attachCubbyColumnMeta<RecoveryItem>({ valueKind: "enum" }),
        cell: ({ row, getValue }) => (
          <OwnedValue scope={scope} owners={row.original.ledgerPartyIds}>
            <span className="text-muted-foreground">{getValue()}</span>
          </OwnedValue>
        ),
      }),
    );
    add(
      recoveryHelper.accessor("orderCount", {
        id: "orders",
        header: "Charges, orders or Purchases in this row",
        size: 90,
        sortDescFirst: true,
        meta: attachCubbyColumnMeta<RecoveryItem>({
          numeric: true,
          shortHeader: "How many",
        }),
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
      recoveryHelper.accessor((row) => EFFORT[row.effort].rank, {
        id: "effort",
        header: "Work it takes to recover",
        size: 90,
        meta: attachCubbyColumnMeta<RecoveryItem>({
          shortHeader: "Work",
          valueKind: "enum",
        }),
        cell: ({ row }) => EFFORT[row.original.effort].label,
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
    add(
      recoveryHelper.accessor(
        (row) => `${row.vendorName} ${KIND[row.kind]} ${row.actionLabel}`,
        {
          id: "_search",
          header: "Search",
          enableSorting: false,
          enableHiding: false,
          filterFn: "includesString",
        },
      ),
    );
  });

const recoveryOwners = (row: RecoveryItem) => row.ledgerPartyIds;
const recoveryId = (row: RecoveryItem, index: number) =>
  `${row.kind}-${row.vendorShortcode ?? ""}-${row.vendorName}-${row.targetLink}-${index}`;

/** Charges and orders with no Purchase, and retailer accounts to check for more. */
export function OrderRecoveryInbox({
  items,
}: {
  items: readonly RecoveryItem[];
}) {
  const scope = useMemberScope();
  const columns = useMemo(() => recoveryColumns(scope), [scope]);
  const count = items.filter((item) =>
    inScope(scope, recoveryOwners(item)),
  ).length;
  return (
    <Section
      headingAs="h2"
      title="Orders to recover"
      count={formatCount(count)}
      caption="Charges and orders that have no Purchase yet, and retailers with open Purchases to check."
    >
      <PagedTable
        rows={items}
        columns={columns}
        scope={scope}
        ownersOf={recoveryOwners}
        getRowId={recoveryId}
        initialSorting={[{ id: "value", desc: true }]}
        searchPlaceholder="Filter orders to recover…"
        ariaLabel="Orders to recover"
        emptyState="Nothing to recover: every charge and Shop order has a Purchase."
        withoutImages="Rows are groups of charges and orders; the Vendor pill carries its logo."
      />
    </Section>
  );
}

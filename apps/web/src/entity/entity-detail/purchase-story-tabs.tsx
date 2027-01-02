import type { DataQuality } from "@cubby/schemas/data-quality";
import { financialReconciliationSummary } from "@cubby/schemas/financial-reconciliation";
import { purchaseShortcode } from "@cubby/schemas/identifiers";
import { RUN_PURPOSE_LABEL, runStatusLabel } from "@cubby/schemas/run-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { z } from "zod";

import { WorkAttempts } from "~/domains/activity/ui/work-attempts";
import { ImportUndo } from "~/domains/purchase/ui/import-undo";
import { EntityProvenanceInspector } from "~/entity/components/entity-provenance/entity-provenance-inspector";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { readRecordField } from "~/entity/entity-references";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { formatInstant } from "~/lib/date-format";
import { formatAiCostSubtotal, formatCurrency } from "~/lib/number-format";
import { hasNoPaymentFound, NO_PAYMENT_FOUND } from "~/lib/settlement-summary";
import { QueryError } from "~/ui/primitives/error-display";
import { SectionFrame } from "~/ui/surfaces/section-frame";

import { DetailActivity } from "./detail-activity";
import { OperatorSection } from "./operator-section";
import { PageTargetLink } from "./page/page-target";
import type { RecordTab } from "./page/record-chrome";
import { RailNeeds } from "./page/record-rail";
import { CHECKLIST_TAB } from "./record-checklist-tab";

export const STORED_RECORD_TAB = "stored-record";

export function purchaseStoryTabs(checkCount?: number): RecordTab[] {
  return [
    { id: "overview", label: "Overview" },
    { id: "lines-and-payment", label: "Lines and payment" },
    { id: "evidence", label: "Evidence" },
    { id: CHECKLIST_TAB, label: "Checklist", count: checkCount },
    { id: "work-and-receipts", label: "Work and receipts" },
    { id: "changes", label: "Changes" },
    { id: STORED_RECORD_TAB, label: "Stored record" },
  ];
}

/** Keep each section in its existing slot while its story tabs show it. */
const storySections = {
  expenses: ["overview", "lines-and-payment"],
  shipments: ["overview", "lines-and-payment"],
  receiving: ["lines-and-payment"],
  inventory: ["lines-and-payment"],
  reconciliation: ["lines-and-payment"],
  "financial-settlement": ["overview", "lines-and-payment"],
  emails: ["evidence"],
  "shop-orders": ["evidence"],
  "financial-transactions": ["evidence"],
  runs: ["evidence", "work-and-receipts"],
  products: ["overview"],
  "project-allocation": ["overview"],
} satisfies Record<string, readonly string[]>;

const sectionTabs: Readonly<Record<string, readonly string[]>> = storySections;

export function purchaseSectionTabs(id: string): readonly string[] | undefined {
  return sectionTabs[id];
}

const DELIVERY_AND_PAYMENT_IDS = new Set([
  "shipments",
  "receiving",
  "inventory",
  "financial-settlement",
  "reconciliation",
]);

/** The lists stay keyed across tabs, preserving receiving and settlement workflows. */
export function PurchaseStorySections<
  T extends { section: { id: string }; hidden: boolean },
>({
  sections,
  view,
  render,
}: {
  sections: readonly T[];
  view: string;
  render: (section: T) => ReactNode;
}) {
  const order =
    view === "lines-and-payment"
      ? [
          "expenses",
          "shipments",
          "receiving",
          "inventory",
          "financial-settlement",
          "reconciliation",
        ]
      : ["expenses", "financial-settlement", "shipments"];
  const position = (id: string) => {
    const index = order.indexOf(id);
    return index < 0 ? order.length : index;
  };
  const sorted = [...sections].sort(
    (a, b) => position(a.section.id) - position(b.section.id),
  );
  const firstDeliveryOrPayment =
    view === "lines-and-payment"
      ? sorted.find(
          (item) =>
            !item.hidden && DELIVERY_AND_PAYMENT_IDS.has(item.section.id),
        )?.section.id
      : undefined;
  return (
    <>
      {sorted.map((item) => {
        const { id } = item.section;
        const title =
          view === "lines-and-payment"
            ? id === "expenses" && !item.hidden
              ? "What was bought"
              : id === firstDeliveryOrPayment
                ? "What arrived and what was charged"
                : undefined
            : undefined;
        return (
          <div key={id} hidden={item.hidden}>
            {title ? (
              <h2 className="px-4 pt-3 text-base font-semibold">{title}</h2>
            ) : null}
            {render(item)}
          </div>
        );
      })}
    </>
  );
}

export function PurchasePaymentFacts({ record }: { record: object }) {
  const order = readRecordField(record, "statedTotal", z.number().nullish());
  const payment = readRecordField(
    record,
    "financialReconciliation",
    financialReconciliationSummary.nullish(),
  );
  const noPayment = payment != null && hasNoPaymentFound(payment);
  const hasPosted =
    payment != null && !noPayment && payment.postedTransactionCount > 0;
  if (order == null && !hasPosted && !noPayment) return null;
  return (
    <dl className="flex flex-wrap gap-x-5 gap-y-1 px-4 pt-2 text-sm">
      {order != null ? <Amount label="Order total" value={order} /> : null}
      {hasPosted ? (
        <Amount
          label="Matched bank payments"
          value={payment.postedTotal - (payment.unverifiedPostedTotal ?? 0)}
        />
      ) : noPayment ? (
        <div className="flex flex-wrap items-baseline gap-x-2">
          <dt className="text-muted-foreground">Payment</dt>
          <dd className="text-muted-foreground">{NO_PAYMENT_FOUND}</dd>
        </div>
      ) : null}
    </dl>
  );
}

function Amount({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-mono tabular-nums">
        {formatCurrency(value, 2, { fixedCents: true })}
      </dd>
    </div>
  );
}

function PurchaseRunReceipts({ id }: { id: string }) {
  const parsed = purchaseShortcode.safeParse(id);
  const query = useQuery({
    ...runOperations.history.queryOptions({
      purchaseId: parsed.success ? parsed.data : undefined,
    }),
    enabled: parsed.success,
  });
  if (!parsed.success) return null;
  if (query.isPending) {
    return (
      <output className="text-sm text-muted-foreground">
        Reading run receipts…
      </output>
    );
  }
  if (query.isError) return <QueryError query={query} title="Run receipts" />;
  const runs = query.data.runs;
  if (runs.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No receipts. Cubby hasn’t recorded any Runs on this purchase yet.
      </p>
    );
  }
  const totalCharged = runs.reduce((sum, item) => sum + item.chargedCost, 0);
  const totalUnpriced = runs.reduce(
    (sum, item) => sum + item.chargedUnpricedCount,
    0,
  );
  const totalCalls = runs.reduce((sum, item) => sum + item.count, 0);
  const totalSummary =
    totalCalls > 0
      ? `${formatAiCostSubtotal(totalCharged, totalUnpriced, totalCalls)} across ${countLabel(runs.length, "run")} (${countLabel(totalCalls, "AI call")}).`
      : `${countLabel(runs.length, "run")} recorded with no AI calls.`;
  return (
    <div className="grid min-w-0 gap-2 text-sm">
      <h4 className="font-medium text-foreground-strong">Receipts and cost</h4>
      <p className="text-muted-foreground">
        <span className="font-mono text-foreground tabular-nums">
          {totalSummary}
        </span>{" "}
        Shared runs show their full cost here and count once in the household
        total.
      </p>
      <ol className="divide-y divide-hairline-soft">
        {runs.map((item) => {
          const title =
            item.vendorName ??
            item.vendorAccountLabel ??
            RUN_PURPOSE_LABEL[item.purpose];
          const cost =
            item.count > 0
              ? formatAiCostSubtotal(
                  item.chargedCost,
                  item.chargedUnpricedCount,
                  item.count,
                  item.chargedComplete,
                )
              : "No AI calls";
          return (
            <li key={item.publicId} className="grid min-w-0 gap-0.5 py-2">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <EntityRefLink entity="run" id={item.publicId} name={title} />
                <span className="font-mono text-xs text-foreground tabular-nums">
                  {cost}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                {RUN_PURPOSE_LABEL[item.purpose]} ·{" "}
                {runStatusLabel(item.status)} ·{" "}
                <time dateTime={item.startedAt}>
                  {formatInstant(item.startedAt, "monthDayTime")}
                </time>
                {item.count > 0
                  ? ` · ${countLabel(item.count, "AI call")}`
                  : ""}
              </p>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export function PurchaseStorySupplement({
  record,
  view,
  quality,
}: {
  record: { id: string };
  view: string;
  quality?: DataQuality | null;
}) {
  const { id } = record;
  switch (view) {
    case "evidence":
      return (
        <SectionFrame id="provenance" title="What each source says">
          <p className="mb-2 text-sm">
            <PageTargetLink
              target="financial-settlement"
              className="text-link hover:underline"
            >
              Bank transactions and settlement
            </PageTargetLink>
          </p>
          <EntityProvenanceInspector
            entity="purchase"
            id={id}
            quality={quality}
            defaultLens="trace"
          />
        </SectionFrame>
      );
    case "work-and-receipts":
      return (
        <SectionFrame title="Open work and attempt receipts">
          <div className="grid gap-4">
            <RailNeeds record={record} />
            <Link
              to="/work"
              search={{ record: id }}
              className="w-fit text-sm text-link hover:underline"
            >
              View work for this purchase
            </Link>
            <PurchaseRunReceipts id={id} />
            <WorkAttempts id={id} />
          </div>
        </SectionFrame>
      );
    case "changes":
      return (
        <>
          <SectionFrame id="activity" title="Change history">
            <DetailActivity entity="purchase" id={id} />
          </SectionFrame>
          <SectionFrame id="operator" title="Import and pipeline history">
            <ImportUndo id={id} />
            <OperatorSection entity="purchase" id={id} />
          </SectionFrame>
        </>
      );
    default:
      return null;
  }
}

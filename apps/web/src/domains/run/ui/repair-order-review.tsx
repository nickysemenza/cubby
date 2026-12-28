import type {
  BrowserLiveState,
  BrowserRepairAction,
} from "@cubby/schemas/browser-repair";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { formatCurrency } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { CheckIcon } from "~/ui/icons/check.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { WebIcon } from "~/ui/icons/web.gen";
import { Badge } from "~/ui/primitives/badge";

import { useRunAnchorPrefix } from "./run-anchor";
type Order = NonNullable<BrowserLiveState["inspectedOrders"]>[number];
type Page = BrowserLiveState["visitedPages"][number];

const settlements = {
  match: "Matched",
  mismatch: "Mismatch",
  pending: "Pending",
  partly_settled: "Partly settled",
  unknown: "Unknown",
};

function source(action: BrowserRepairAction) {
  switch (action.kind) {
    case "record_browser_evidence":
      return action.detailUrl;
    case "update_purchase_metadata":
      return action.orderLocatorUrl;
    default:
      return undefined;
  }
}

// A page is evidence of navigation. Only an explicit purchase reference
// attaches a proposal to an order, even when a printed number matches.
function comparison(state: BrowserLiveState) {
  const actions = state.latestProposal?.proposal.actions ?? [];
  const saved = new Map<string, Order>();
  for (const order of state.inspectedOrders ?? [])
    saved.set(order.shortcode, order);
  const groups = new Map<string, BrowserRepairAction[]>();
  for (const action of actions) {
    const code = action.purchaseShortcode ?? state.purchaseShortcode;
    if (!code) continue;
    const group = groups.get(code) ?? [];
    group.push(action);
    groups.set(code, group);
  }
  const owners = new Map<string, Set<string>>();
  const rows = Array.from(
    new Set([...saved.keys(), ...groups.keys()]),
    (code) => {
      const order = saved.get(code);
      const changes = groups.get(code) ?? [];
      const urls = new Set([
        order?.orderUrl,
        order?.locatorDetailUrl,
        ...changes.map(source),
      ]);
      for (const url of urls) {
        if (!url) continue;
        const codes = owners.get(url) ?? new Set<string>();
        codes.add(code);
        owners.set(url, codes);
      }
      return { code, order, changes, pages: [] as Page[] };
    },
  );
  const referenced = new Set<Page>();
  for (const page of state.visitedPages) {
    const codes = owners.get(page.url);
    if (!page.inspectedDetail || codes?.size !== 1) continue;
    const row = rows.find(({ code }) => codes.has(code));
    if (!row) continue;
    row.pages.push(page);
    referenced.add(page);
  }
  const other = state.visitedPages.filter(
    (page) =>
      !referenced.has(page) && (page.kind === "order" || page.orderHeading),
  );
  return { rows, other };
}

function PageLink({ page }: { page: Page }) {
  return (
    <a
      href={page.url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 text-link hover:underline"
      aria-label={`Open ${page.pageRef} · ${page.title || page.url}`}
    >
      <WebIcon aria-hidden="true" />
      {page.pageRef}
    </a>
  );
}

function total(order: Order | undefined) {
  if (order?.statedTotal == null) return "—";
  return formatCurrency(order.statedTotal, 2, { fixedCents: true });
}

export function RepairOrderReview({
  state,
  showFinding,
  actionStatus,
}: {
  state: BrowserLiveState;
  showFinding: (id: string) => void;
  actionStatus: (action: BrowserRepairAction) => string;
}) {
  const prefix = useRunAnchorPrefix();
  const { rows, other } = comparison(state);
  const issues =
    state.latestProposal?.proposal.findings.filter(
      (f) => f.severity !== "info" || f.missingOrder,
    ) ?? [];
  const showTable = Boolean(
    state.vendorAccountShortcode && (rows.length || other.length),
  );
  if (!showTable && !issues.length) return null;
  return (
    <div className="@container min-w-0 px-3 py-2 text-xs">
      {issues.length ? (
        <section
          aria-label="Needs review"
          className="grid grid-cols-1 gap-2 @2xl:grid-cols-2"
        >
          {issues.map((f) => (
            <div
              key={f.id}
              className="flex min-w-0 items-start gap-2 rounded-control bg-warning-surface px-2.5 py-2 text-left text-warning-ink"
            >
              <WarningIcon
                className="mt-0.5 size-3.5 shrink-0"
                aria-hidden="true"
              />
              <span className="min-w-0 font-medium wrap-anywhere">
                <ShortcodeProse>{f.title}</ShortcodeProse>
              </span>
              {f.missingOrder?.total ? (
                <span className="ml-auto font-mono">
                  {f.missingOrder.total}
                </span>
              ) : null}
              <button
                type="button"
                className="ml-auto shrink-0 hover:underline"
                onClick={() => showFinding(f.id)}
              >
                View finding
              </button>
            </div>
          ))}
        </section>
      ) : null}
      {showTable ? (
        <section aria-label="Order comparison" className="mt-2">
          <h3 className="py-1 font-semibold">Order comparison</h3>
          <p className="mb-1 text-muted-foreground">
            Saved totals and settlement reflect the inspection. Store pages
            alone do not establish payment.
          </p>
          {rows.length ? (
            <StaticTable
              aria-label="Orders and sources"
              className="@max-2xl:block @max-2xl:[&_tbody]:block @max-2xl:[&_thead]:sr-only"
              rowClassName="@max-2xl:grid @max-2xl:grid-cols-2 @max-2xl:py-1"
              rows={rows}
              rowKey={({ code }) => code}
              columns={(col) => [
                {
                  id: "order",
                  header: "Order",
                  cellClassName:
                    "min-w-0 whitespace-normal @max-2xl:col-span-2",
                  cell: ({ code, order }) => (
                    <EntityRefLink
                      entity="purchase"
                      id={code}
                      name={order?.orderId ? `#${order.orderId}` : undefined}
                    />
                  ),
                },
                col.number("Total", ({ order }) => total(order)),
                {
                  id: "settlement",
                  header: "Settlement",
                  cell: ({ order }) =>
                    order?.settlementStatus === "match" ? (
                      <span className="inline-flex items-center gap-1 text-positive">
                        <CheckIcon aria-hidden="true" />
                        Matched
                      </span>
                    ) : (
                      <Badge
                        variant={
                          order?.settlementStatus === "mismatch"
                            ? "warning"
                            : "secondary"
                        }
                      >
                        {settlements[order?.settlementStatus ?? "unknown"]}
                      </Badge>
                    ),
                },
                {
                  id: "repair",
                  header: "Repair",
                  cellClassName: "whitespace-normal",
                  cell: ({ changes }) =>
                    changes.length
                      ? changes.map((action) => (
                          <button
                            type="button"
                            key={action.id}
                            className="block text-left text-link hover:underline"
                            onClick={(event) => {
                              const id = `${prefix}repair-change-${action.id}`;
                              const scope = event.currentTarget.closest(
                                "[data-repair-run-view]",
                              );
                              const row =
                                scope?.querySelector<HTMLElement>(
                                  `[id="${CSS.escape(id)}"]`,
                                ) ?? document.getElementById(id);
                              row?.focus({ preventScroll: true });
                              row?.scrollIntoView({ block: "center" });
                            }}
                          >
                            {actionStatus(action)}
                          </button>
                        ))
                      : "—",
                },
                {
                  id: "source",
                  header: "Source",
                  cellClassName: "whitespace-normal",
                  cell: ({ pages }) => (
                    <div className="flex flex-wrap gap-2">
                      {pages.length
                        ? pages.map((page) => (
                            <PageLink key={page.pageRef} page={page} />
                          ))
                        : "—"}
                    </div>
                  ),
                },
              ]}
            />
          ) : null}
          {other.map((page) => (
            <div
              key={page.pageRef}
              className="flex flex-wrap items-center justify-between gap-2 border-b border-border py-2"
            >
              <span className="min-w-0 wrap-anywhere">
                {page.title || page.url} · No explicit purchase link
              </span>
              <PageLink page={page} />
            </div>
          ))}
        </section>
      ) : null}
    </div>
  );
}

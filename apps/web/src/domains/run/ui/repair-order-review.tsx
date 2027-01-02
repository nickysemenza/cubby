import type {
  BrowserLiveState,
  BrowserRepairAction,
} from "@cubby/schemas/browser-repair";
import type { MouseEvent } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCurrency } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { CheckIcon } from "~/ui/icons/check.gen";
import { WebIcon } from "~/ui/icons/web.gen";
import { Badge } from "~/ui/primitives/badge";

import { useRunAnchorPrefix } from "./run-anchor";

function focusRepairRow(event: MouseEvent<HTMLButtonElement>, id: string) {
  const scope = event.currentTarget.closest("[data-repair-run-view]");
  const row =
    scope?.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`) ??
    document.getElementById(id);
  row?.focus({ preventScroll: true });
  row?.scrollIntoView({ block: "center" });
}

type Order = NonNullable<BrowserLiveState["inspectedOrders"]>[number];
type Page = BrowserLiveState["visitedPages"][number];

const SETTLEMENT_LABELS = {
  match: "Matched",
  mismatch: "Mismatch",
  pending: "Pending",
  partly_settled: "Partly settled",
  unknown: "Unknown",
} as const;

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
  const findings = state.latestProposal?.proposal.findings ?? [];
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
  const codes = [...new Set([...saved.keys(), ...groups.keys()])];
  const rows = codes.map((code) => {
    const order = saved.get(code);
    const changes = groups.get(code) ?? [];
    const urls = new Set([
      order?.orderUrl,
      order?.locatorDetailUrl,
      ...changes.map(source),
    ]);
    for (const url of urls) {
      if (!url) continue;
      const set = owners.get(url) ?? new Set<string>();
      set.add(code);
      owners.set(url, set);
    }
    const rowFindings = findings.filter(
      (finding) =>
        (finding.sourceUrl && urls.has(finding.sourceUrl)) ||
        (order?.orderId && finding.missingOrder?.orderId === order.orderId) ||
        (codes.length === 1 && state.purchaseShortcode === code),
    );
    return { code, order, changes, findings: rowFindings, pages: [] as Page[] };
  });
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
  actionStatus,
}: {
  state: BrowserLiveState;
  actionStatus: (action: BrowserRepairAction) => string;
}) {
  const prefix = useRunAnchorPrefix();
  const { rows, other } = comparison(state);
  const showTable = Boolean(
    state.vendorAccountShortcode && (rows.length || other.length),
  );
  if (!showTable) return null;
  return (
    <section
      aria-label="Order comparison"
      className="@container min-w-0 text-xs"
    >
      <h3 className="py-1 text-sm font-semibold text-foreground-strong">
        Order comparison
      </h3>
      <p className="mb-1.5 text-xs text-muted-foreground">
        Saved totals and settlement reflect the inspection. Store pages alone do
        not establish payment.
      </p>
      {rows.length ? (
        <StaticTable
          aria-label="Orders and sources"
          className="@max-2xl:block @max-2xl:[&_tbody]:block @max-2xl:[&_thead]:sr-only"
          rowClassName="@max-2xl:grid @max-2xl:grid-cols-2 @max-2xl:py-1"
          rows={rows}
          rowKey={({ code }) => code}
          columns={() => [
            {
              id: "order",
              header: "Order",
              cellClassName: "min-w-0 whitespace-normal @max-2xl:col-span-2",
              cell: ({ code, order }) => (
                <EntityRefLink
                  entity="purchase"
                  id={code}
                  name={order?.orderId ? `#${order.orderId}` : undefined}
                />
              ),
            },
            {
              id: "total",
              header: "Total",
              numeric: true,
              cell: ({ order }) => (
                <>
                  <span className="mr-1.5 font-sans text-2xs text-muted-foreground @2xl:hidden">
                    Total
                  </span>
                  {total(order)}
                </>
              ),
            },
            {
              id: "settlement",
              header: "Settlement",
              cell: ({ order }) => (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-2xs text-muted-foreground @2xl:hidden">
                    Settlement
                  </span>
                  {order?.settlementStatus === "match" ? (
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
                      {SETTLEMENT_LABELS[order?.settlementStatus ?? "unknown"]}
                    </Badge>
                  )}
                </div>
              ),
            },
            {
              id: "repair",
              header: "Repair",
              cellClassName: "whitespace-normal",
              cell: ({ changes, findings: rowFindings }) =>
                changes.length || rowFindings.length ? (
                  <div className="space-y-1">
                    <span className="block text-2xs text-muted-foreground @2xl:hidden">
                      Repair
                    </span>
                    {changes.map((action) => (
                      <button
                        type="button"
                        key={action.id}
                        className="block text-left text-link hover:underline"
                        onClick={(event) =>
                          focusRepairRow(
                            event,
                            `${prefix}repair-change-${action.id}`,
                          )
                        }
                      >
                        {actionStatus(action)}
                      </button>
                    ))}
                    {rowFindings.length > 0 ? (
                      <button
                        type="button"
                        className="block text-left text-link hover:underline"
                        onClick={(event) =>
                          focusRepairRow(
                            event,
                            `${prefix}repair-finding-${rowFindings[0]!.id}`,
                          )
                        }
                      >
                        {rowFindings.length === 1
                          ? "View finding"
                          : `View ${rowFindings.length} findings`}
                      </button>
                    ) : null}
                  </div>
                ) : (
                  "—"
                ),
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
  );
}

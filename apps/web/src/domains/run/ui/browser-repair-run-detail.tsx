import type {
  BrowserLiveState,
  BrowserRepairAction,
  BrowserRepairActionOutcome,
} from "@cubby/schemas/browser-repair";
import { repairWritesLabel } from "@cubby/schemas/browser-repair";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import {
  CaptureTimings,
  RunCaptureExchange,
} from "~/domains/browser-companion/ui/capture-exchange";
import {
  captureUrlWithChrome,
  useChromeBridgeStatus,
  wakeChromeAgentCommands,
} from "~/domains/browser-companion/ui/chrome-bridge";
import type { RunDetail } from "~/domains/run/run.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { rippleFor } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatDuration } from "~/lib/format-duration";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Input } from "~/ui/primitives/input";
import { Spinner } from "~/ui/primitives/spinner";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { RepairOrderReview } from "./repair-order-review";
import { useRunAnchorPrefix } from "./run-anchor";

const ACTION_KIND_LABELS: Record<BrowserRepairAction["kind"], string> = {
  link_expense_product: "Link Product",
  attach_product_cover: "Cover photo",
  update_product_metadata: "Product details",
  update_purchase_metadata: "Order metadata",
  record_browser_evidence: "Browser evidence",
  attach_parcel_line: "Parcel contents",
  note_financial_discrepancy: "Discrepancy note",
};

function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function derivedRunBadge(
  run: RunDetail,
  browserState: BrowserLiveState,
): {
  label: string;
  variant: "info" | "warning" | "positive" | "secondary";
  working: boolean;
} {
  if (browserState.pendingIntervention && run.status === "running") {
    return { label: "Needs you", variant: "warning", working: false };
  }
  const writes = browserState.repairWrites ?? [];
  const left = repairWritesLabel(writes, browserState.repairAsked?.length);
  const proposal = browserState.latestProposal;
  if (proposal) {
    const pendingIds =
      proposal.applyResult?.pendingReviewActionIds ??
      (proposal.status === "proposed"
        ? proposal.proposal.actions.map((a) => a.id)
        : []);
    if (proposal.status === "proposed" && pendingIds.length > 0) {
      return {
        label: `Review ${pendingIds.length} change${pendingIds.length === 1 ? "" : "s"}`,
        variant: "warning",
        working: false,
      };
    }
    if (proposal.status === "applied") {
      if (proposal.proposal.actions.length === 0) {
        return {
          label: "No changes",
          variant: "secondary",
          working: false,
        };
      }
      const count = proposal.applyResult?.appliedCount ?? 0;
      return {
        label:
          count > 0
            ? `Applied ${count} change${count === 1 ? "" : "s"}`
            : "Applied",
        variant: "positive",
        working: false,
      };
    }
    if (proposal.status === "expired") {
      return { label: "Expired", variant: "secondary", working: false };
    }
    if (proposal.status === "partially_applied") {
      return {
        label: `Applied ${proposal.applyResult?.appliedCount ?? 0} (${proposal.applyResult?.failedCount ?? 0} failed)`,
        variant: "warning",
        working: false,
      };
    }
    if (proposal.status === "reverted") {
      return { label: "Reverted", variant: "secondary", working: false };
    }
    if (proposal.status === "failed") {
      return { label: "Failed", variant: "warning", working: false };
    }
    if (proposal.status === "rejected") {
      return { label: "Rejected", variant: "secondary", working: false };
    }
    if (proposal.status === "approved") {
      return { label: "Applying…", variant: "info", working: true };
    }
  }
  if (run.status === "failed" || run.status === "dispatch_failed") {
    return { label: "Failed", variant: "warning", working: false };
  }
  if (run.status === "cancelled") {
    return { label: "Cancelled", variant: "secondary", working: false };
  }
  const done = left ?? (writes.length ? "Changes undone" : null);
  const variant = left ? "positive" : "secondary";
  if (proposal?.status === "findings_only") {
    const nothing = proposal.proposal.actions.length
      ? "Suggestions only"
      : "No changes made";
    return { label: done ?? nothing, variant, working: false };
  }
  if (run.status === "completed") {
    return done && !proposal
      ? { label: `${done} \u00B7 No summary`, variant, working: false }
      : { label: "Completed", variant: "positive", working: false };
  }
  if (browserState.stage === "waiting_for_chrome") {
    return { label: "Reading page", variant: "info", working: true };
  }
  if (browserState.stage === "applying_repair") {
    return { label: "Applying…", variant: "info", working: true };
  }
  return { label: "Investigating", variant: "info", working: true };
}

function stagedMediaKeyOf(action: BrowserRepairAction): string | null {
  if (action.kind === "attach_product_cover") return action.stagedMediaKey;
  if (action.kind === "link_expense_product") {
    return action.createProduct?.stagedMediaKey ?? null;
  }
  return null;
}

function proposedChange(action: BrowserRepairAction): string | null {
  if (action.kind === "attach_parcel_line")
    return `Attach ${action.quantity} · ${action.trackingNumber}`;
  if (action.kind === "link_expense_product") {
    if (action.createProduct) {
      return [
        action.createProduct.name,
        action.createProduct.brand
          ? `Brand: ${action.createProduct.brand}`
          : null,
        action.createProduct.sku ? `SKU: ${action.createProduct.sku}` : null,
        action.createProduct.productUrl,
      ]
        .filter(Boolean)
        .join(" · ");
    }
    return null;
  }
  if (action.kind === "record_browser_evidence") {
    if (action.detailUrl) return action.detailUrl;
  }
  if (action.kind === "update_purchase_metadata") {
    return [
      action.orderId ? `Order #${action.orderId}` : null,
      action.orderLocatorUrl ?? null,
      action.notes ?? null,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (action.kind === "update_product_metadata") {
    return [
      action.name ? `Rename → ${action.name}` : null,
      action.brand ? `Brand: ${action.brand}` : null,
      action.notes ?? null,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (action.kind === "note_financial_discrepancy") {
    return action.note;
  }
  return null;
}

function RunMediaThumb({
  src,
  alt,
  className,
}: {
  src: string;
  alt: string;
  className: string;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span
        aria-label={`${alt} unavailable`}
        title="Preview no longer available"
        className={`${className} inline-grid place-items-center text-2xs text-muted-foreground`}
      >
        —
      </span>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      onError={() => setFailed(true)}
      className={className}
    />
  );
}

function actionEntityIds(
  action: BrowserRepairAction,
  outcome: BrowserRepairActionOutcome | undefined,
): Set<string> {
  const ids = new Set<string>();
  if (action.purchaseShortcode) ids.add(action.purchaseShortcode);
  if (action.kind === "link_expense_product") {
    ids.add(action.expenseShortcode);
    if (outcome?.entityShortcode) ids.add(outcome.entityShortcode);
    if (action.existingProductShortcode)
      ids.add(action.existingProductShortcode);
  }
  if (
    action.kind === "attach_product_cover" ||
    action.kind === "update_product_metadata"
  ) {
    ids.add(action.productShortcode);
  }
  if (action.kind === "record_browser_evidence")
    for (const entry of action.productEvidence ?? [])
      ids.add(entry.productShortcode);
  return ids;
}

function ChangeRowItem({
  runPublicId,
  action,
  outcome,
  effectiveStatus,
  isPendingReview,
  checked,
  canUndo,
  undoingKey,
  stagedImages,
  highlighted,
  onHoverEntityIds,
  onToggle,
  onUndo,
}: {
  runPublicId: string;
  action: BrowserRepairAction;
  outcome: BrowserRepairActionOutcome | undefined;
  effectiveStatus: BrowserRepairActionOutcome["status"] | null;
  isPendingReview: boolean;
  checked: boolean;
  canUndo: boolean;
  undoingKey: string | null;
  stagedImages: BrowserLiveState["stagedImages"];
  highlighted?: boolean;
  onHoverEntityIds?: (ids: ReadonlySet<string>) => void;
  onToggle: (id: string) => void;
  onUndo: (ids: string[]) => void;
}) {
  const prefix = useRunAnchorPrefix();
  const mediaKey = stagedMediaKeyOf(action);
  const change = proposedChange(action);
  const entityIds = actionEntityIds(action, outcome);
  const statusGlyph =
    effectiveStatus === "applied"
      ? "✓"
      : effectiveStatus === "undone"
        ? "↺"
        : effectiveStatus === "failed"
          ? "!"
          : "·";
  const statusCls =
    effectiveStatus === "applied"
      ? "inline-grid size-4 shrink-0 place-items-center rounded bg-positive text-2xs font-bold text-primary-foreground"
      : effectiveStatus === "failed"
        ? "inline-grid size-4 shrink-0 place-items-center rounded bg-warning text-2xs font-bold text-primary-foreground"
        : "inline-grid size-4 shrink-0 place-items-center rounded bg-muted text-2xs font-semibold text-muted-foreground";

  return (
    <div
      id={`${prefix}repair-change-${action.id}`}
      tabIndex={-1}
      data-highlighted={highlighted ? "true" : undefined}
      onMouseEnter={
        onHoverEntityIds && entityIds.size > 0
          ? () => onHoverEntityIds(entityIds)
          : undefined
      }
      onMouseLeave={
        onHoverEntityIds && entityIds.size > 0
          ? () => onHoverEntityIds(new Set())
          : undefined
      }
      className={`flex items-center gap-2.5 px-3 py-2 text-xs transition-colors ${highlighted ? "bg-row-selected/60" : ""}`}
    >
      {isPendingReview ? (
        <input
          id={`${prefix}repair-action-${action.id}`}
          type="checkbox"
          aria-label={action.label}
          checked={checked}
          onChange={() => onToggle(action.id)}
          className="size-3.5 shrink-0"
        />
      ) : (
        <span aria-hidden="true" className={statusCls}>
          {statusGlyph}
        </span>
      )}

      {mediaKey && stagedImages?.[mediaKey] ? (
        <RunMediaThumb
          src={`/api/import/runs/${encodeURIComponent(runPublicId)}/staged-image/${encodeURIComponent(mediaKey)}`}
          alt={stagedImages[mediaKey]?.alt || "Staged cover"}
          className="size-9 shrink-0 rounded border border-border bg-muted/30 object-contain"
        />
      ) : null}

      <div className="min-w-0 flex-1">
        <Row gap="xs" align="center" wrap>
          <span className="font-medium text-foreground">{action.label}</span>
          <Badge variant="secondary">{ACTION_KIND_LABELS[action.kind]}</Badge>
          {outcome?.landedCostAttribution ? (
            <Badge variant="info">Landed-cost</Badge>
          ) : null}
          {outcome?.decisionSource === "auto" &&
          effectiveStatus === "applied" ? (
            <Badge variant="positive">Auto</Badge>
          ) : null}
          {effectiveStatus === "undone" ? (
            <Badge variant="secondary">Undone</Badge>
          ) : null}
          {effectiveStatus === "failed" ? (
            <Badge variant="warning">Failed</Badge>
          ) : null}
          {action.purchaseShortcode ? (
            <EntityRefLink entity="purchase" id={action.purchaseShortcode} />
          ) : null}
          {action.kind === "attach_parcel_line" ? (
            <>
              <EntityRefLink entity="shipment" id={action.shipmentShortcode} />
              <EntityRefLink entity="product" id={action.productShortcode} />
            </>
          ) : null}
          {action.kind === "link_expense_product" ||
          action.kind === "attach_parcel_line" ? (
            <EntityRefLink entity="expense" id={action.expenseShortcode} />
          ) : null}
          {outcome?.entityShortcode &&
          action.kind === "link_expense_product" ? (
            <EntityRefLink entity="product" id={outcome.entityShortcode} />
          ) : action.kind === "link_expense_product" &&
            action.existingProductShortcode ? (
            <EntityRefLink
              entity="product"
              id={action.existingProductShortcode}
            />
          ) : null}
          {action.kind === "attach_product_cover" ||
          action.kind === "update_product_metadata" ? (
            <EntityRefLink entity="product" id={action.productShortcode} />
          ) : null}
        </Row>
        {action.kind === "attach_parcel_line" ? (
          <p className="text-xs wrap-anywhere">
            {new URL(action.sourceUrl).hostname} · “{action.evidenceQuote}”
          </p>
        ) : null}
        {action.kind === "record_browser_evidence" &&
          action.productEvidence?.map((entry) => (
            <div key={JSON.stringify(entry)} className="mt-0.5 wrap-anywhere">
              <EntityRefLink entity="product" id={entry.productShortcode} />
              {entry.sku && <span> SKU: {entry.sku}</span>} {entry.url}
            </div>
          ))}
        {change && change !== action.rationale ? (
          <p className="mt-0.5 wrap-anywhere whitespace-pre-wrap">{change}</p>
        ) : null}
        <div className="mt-0.5 wrap-anywhere text-muted-foreground">
          <ShortcodeProse>{action.rationale}</ShortcodeProse>
        </div>
        {(effectiveStatus === "failed" || effectiveStatus === "undone") &&
        outcome?.status === effectiveStatus &&
        outcome.detail ? (
          <p className="mt-0.5 text-2xs wrap-anywhere text-muted-foreground">
            {outcome.detail}
          </p>
        ) : null}
      </div>

      {canUndo ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={undoingKey !== null}
          onClick={() => onUndo([action.id])}
        >
          {undoingKey === action.id ? (
            <Spinner className="mr-1" aria-hidden="true" />
          ) : null}
          Undo
        </Button>
      ) : null}
    </div>
  );
}

function EvidenceDrawer({
  runPublicId,
  browserState,
  stagedEntries,
  findings,
  open,
  onOpenChange,
  canImportBoundOrder,
  importingFindingId,
  onImportMissingOrder,
}: {
  runPublicId: string;
  browserState: BrowserLiveState;
  stagedEntries: [
    string,
    NonNullable<BrowserLiveState["stagedImages"]>[string],
  ][];
  findings: NonNullable<
    BrowserLiveState["latestProposal"]
  >["proposal"]["findings"];
  open: boolean;
  onOpenChange: (value: boolean) => void;
  canImportBoundOrder: boolean;
  importingFindingId: string | null;
  onImportMissingOrder: (
    findingId: string,
    url: string,
    orderId: string,
  ) => void;
}) {
  const prefix = useRunAnchorPrefix();
  const screenshots = browserState.screenshots ?? [];
  return (
    <Panel tone="default">
      <Disclosure
        summary={`Evidence · ${browserState.visitedPages.length} page${browserState.visitedPages.length === 1 ? "" : "s"} · ${stagedEntries.length} photo${stagedEntries.length === 1 ? "" : "s"}${screenshots.length > 0 ? ` · ${screenshots.length} screenshot${screenshots.length === 1 ? "" : "s"}` : ""} · ${findings.length} finding${findings.length === 1 ? "" : "s"}`}
        open={open}
        onOpenChange={onOpenChange}
      >
        <Stack gap="sm" className="pt-2">
          {browserState.browserCommands?.map((command) => (
            <div
              key={command.pageRef}
              className="text-xs text-muted-foreground"
            >
              <div>
                {command.source} · {command.kind} · {command.host} ·{" "}
                {command.status}
                {command.deviceLabel ? " · " + command.deviceLabel : ""}
                {command.elapsedMs !== undefined &&
                  (command.pickupMs === undefined
                    ? " · " + formatDuration(command.elapsedMs) + " total"
                    : " · " +
                      formatDuration(command.pickupMs) +
                      " to claim · " +
                      formatDuration(command.elapsedMs - command.pickupMs) +
                      " to report")}
              </div>
              {command.captureMs ? (
                <CaptureTimings
                  captureMs={command.captureMs}
                  className="mt-0.5"
                />
              ) : null}
              <Disclosure trace summary="Capture exchange">
                <RunCaptureExchange
                  runId={runPublicId}
                  pageRef={command.pageRef}
                  status={command.status}
                  showTimings={!command.captureMs}
                />
              </Disclosure>
            </div>
          ))}
          {browserState.visitedPages.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 text-xs">
              {browserState.visitedPages.map((page) => (
                <a
                  key={page.pageRef}
                  href={page.url}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded border border-border bg-muted/30 px-2 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  {page.pageRef}: {page.title || page.url}
                </a>
              ))}
            </div>
          ) : null}

          {stagedEntries.length > 0 ? (
            <Row gap="xs" wrap align="center">
              {stagedEntries.map(([key, meta]) => (
                <div
                  key={key}
                  className="flex items-center gap-1.5 rounded border border-border bg-muted/20 p-1 text-xs"
                >
                  <RunMediaThumb
                    src={`/api/import/runs/${encodeURIComponent(runPublicId)}/staged-image/${encodeURIComponent(key)}`}
                    alt={meta.alt || "Staged photo"}
                    className="size-10 rounded object-contain"
                  />
                  <EntityRefLink entity="image" id={key} />
                </div>
              ))}
            </Row>
          ) : null}

          {screenshots.length > 0 ? (
            <Row gap="xs" wrap align="center">
              {screenshots.map((shot) => {
                const hostLabel = URL.canParse(shot.pageUrl)
                  ? new URL(shot.pageUrl).hostname.replace(/^www\./u, "")
                  : shot.pageUrl;
                return (
                  <a
                    key={shot.imageShortcode}
                    href={`/api/import/runs/${encodeURIComponent(runPublicId)}/staged-image/${encodeURIComponent(shot.imageShortcode)}`}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-center gap-1.5 rounded border border-border bg-muted/20 p-1 text-xs hover:bg-muted/40"
                  >
                    <RunMediaThumb
                      src={`/api/import/runs/${encodeURIComponent(runPublicId)}/staged-image/${encodeURIComponent(shot.imageShortcode)}`}
                      alt={shot.title || "Attached screenshot"}
                      className="size-10 rounded object-cover"
                    />
                    <div className="min-w-0 pr-1">
                      <div className="max-w-44 truncate font-medium text-foreground">
                        {shot.title}
                      </div>
                      <div className="max-w-44 truncate text-2xs text-muted-foreground">
                        {hostLabel}
                      </div>
                    </div>
                  </a>
                );
              })}
            </Row>
          ) : null}

          {findings.length > 0 ? (
            <div className="divide-y divide-border rounded-md border border-border">
              {findings.map((finding) => (
                <div
                  key={finding.id}
                  id={`${prefix}repair-finding-${finding.id}`}
                  tabIndex={-1}
                  className="px-2.5 py-2 text-xs wrap-anywhere"
                >
                  <Row gap="xs" align="center" wrap>
                    <Badge
                      variant={
                        finding.severity === "gap" ||
                        finding.severity === "warning"
                          ? "warning"
                          : "info"
                      }
                    >
                      {finding.severity}
                    </Badge>
                    <span className="font-medium text-foreground">
                      <ShortcodeProse>{finding.title}</ShortcodeProse>
                    </span>
                  </Row>
                  <div className="mt-0.5 wrap-anywhere text-muted-foreground">
                    <ShortcodeProse>{finding.detail}</ShortcodeProse>
                  </div>
                  {finding.sourceUrl ? (
                    <a
                      href={finding.sourceUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-link hover:underline"
                    >
                      {finding.sourceUrl}
                    </a>
                  ) : null}
                  {finding.evidenceQuote ? (
                    <div className="mt-1 border-l-2 border-border pl-2 text-2xs wrap-anywhere whitespace-pre-wrap text-muted-foreground">
                      {finding.evidenceQuote}
                    </div>
                  ) : null}
                  {browserState.visitedPages
                    .filter((page) => page.url === finding.sourceUrl)
                    .map((page) => (
                      <a
                        key={page.pageRef}
                        href={page.url}
                        target="_blank"
                        rel="noreferrer"
                        className="mr-2 text-2xs text-muted-foreground underline hover:text-foreground"
                      >
                        {page.inspectedDetail ? "Source" : "Visit"}{" "}
                        {page.pageRef} · {page.title || page.url}
                      </a>
                    ))}
                  {finding.missingOrder ? (
                    <Row gap="xs" align="center" wrap className="mt-1.5">
                      <span className="font-mono text-2xs text-muted-foreground">
                        Order #{finding.missingOrder.orderId}
                        {finding.missingOrder.orderDate
                          ? ` · ${finding.missingOrder.orderDate}`
                          : ""}
                        {finding.missingOrder.total
                          ? ` · ${finding.missingOrder.total}`
                          : ""}
                      </span>
                      {finding.sourceUrl && canImportBoundOrder ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={importingFindingId === finding.id}
                          onClick={() =>
                            onImportMissingOrder(
                              finding.id,
                              finding.sourceUrl!,
                              finding.missingOrder!.orderId,
                            )
                          }
                        >
                          {importingFindingId === finding.id ? (
                            <Spinner className="mr-1" aria-hidden="true" />
                          ) : null}
                          {importingFindingId === finding.id
                            ? "Importing…"
                            : "Import order in Chrome"}
                        </Button>
                      ) : null}
                    </Row>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </Stack>
      </Disclosure>
    </Panel>
  );
}

/** Each change the Run saved itself and each thing it asked, however the Run
 * ended and whatever became of them. */
function SavedAndAsked({ state }: { state: BrowserLiveState }) {
  const { repairWrites = [], repairAsked = [] } = state;
  if (repairWrites.length + repairAsked.length === 0) return null;
  return (
    <ul
      aria-label="Saved and asked"
      className="space-y-1 border-b border-border px-3 py-2 text-sm"
    >
      {repairWrites.map((write) => (
        <li key={`${write.receiptRef}:${write.kind}`}>
          <Row gap="xs" align="center" wrap>
            {write.kind === "link_products" ? (
              <>
                Linked
                <EntityRefLink entity="expense" id={write.expenseShortcode} />
                to
              </>
            ) : write.kind === "save_product_cover" ? (
              "Added a cover photo to"
            ) : write.kind === "save_order_page" ? (
              "Saved the order page of"
            ) : (
              `Added ${write.itemCount} item${write.itemCount === 1 ? "" : "s"} to`
            )}
            {"productShortcode" in write ? (
              <EntityRefLink entity="product" id={write.productShortcode} />
            ) : (
              <EntityRefLink entity="purchase" id={write.purchaseShortcode} />
            )}
            {write.undone ? <Badge variant="secondary">Undone</Badge> : null}
          </Row>
        </li>
      ))}
      {repairAsked.map(({ slot, purchaseShortcode, title }) => (
        <li key={`${purchaseShortcode}:${slot}`}>
          <Row gap="xs" align="center" wrap>
            Asked about “{title}” on
            <EntityRefLink entity="purchase" id={purchaseShortcode} />
          </Row>
        </li>
      ))}
    </ul>
  );
}

function RunHeaderSummary({
  badge,
  browserState,
  wallMs,
  stage,
  chromeConnected,
  reversibleCount,
  undoingKey,
  summaryText,
  stagedCount,
  findingsCount,
  readbackVerified,
  onUndoAll,
}: {
  badge: ReturnType<typeof derivedRunBadge>;
  browserState: BrowserLiveState;
  wallMs: number;
  stage: BrowserLiveState["stage"];
  chromeConnected: boolean;
  reversibleCount: number;
  undoingKey: string | null;
  summaryText: string;
  stagedCount: number;
  findingsCount: number;
  readbackVerified: boolean;
  onUndoAll: () => void;
}) {
  const savedOrders = browserState.savedOrders;
  const storeDetails =
    savedOrders?.storeDetails && savedOrders.storeDetails.total > 0
      ? savedOrders.storeDetails
      : null;
  const headerStats = [
    savedOrders
      ? `${savedOrders.loaded}/${savedOrders.total} saved orders loaded`
      : null,
    storeDetails
      ? `${storeDetails.opened}/${storeDetails.total} store order ${storeDetails.total === 1 ? "detail" : "details"} opened`
      : null,
    `${browserState.observationsUsed}/${browserState.maxObservations} pages`,
    stagedCount > 0
      ? `${stagedCount} photo${stagedCount === 1 ? "" : "s"}`
      : null,
    findingsCount > 0
      ? `${findingsCount} finding${findingsCount === 1 ? "" : "s"}`
      : null,
    readbackVerified ? "Totals verified" : null,
  ].filter((stat): stat is string => stat !== null);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <Row gap="xs" align="center" wrap>
          {badge.working ? <Spinner aria-hidden="true" /> : null}
          <Badge variant={badge.variant}>{badge.label}</Badge>
          {browserState.purchaseShortcode ? (
            <EntityRefLink
              entity="purchase"
              id={browserState.purchaseShortcode}
            />
          ) : null}
          {browserState.vendorAccountShortcode ? (
            <EntityRefLink
              entity="vendorAccount"
              id={browserState.vendorAccountShortcode}
            />
          ) : null}
          {browserState.productShortcode ? (
            <EntityRefLink
              entity="product"
              id={browserState.productShortcode}
            />
          ) : null}
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatDuration(wallMs)}
          </span>
        </Row>
        <Row gap="xs" align="center">
          {reversibleCount > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={undoingKey !== null}
              onClick={onUndoAll}
            >
              {undoingKey === "__all__" ? (
                <Spinner className="mr-1" aria-hidden="true" />
              ) : null}
              Undo all ({reversibleCount})
            </Button>
          ) : null}
          {stage === "waiting_for_chrome" && chromeConnected ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void wakeChromeAgentCommands()}
            >
              Nudge Chrome
            </Button>
          ) : null}
        </Row>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
        <div className="min-w-0 wrap-anywhere text-foreground">
          <ShortcodeProse>{summaryText}</ShortcodeProse>
        </div>
        <span className="max-w-full tabular-nums">
          {headerStats.join(" · ")}
        </span>
      </div>
    </>
  );
}

type InterventionDraft = { url: string; note: string };
function InterventionBanner({
  draft,
  onDraftChange,
  intervention,
  runId,
  chromeConnected,
  submitting,
  setSubmitting,
  onOpenInChrome,
  onRefresh,
}: {
  draft: InterventionDraft;
  onDraftChange: (draft: InterventionDraft | null) => void;
  intervention: NonNullable<BrowserLiveState["pendingIntervention"]>;
  runId: RunDetail["publicId"];
  chromeConnected: boolean;
  submitting: boolean;
  setSubmitting: (busy: boolean) => void;
  onOpenInChrome: (url: string) => void;
  onRefresh?: () => void;
}) {
  const { url: interventionUrl, note: interventionNote } = draft;
  const handleIntervention = async (action: "continue" | "cancel") => {
    setSubmitting(true);
    try {
      const response = await fetch(
        `/api/import/runs/${encodeURIComponent(runId)}/browser-decision`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            kind: "intervention",
            taskId: intervention.taskId,
            payload: {
              interventionId: intervention.interventionId,
              action,
              ...(action === "continue" &&
              intervention.kind === "missing_url" &&
              interventionUrl.trim()
                ? { url: interventionUrl.trim() }
                : {}),
              ...(interventionNote.trim()
                ? { note: interventionNote.trim() }
                : {}),
            },
          }),
        },
      );
      if (!response.ok) {
        const err = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        toast.error(err?.error ?? "Could not submit response.");
        return;
      }
      onDraftChange(null);
      toast.success(
        action === "continue"
          ? "Resuming investigation…"
          : "Cancelled wait — continuing.",
      );
      onRefresh?.();
    } catch (error) {
      showErrorToast(
        error,
        "Could not confirm delivery. Check the Run before trying again.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="border-b border-warning/30 bg-warning-surface px-3 py-2.5">
      <Stack gap="xs">
        <Row justify="between" align="center" wrap gap="xs">
          <strong className="text-xs">Action needed in Chrome</strong>
          <Badge variant="warning">
            {intervention.kind.replaceAll("_", " ")}
          </Badge>
        </Row>
        <p className="text-xs text-foreground">{intervention.prompt}</p>
        <Row gap="xs" wrap>
          {intervention.kind === "missing_url" ? (
            <Input
              type="url"
              placeholder="https://store.example.com/orders/..."
              value={interventionUrl}
              onChange={(e) => onDraftChange({ ...draft, url: e.target.value })}
              className="h-8 max-w-sm text-xs"
            />
          ) : null}
          <Input
            type="text"
            placeholder="Optional note…"
            value={interventionNote}
            onChange={(e) => onDraftChange({ ...draft, note: e.target.value })}
            className="h-8 max-w-xs text-xs"
          />
        </Row>
        <Row gap="xs" wrap>
          {intervention.openUrl && chromeConnected ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onOpenInChrome(intervention.openUrl!)}
            >
              Open in Chrome
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={submitting}
            onClick={() => void handleIntervention("continue")}
          >
            {submitting ? <Spinner className="mr-1" /> : null}
            Continue
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={submitting}
            onClick={() => void handleIntervention("cancel")}
          >
            Skip wait
          </Button>
        </Row>
      </Stack>
    </div>
  );
}

function ProposalActionFooter({
  showPendingControls,
  isAutoApplied,
  reversibleCount,
  selectedCount,
  submitting,
  onApprove,
  onReject,
}: {
  showPendingControls: boolean;
  isAutoApplied: boolean;
  reversibleCount: number;
  selectedCount: number;
  submitting: boolean;
  onApprove: () => void;
  onReject: () => void;
}) {
  if (showPendingControls) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/30 px-3 py-2">
        <Row gap="xs" wrap>
          <Button
            type="button"
            size="sm"
            disabled={submitting || selectedCount === 0}
            onClick={onApprove}
          >
            {submitting ? <Spinner className="mr-1" /> : null}
            Approve & apply ({selectedCount})
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={submitting}
            onClick={onReject}
          >
            Reject
          </Button>
        </Row>
        {isAutoApplied ? (
          <span className="text-2xs text-muted-foreground">
            Safe items auto-applied · remaining held for review
          </span>
        ) : null}
      </div>
    );
  }
  if (isAutoApplied && reversibleCount > 0) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-3 py-1.5 text-2xs text-muted-foreground">
        <span>
          Auto-applied (exact match · no money edits) · reversible anytime
        </span>
      </div>
    );
  }
  return null;
}

// The bridge also returns success for opening a tab and for holding a receipt.
const orderCaptureReply = z.union([
  z.object({
    ok: z.literal(true),
    opened: z.never().optional(),
    stage: z.enum([
      "captured",
      "itemized",
      "settled",
      "updated",
      "needs_review",
    ]),
    reviewReasons: z.array(z.string().trim().min(1)).default([]),
    summary: z.string().trim().optional(),
  }),
  z.object({
    ok: z.literal(false),
    message: z.string().trim().optional(),
    error: z.string().trim().optional(),
  }),
]);

async function importBoundOrderViaChrome(
  url: string,
  orderId: string,
): Promise<boolean> {
  const res = await captureUrlWithChrome({
    url,
    destination: "order",
    expectedOrderId: orderId,
  });
  if (!res.ok) {
    toast.error(res.error.trim() || "Could not import order in Chrome.");
    return false;
  }
  const reply = orderCaptureReply.safeParse(res.data);
  if (!reply.success) {
    toast.error(
      `Chrome capture returned an invalid result for order #${orderId} — check Cubby Capture.`,
    );
    return false;
  }
  const data = reply.data;
  if (!data.ok) {
    toast.error(
      data.message || data.error || "Could not import order in Chrome.",
    );
    return false;
  }
  if (data.stage === "needs_review" || data.reviewReasons.length) {
    const detail =
      data.reviewReasons
        .map((reason) => reason.replaceAll("_", " "))
        .join(", ") || data.summary;
    toast.warning(
      `Order #${orderId} needs review in Cubby Capture.${detail ? " " + detail : ""}`,
    );
    return false;
  }
  toast.success(`Imported order #${orderId} via Chrome.`);
  return true;
}

function deriveBrowserRepairModel(
  run: RunDetail,
  browserState: BrowserLiveState,
  localOutcomesOverride: ReadonlyMap<
    string,
    BrowserRepairActionOutcome["status"]
  >,
) {
  const proposal = browserState.latestProposal ?? null;
  const outcomes = proposal?.applyResult?.outcomes ?? [];
  const outcomeByActionId = new Map(outcomes.map((o) => [o.actionId, o]));
  const pendingReviewActionIds =
    proposal?.applyResult?.pendingReviewActionIds ??
    (proposal?.status === "proposed"
      ? proposal.proposal.actions.map((a) => a.id)
      : []);
  const pendingReviewSet = new Set(pendingReviewActionIds);
  const reversibleActionIds = outcomes
    .filter(
      (o) =>
        (localOutcomesOverride.get(o.actionId) ?? o.status) === "applied" &&
        o.undo?.reversible &&
        !o.undo.undoneAt,
    )
    .map((o) => o.actionId);
  const wallMs = Math.max(
    0,
    (run.endedAt ? Date.parse(run.endedAt) : Date.now()) -
      Date.parse(run.startedAt),
  );
  const stagedEntries = Object.entries(browserState.stagedImages ?? {});
  const findings = proposal?.proposal.findings ?? [];
  const actions = proposal?.proposal.actions ?? [];
  const isAutoApplied =
    proposal?.applyResult?.decisionSource === "auto" ||
    proposal?.applyResult?.decisionSource === "mixed";
  const screenshots = browserState.screenshots ?? [];
  const hasEvidence =
    Boolean(browserState.browserCommands?.length) ||
    browserState.visitedPages.length > 0 ||
    stagedEntries.length > 0 ||
    screenshots.length > 0 ||
    findings.length > 0;
  const defaultOpenEvidence =
    findings.some((f) => Boolean(f.missingOrder)) ||
    (proposal?.status === "findings_only" && findings.length > 0);
  return {
    badge: derivedRunBadge(run, browserState),
    wallMs,
    outcomeByActionId,
    pendingReviewActionIds,
    pendingReviewSet,
    reversibleActionIds,
    stagedEntries,
    findings,
    actions,
    isAutoApplied,
    hasEvidence,
    defaultOpenEvidence,
    summaryText: proposal?.proposal.summary ?? browserState.stageLabel ?? "",
    readbackVerified: Boolean(proposal?.applyResult?.readbackVerified),
  };
}

export function BrowserRepairRunView({
  run,
  browserState,
  onRefresh,
  highlightedEntityIds,
  onHoverEntityIds,
}: {
  run: RunDetail;
  browserState: BrowserLiveState | undefined;
  onRefresh?: () => void;
  highlightedEntityIds?: ReadonlySet<string>;
  onHoverEntityIds?: (ids: ReadonlySet<string>) => void;
}) {
  const prefix = useRunAnchorPrefix();
  const queryClient = useQueryClient();
  const { status: chromeStatus } = useChromeBridgeStatus();
  const [submitting, setSubmitting] = useState(false);
  const [evidenceOpen, setEvidenceOpen] = useState<boolean>();
  const [undoingKey, setUndoingKey] = useState<string | null>(null);
  const [importingFindingId, setImportingFindingId] = useState<string | null>(
    null,
  );
  const [selectedActionIds, setSelectedActionIds] = useState<string[] | null>(
    null,
  );
  const [localOutcomesOverride, setLocalOutcomesOverride] = useState<
    Map<string, BrowserRepairActionOutcome["status"]>
  >(() => new Map());

  const proposal = browserState?.latestProposal ?? null;
  const intervention = browserState?.pendingIntervention ?? null;
  // A transient status read can omit a pending question. Keep one draft
  // in the Run view and only restore it for the same task and question.
  const [reply, setReply] = useState<{
    key: string;
    draft: InterventionDraft;
  } | null>(null);
  const replyKey = JSON.stringify([
    run.publicId,
    intervention?.taskId,
    intervention?.interventionId,
  ]);
  const stage = browserState?.stage;

  const pendingReviewActionIds =
    proposal?.applyResult?.pendingReviewActionIds ??
    (proposal?.status === "proposed"
      ? proposal.proposal.actions.map((a) => a.id)
      : []);

  const effectiveSelectedIds = selectedActionIds ?? [...pendingReviewActionIds];

  useEffect(() => {
    setSelectedActionIds(null);
    setLocalOutcomesOverride(new Map());
  }, [proposal?.proposalId]);

  // Consecutive reads can arrive between two updates of the same stage.
  const pendingPage = browserState?.browserCommands?.find(
    (command) => command.status === "pending",
  )?.pageRef;
  const waitingForCommand =
    (stage === "waiting_for_chrome" &&
      !browserState?.browserCommands?.some(
        (command) => command.status === "claimed",
      )) ||
    (pendingPage &&
      (stage === "analyzing" || stage === "inspecting_cubby" || !stage));
  const wakeTarget =
    waitingForCommand && run.status === "running" && chromeStatus?.connected
      ? (pendingPage ?? run.publicId)
      : undefined;
  useEffect(() => {
    if (wakeTarget) void wakeChromeAgentCommands();
  }, [wakeTarget]);

  const canImportBoundOrder = Boolean(
    chromeStatus?.connected &&
    chromeStatus.version &&
    compareSemver(chromeStatus.version, "0.14.1") >= 0,
  );

  const toggleAction = (id: string) => {
    setSelectedActionIds((prev) => {
      const current = prev ?? [...pendingReviewActionIds];
      return current.includes(id)
        ? current.filter((item) => item !== id)
        : [...current, id];
    });
  };

  const handleOpenInChrome = async (url: string) => {
    const res = await captureUrlWithChrome({
      url,
      destination: "auto",
      openVisible: true,
    });
    if (res.ok) {
      toast.success("Opened in Chrome — sign in there, then click Continue.");
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };

  const handleImportMissingOrder = async (
    findingId: string,
    url: string,
    orderId: string,
  ) => {
    setImportingFindingId(findingId);
    try {
      const ok = await importBoundOrderViaChrome(url, orderId);
      if (ok) {
        void invalidateOperationTags(
          queryClient,
          rippleFor(["purchase", "expense"]),
        );
      }
    } finally {
      setImportingFindingId(null);
    }
  };

  const handleProposalDecision = async (decision: "approved" | "rejected") => {
    if (!proposal) return;
    setSubmitting(true);
    try {
      const response = await fetch(
        `/api/import/runs/${encodeURIComponent(run.publicId)}/browser-decision`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            kind: "approval",
            payload: {
              proposalId: proposal.proposalId,
              decision,
              ...(decision === "approved"
                ? { approvedActionIds: effectiveSelectedIds }
                : {}),
            },
          }),
        },
      );
      if (!response.ok) {
        const err = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        toast.error(err?.error ?? "Could not record proposal decision.");
        return;
      }
      const data = (await response.json().catch(() => null)) as {
        status?: string;
      } | null;
      toast.success(
        decision === "rejected"
          ? "Proposal rejected."
          : data?.status === "applied"
            ? "Repairs applied."
            : "Approved — applying selected repairs…",
      );
      void invalidateOperationTags(
        queryClient,
        rippleFor(["purchase", "product", "expense", "image"]),
      );
      onRefresh?.();
    } finally {
      setSubmitting(false);
    }
  };

  const handleUndo = async (actionIds?: string[]) => {
    if (!proposal) return;
    const key = actionIds?.length ? actionIds.join(",") : "__all__";
    setUndoingKey(key);
    try {
      const response = await fetch(
        `/api/import/runs/${encodeURIComponent(run.publicId)}/browser-decision`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            kind: "undo",
            payload: {
              proposalId: proposal.proposalId,
              ...(actionIds?.length ? { actionIds } : {}),
            },
          }),
        },
      );
      if (!response.ok) {
        const err = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        toast.error(err?.error ?? "Could not undo repair.");
        return;
      }
      const res = (await response.json()) as {
        undoneCount: number;
        failedCount: number;
        undoneActionIds?: string[];
        messages: string[];
      };
      const actuallyUndone = res.undoneActionIds ?? [];
      if (actuallyUndone.length > 0) {
        setLocalOutcomesOverride((prev) => {
          const next = new Map(prev);
          for (const id of actuallyUndone) next.set(id, "undone");
          return next;
        });
      }
      if (res.undoneCount > 0) {
        toast.success(
          `Undid ${res.undoneCount} change${res.undoneCount === 1 ? "" : "s"}.`,
        );
      }
      if (res.failedCount > 0) {
        toast.warning(res.messages.join(" · "));
      }
      void invalidateOperationTags(
        queryClient,
        rippleFor(["purchase", "product", "expense", "image"]),
      );
      onRefresh?.();
    } finally {
      setUndoingKey(null);
    }
  };

  if (!browserState) {
    return (
      <div className="flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
        <Spinner aria-hidden="true" />
        <span>Starting browser investigation…</span>
      </div>
    );
  }

  const model = deriveBrowserRepairModel(
    run,
    browserState,
    localOutcomesOverride,
  );

  return (
    <Stack gap="sm">
      {/* Compact single-surface header + summary + changes */}
      <div className="min-w-0 border-y border-border bg-card wrap-anywhere">
        <RunHeaderSummary
          badge={model.badge}
          browserState={browserState}
          wallMs={model.wallMs}
          stage={stage}
          chromeConnected={Boolean(chromeStatus?.connected)}
          reversibleCount={model.reversibleActionIds.length}
          undoingKey={undoingKey}
          summaryText={model.summaryText}
          stagedCount={model.stagedEntries.length}
          findingsCount={model.findings.length}
          readbackVerified={model.readbackVerified}
          onUndoAll={() => void handleUndo()}
        />

        <SavedAndAsked state={browserState} />

        {intervention ? (
          <InterventionBanner
            key={replyKey}
            draft={
              reply?.key === replyKey ? reply.draft : { url: "", note: "" }
            }
            onDraftChange={(draft) => {
              if (draft) setReply({ key: replyKey, draft });
              // Only clear the submitted revision. The next question can
              // arrive before the previous response reaches the browser.
              else setReply((current) => (current === reply ? null : current));
            }}
            intervention={intervention}
            runId={run.publicId}
            chromeConnected={Boolean(chromeStatus?.connected)}
            submitting={submitting}
            setSubmitting={setSubmitting}
            onOpenInChrome={(url) => void handleOpenInChrome(url)}
            onRefresh={onRefresh}
          />
        ) : null}

        {proposal?.status === "findings_only" && model.actions.length > 0 ? (
          <p className="px-3 py-2 text-sm text-muted-foreground">
            {browserState.repairWrites?.length
              ? "The changes above were made on their own."
              : "This investigation made no changes."}{" "}
            The suggestions below need a fresh check before they can be applied.
          </p>
        ) : null}
        <RepairOrderReview
          state={browserState}
          showFinding={(id) => {
            setEvidenceOpen(true);
            requestAnimationFrame(() => {
              const target = document.getElementById(
                `${prefix}repair-finding-${id}`,
              );
              target?.focus({ preventScroll: true });
              target?.scrollIntoView({ block: "center" });
            });
          }}
          actionStatus={(action) => {
            const status =
              localOutcomesOverride.get(action.id) ??
              model.outcomeByActionId.get(action.id)?.status;
            return [
              ACTION_KIND_LABELS[action.kind],
              status ??
                (model.pendingReviewSet.has(action.id) &&
                proposal?.status === "proposed"
                  ? "Needs review"
                  : "Suggested"),
            ].join(" · ");
          }}
        />
        {model.actions.length > 0 ? (
          <div className="divide-y divide-border">
            {model.actions.map((action) => {
              const outcome = model.outcomeByActionId.get(action.id);
              const effectiveStatus =
                localOutcomesOverride.get(action.id) ?? outcome?.status ?? null;
              const isPendingReview =
                proposal?.status === "proposed" &&
                model.pendingReviewSet.has(action.id) &&
                effectiveStatus === null;
              const canUndo =
                effectiveStatus === "applied" &&
                Boolean(outcome?.undo?.reversible && !outcome.undo.undoneAt);

              const rowIds = actionEntityIds(action, outcome);
              const rowHighlighted =
                Boolean(highlightedEntityIds?.size) &&
                [...rowIds].some((id) => highlightedEntityIds?.has(id));

              return (
                <ChangeRowItem
                  key={action.id}
                  runPublicId={run.publicId}
                  action={action}
                  outcome={outcome}
                  effectiveStatus={effectiveStatus}
                  isPendingReview={isPendingReview}
                  checked={effectiveSelectedIds.includes(action.id)}
                  canUndo={canUndo}
                  undoingKey={undoingKey}
                  stagedImages={browserState.stagedImages}
                  highlighted={rowHighlighted}
                  onHoverEntityIds={onHoverEntityIds}
                  onToggle={toggleAction}
                  onUndo={(ids) => void handleUndo(ids)}
                />
              );
            })}
          </div>
        ) : null}

        <ProposalActionFooter
          showPendingControls={
            proposal?.status === "proposed" &&
            model.pendingReviewActionIds.length > 0
          }
          isAutoApplied={model.isAutoApplied}
          reversibleCount={model.reversibleActionIds.length}
          selectedCount={effectiveSelectedIds.length}
          submitting={submitting}
          onApprove={() => void handleProposalDecision("approved")}
          onReject={() => void handleProposalDecision("rejected")}
        />
      </div>

      {/* Collapsed Evidence drawer: visited pages, staged photos, findings */}
      {model.hasEvidence ? (
        <EvidenceDrawer
          runPublicId={run.publicId}
          browserState={browserState}
          stagedEntries={model.stagedEntries}
          findings={model.findings}
          open={evidenceOpen ?? model.defaultOpenEvidence}
          onOpenChange={setEvidenceOpen}
          canImportBoundOrder={canImportBoundOrder}
          importingFindingId={importingFindingId}
          onImportMissingOrder={(id, url, orderId) =>
            void handleImportMissingOrder(id, url, orderId)
          }
        />
      ) : null}
    </Stack>
  );
}

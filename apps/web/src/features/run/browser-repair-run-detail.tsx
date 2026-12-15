import type {
  BrowserLiveState,
  BrowserRepairAction,
  BrowserRepairActionOutcome,
} from "@cubby/schemas/browser-repair";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import type { RunDetail } from "~/contracts/run.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  captureUrlWithChrome,
  useChromeBridgeStatus,
  wakeChromeAgentCommands,
} from "~/features/browser-companion/chrome-bridge";
import { rippleFor } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatDuration } from "~/lib/format-duration";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { Spinner } from "~/ui/primitives/spinner";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const ACTION_KIND_LABELS: Record<BrowserRepairAction["kind"], string> = {
  link_expense_product: "Link Product",
  attach_product_cover: "Cover photo",
  update_product_metadata: "Product details",
  update_purchase_metadata: "Order metadata",
  record_browser_evidence: "Order URL",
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
    if (proposal.status === "findings_only") {
      return { label: "No changes needed", variant: "positive", working: false };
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
  if (run.status === "completed") {
    return { label: "Completed", variant: "positive", working: false };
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

function compactActionSubtitle(action: BrowserRepairAction): string {
  if (action.kind === "link_expense_product") {
    if (action.createProduct) {
      return [
        action.createProduct.name,
        action.createProduct.brand ? `Brand: ${action.createProduct.brand}` : null,
        action.createProduct.sku ? `SKU: ${action.createProduct.sku}` : null,
      ]
        .filter(Boolean)
        .join(" · ");
    }
    return action.rationale;
  }
  if (action.kind === "record_browser_evidence") {
    if (action.detailUrl) return action.detailUrl;
    if (action.productEvidence?.length) {
      return action.productEvidence.map((e) => e.url).join(" · ");
    }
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
  return action.rationale;
}

export function BrowserRepairRunView({
  run,
  browserState,
  onRefresh,
}: {
  run: RunDetail;
  browserState: BrowserLiveState | undefined;
  onRefresh?: () => void;
}) {
  const queryClient = useQueryClient();
  const chromeStatus = useChromeBridgeStatus();
  const [interventionUrl, setInterventionUrl] = useState("");
  const [interventionNote, setInterventionNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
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
  const stage = browserState?.stage;

  const outcomeByActionId = new Map(
    (proposal?.applyResult?.outcomes ?? []).map((o) => [o.actionId, o]),
  );

  const pendingReviewActionIds =
    proposal?.applyResult?.pendingReviewActionIds ??
    (proposal?.status === "proposed"
      ? proposal.proposal.actions.map((a) => a.id)
      : []);
  const pendingReviewSet = new Set(pendingReviewActionIds);

  const effectiveSelectedIds =
    selectedActionIds ?? [...pendingReviewActionIds];

  useEffect(() => {
    setSelectedActionIds(null);
    setLocalOutcomesOverride(new Map());
  }, [proposal?.proposalId]);

  useEffect(() => {
    if (
      run.status === "running" &&
      stage === "waiting_for_chrome" &&
      chromeStatus?.connected
    ) {
      void wakeChromeAgentCommands();
    }
  }, [run.status, stage, chromeStatus?.connected]);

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
    const res = await captureUrlWithChrome(url, { destination: "auto" });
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
      const res = await captureUrlWithChrome(url, {
        destination: "order",
        expectedOrderId: orderId,
      });
      if (!res.ok) {
        toast.error(res.error || "Could not import order in Chrome.");
        return;
      }
      const data = res.data as
        | { outcome?: string; message?: string; reason?: string }
        | undefined;
      if (
        data?.outcome &&
        data.outcome !== "saved" &&
        data.outcome !== "replayed" &&
        data.outcome !== "sent"
      ) {
        toast.warning(
          data.message ||
            data.reason ||
            `Chrome capture returned "${data.outcome}" — check Cubby Capture.`,
        );
        return;
      }
      toast.success(`Imported order #${orderId} via Chrome.`);
      void invalidateOperationTags(
        queryClient,
        rippleFor(["purchase", "expense"]),
      );
    } finally {
      setImportingFindingId(null);
    }
  };

  const handleIntervention = async (action: "continue" | "cancel") => {
    if (!intervention) return;
    setSubmitting(true);
    try {
      const response = await fetch(
        `/api/import/runs/${encodeURIComponent(run.publicId)}/browser-decision`,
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
              ...(interventionUrl.trim()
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
      setInterventionUrl("");
      setInterventionNote("");
      toast.success(
        action === "continue"
          ? "Resuming investigation…"
          : "Cancelled wait — continuing.",
      );
      onRefresh?.();
    } finally {
      setSubmitting(false);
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
        messages: string[];
      };
      if (res.undoneCount > 0) {
        const idsToMark =
          actionIds ??
          (proposal.applyResult?.outcomes ?? [])
            .filter(
              (o) =>
                o.status === "applied" &&
                o.undo?.reversible &&
                !o.undo.undoneAt,
            )
            .map((o) => o.actionId);
        setLocalOutcomesOverride((prev) => {
          const next = new Map(prev);
          for (const id of idsToMark) next.set(id, "undone");
          return next;
        });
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

  const badge = derivedRunBadge(run, browserState);
  const wallMs = Math.max(
    0,
    (run.endedAt ? Date.parse(run.endedAt) : Date.now()) -
      Date.parse(run.startedAt),
  );
  const stagedEntries = Object.entries(browserState.stagedImages ?? {});
  const findings = proposal?.proposal.findings ?? [];
  const actions = proposal?.proposal.actions ?? [];
  const reversibleActionIds = (proposal?.applyResult?.outcomes ?? [])
    .filter(
      (o) =>
        (localOutcomesOverride.get(o.actionId) ?? o.status) === "applied" &&
        o.undo?.reversible &&
        !o.undo.undoneAt,
    )
    .map((o) => o.actionId);

  const isAutoApplied =
    proposal?.applyResult?.decisionSource === "auto" ||
    proposal?.applyResult?.decisionSource === "mixed";

  return (
    <Stack gap="sm">
      {/* Compact single-surface header + summary + changes */}
      <div className="overflow-hidden rounded-md border border-border bg-card">
        {/* Top bar */}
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
            {reversibleActionIds.length > 0 ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={undoingKey !== null}
                onClick={() => void handleUndo()}
              >
                {undoingKey === "__all__" ? (
                  <Spinner className="mr-1" aria-hidden="true" />
                ) : null}
                Undo all ({reversibleActionIds.length})
              </Button>
            ) : null}
            {stage === "waiting_for_chrome" && chromeStatus?.connected ? (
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

        {/* 1-line summary bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 truncate">
            {proposal?.proposal.summary ?? browserState.stageLabel}
          </span>
          <span className="shrink-0 tabular-nums">
            {browserState.observationsUsed}/{browserState.maxObservations} pages
            {stagedEntries.length > 0
              ? ` · ${stagedEntries.length} photo${stagedEntries.length === 1 ? "" : "s"}`
              : ""}
            {findings.length > 0
              ? ` · ${findings.length} finding${findings.length === 1 ? "" : "s"}`
              : ""}
            {proposal?.applyResult?.readbackVerified
              ? " · Totals verified"
              : ""}
          </span>
        </div>

        {/* Blocking intervention first */}
        {intervention ? (
          <div className="border-b border-border bg-amber-50/70 px-3 py-2.5 dark:bg-amber-950/25">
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
                    onChange={(e) => setInterventionUrl(e.target.value)}
                    className="h-8 max-w-sm text-xs"
                  />
                ) : null}
                <Input
                  type="text"
                  placeholder="Optional note…"
                  value={interventionNote}
                  onChange={(e) => setInterventionNote(e.target.value)}
                  className="h-8 max-w-xs text-xs"
                />
              </Row>
              <Row gap="xs" wrap>
                {intervention.openUrl && chromeStatus?.connected ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void handleOpenInChrome(intervention.openUrl!)
                    }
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
        ) : null}

        {/* Flat hairline-separated change rows */}
        {actions.length > 0 ? (
          <div className="divide-y divide-border">
            {actions.map((action) => {
              const outcome = outcomeByActionId.get(action.id);
              const effectiveStatus =
                localOutcomesOverride.get(action.id) ?? outcome?.status ?? null;
              const isPendingReview =
                proposal?.status === "proposed" &&
                pendingReviewSet.has(action.id) &&
                effectiveStatus === null;
              const checked = effectiveSelectedIds.includes(action.id);
              const canUndo =
                effectiveStatus === "applied" &&
                Boolean(outcome?.undo?.reversible && !outcome.undo.undoneAt);
              const mediaKey = stagedMediaKeyOf(action);
              const subtitle = compactActionSubtitle(action);

              return (
                <div
                  key={action.id}
                  className="flex items-center gap-2.5 px-3 py-2 text-xs"
                >
                  {isPendingReview ? (
                    <input
                      id={`repair-action-${action.id}`}
                      type="checkbox"
                      aria-label={action.label}
                      checked={checked}
                      onChange={() => toggleAction(action.id)}
                      className="size-3.5 shrink-0"
                    />
                  ) : (
                    <span
                      aria-hidden="true"
                      className={
                        effectiveStatus === "applied"
                          ? "inline-grid size-4 shrink-0 place-items-center rounded bg-emerald-700 text-[10px] font-bold text-white"
                          : effectiveStatus === "undone"
                            ? "inline-grid size-4 shrink-0 place-items-center rounded bg-muted text-[10px] font-semibold text-muted-foreground"
                            : effectiveStatus === "failed"
                              ? "inline-grid size-4 shrink-0 place-items-center rounded bg-amber-600 text-[10px] font-bold text-white"
                              : "inline-grid size-4 shrink-0 place-items-center rounded bg-muted text-[10px] text-muted-foreground"
                      }
                    >
                      {effectiveStatus === "applied"
                        ? "✓"
                        : effectiveStatus === "undone"
                          ? "↺"
                          : effectiveStatus === "failed"
                            ? "!"
                            : "·"}
                    </span>
                  )}

                  {mediaKey ? (
                    <img
                      src={`/api/import/runs/${encodeURIComponent(run.publicId)}/staged-image/${encodeURIComponent(mediaKey)}`}
                      alt={
                        browserState.stagedImages?.[mediaKey]?.alt ||
                        "Staged cover"
                      }
                      className="size-9 shrink-0 rounded border border-border bg-muted/30 object-contain"
                    />
                  ) : null}

                  <div className="min-w-0 flex-1">
                    <Row gap="xs" align="center" wrap>
                      <span className="font-medium text-foreground">
                        {action.label}
                      </span>
                      <Badge variant="secondary">
                        {ACTION_KIND_LABELS[action.kind]}
                      </Badge>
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
                        <EntityRefLink
                          entity="purchase"
                          id={action.purchaseShortcode}
                        />
                      ) : null}
                      {action.kind === "link_expense_product" ? (
                        <EntityRefLink
                          entity="expense"
                          id={action.expenseShortcode}
                        />
                      ) : null}
                      {outcome?.entityShortcode &&
                      action.kind === "link_expense_product" ? (
                        <EntityRefLink
                          entity="product"
                          id={outcome.entityShortcode}
                        />
                      ) : action.kind === "link_expense_product" &&
                        action.existingProductShortcode ? (
                        <EntityRefLink
                          entity="product"
                          id={action.existingProductShortcode}
                        />
                      ) : null}
                      {action.kind === "attach_product_cover" ||
                      action.kind === "update_product_metadata" ? (
                        <EntityRefLink
                          entity="product"
                          id={action.productShortcode}
                        />
                      ) : null}
                    </Row>
                    <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                      {effectiveStatus === "failed" ||
                      effectiveStatus === "undone"
                        ? (outcome?.detail ?? subtitle)
                        : subtitle}
                    </p>
                  </div>

                  {canUndo ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={undoingKey !== null}
                      onClick={() => void handleUndo([action.id])}
                    >
                      {undoingKey === action.id ? (
                        <Spinner className="mr-1" aria-hidden="true" />
                      ) : null}
                      Undo
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        {/* Action footer: either pending approval buttons OR auto-applied status */}
        {proposal?.status === "proposed" && pendingReviewActionIds.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/30 px-3 py-2">
            <Row gap="xs" wrap>
              <Button
                type="button"
                size="sm"
                disabled={submitting || effectiveSelectedIds.length === 0}
                onClick={() => void handleProposalDecision("approved")}
              >
                {submitting ? <Spinner className="mr-1" /> : null}
                Approve & apply ({effectiveSelectedIds.length})
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={submitting}
                onClick={() => void handleProposalDecision("rejected")}
              >
                Reject
              </Button>
            </Row>
            {isAutoApplied ? (
              <span className="text-[11px] text-muted-foreground">
                Safe items auto-applied · remaining held for review
              </span>
            ) : null}
          </div>
        ) : isAutoApplied && reversibleActionIds.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-3 py-1.5 text-[11px] text-muted-foreground">
            <span>
              Auto-applied (exact match · no money edits) · reversible anytime
            </span>
          </div>
        ) : null}
      </div>

      {/* Collapsed Evidence drawer: visited pages, staged photos, findings */}
      {browserState.visitedPages.length > 0 ||
      stagedEntries.length > 0 ||
      findings.length > 0 ? (
        <Panel tone="default">
          <Disclosure
            summary={`Evidence · ${browserState.visitedPages.length} page${browserState.visitedPages.length === 1 ? "" : "s"} · ${stagedEntries.length} photo${stagedEntries.length === 1 ? "" : "s"} · ${findings.length} finding${findings.length === 1 ? "" : "s"}`}
            defaultOpen={
              findings.some((f) => Boolean(f.missingOrder)) ||
              (proposal?.status === "findings_only" && findings.length > 0)
            }
          >
            <Stack gap="sm" className="pt-2">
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
                      <img
                        src={`/api/import/runs/${encodeURIComponent(run.publicId)}/staged-image/${encodeURIComponent(key)}`}
                        alt={meta.alt || "Staged photo"}
                        className="size-10 rounded object-contain"
                      />
                      <EntityRefLink entity="image" id={key} />
                    </div>
                  ))}
                </Row>
              ) : null}

              {findings.length > 0 ? (
                <div className="divide-y divide-border rounded-md border border-border">
                  {findings.map((finding) => (
                    <div key={finding.id} className="px-2.5 py-2 text-xs">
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
                          {finding.title}
                        </span>
                      </Row>
                      <p className="mt-0.5 text-muted-foreground">
                        {finding.detail}
                      </p>
                      {finding.evidenceQuote ? (
                        <blockquote className="mt-1 border-l-2 border-border pl-2 text-[11px] text-muted-foreground italic">
                          “{finding.evidenceQuote}”
                        </blockquote>
                      ) : null}
                      {finding.missingOrder ? (
                        <Row gap="xs" align="center" wrap className="mt-1.5">
                          <span className="font-mono text-[11px] text-muted-foreground">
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
                                void handleImportMissingOrder(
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
      ) : null}
    </Stack>
  );
}

import { browserClipStage } from "@cubby/schemas/browser-companion";
import type {
  BrowserLiveState,
  BrowserRepairAction,
  BrowserRepairActionOutcome,
} from "@cubby/schemas/browser-repair";
import { repairWritesLabel } from "@cubby/schemas/browser-repair";
import { runShortcode } from "@cubby/schemas/identifiers";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { countLabel } from "@cubby/schemas/values/pluralize";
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
import { MarkdownText } from "~/entity/prose/markdown";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { rippleFor } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatDuration } from "~/lib/format-duration";
import { Image } from "~/ui/domain/image";
import { RecordDot, RecordList, RecordRow } from "~/ui/domain/record-list";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { WebIcon } from "~/ui/icons/web.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Input } from "~/ui/primitives/input";
import { Spinner } from "~/ui/primitives/spinner";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { latestObservationRequest } from "./agent-observation";
import { parseUrlHost } from "./agent-tool-renderers";
import { RepairOrderReview } from "./repair-order-review";
import { useRunAnchorPrefix } from "./run-anchor";

const ACTIVE_STATUSES = new Set<string>(ACTIVE_RUN_STATUSES);

const ACTION_KIND_LABELS: Record<BrowserRepairAction["kind"], string> = {
  link_expense_product: "Link Product",
  attach_product_cover: "Cover photo",
  update_product_metadata: "Product details",
  update_purchase_metadata: "Order metadata",
  record_browser_evidence: "Browser evidence",
  note_financial_discrepancy: "Discrepancy note",
};

const FINDING_SEVERITY_LABEL: Record<
  string,
  { label: string; variant: "warning" | "info" }
> = {
  gap: { label: "Missing", variant: "warning" },
  warning: { label: "Check", variant: "warning" },
  info: { label: "Note", variant: "info" },
};

const INTERVENTION_KIND_LABEL: Record<string, string> = {
  clarification: "Question",
  sign_in: "Sign in",
  login: "Sign in",
  captcha: "Verification",
  two_factor: "Two-factor code",
  missing_url: "Page URL needed",
  missing_page: "Page needed",
};

function interventionLabel(kind: string): string {
  const mapped = INTERVENTION_KIND_LABEL[kind];
  if (mapped) return mapped;
  const words = kind.replaceAll("_", " ");
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : words;
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function StagedImageThumb({
  runPublicId,
  mediaKey,
  alt,
  size,
  className,
}: {
  runPublicId: string;
  mediaKey: string;
  alt: string;
  size: number;
  className?: string;
}) {
  return (
    <Image
      src={`/api/import/runs/${encodeURIComponent(runPublicId)}/staged-image/${encodeURIComponent(mediaKey)}`}
      alt={alt}
      unoptimized
      preview={false}
      size={size}
      fit="contain"
      className={className}
      fallback={
        <span
          title="Preview no longer available"
          className="text-2xs text-muted-foreground"
        >
          —
        </span>
      }
    />
  );
}

function formatLinkLabel(url: string, title?: string | null): string {
  const cleanTitle = title?.trim();
  if (cleanTitle) return cleanTitle;
  return parseUrlHost(url) ?? url;
}

function derivedRunBadge(
  run: RunDetail,
  browserState: BrowserLiveState,
): {
  label: string;
  variant: "info" | "warning" | "destructive" | "positive" | "secondary";
  working: boolean;
} {
  if (browserState.pendingIntervention && run.status === "running") {
    return { label: "Needs you", variant: "warning", working: false };
  }
  const writes = browserState.repairWrites ?? [];
  const left = repairWritesLabel(writes, browserState.repairAsked?.length);
  if (
    run.status === "completed" &&
    (run.dispatch?.error || run.failureCode || run.captureStopCode)
  ) {
    return {
      label: left ? `${left} · Warning` : "Completed with warning",
      variant: "warning",
      working: false,
    };
  }
  const proposal = browserState.latestProposal;
  if (proposal) {
    if (proposal.status === "applied") {
      if (proposal.proposal.actions.length === 0) {
        return {
          label: "No changes",
          variant: "secondary",
          working: false,
        };
      }
      const failedCount = proposal.applyResult?.failedCount ?? 0;
      const count = proposal.applyResult?.appliedCount ?? 0;
      if (failedCount > 0) {
        return {
          label: `Applied ${count} (${failedCount} failed)`,
          variant: "warning",
          working: false,
        };
      }
      return {
        label:
          count > 0
            ? `Applied ${count} change${count === 1 ? "" : "s"}`
            : "Applied",
        variant: "positive",
        working: false,
      };
    }
    if (proposal.status === "reverted") {
      return { label: "Reverted", variant: "secondary", working: false };
    }
  }
  if (run.status === "failed" || run.status === "dispatch_failed") {
    return { label: "Failed", variant: "destructive", working: false };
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
    if (!done)
      return { label: "Completed", variant: "positive", working: false };
    const missing = browserState.stage === "completed" ? "" : " · No summary";
    return { label: done + missing, variant, working: false };
  }
  if (browserState.stage === "waiting_for_chrome") {
    return { label: "Reading page", variant: "info", working: true };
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

const orderCaptureReply = z.union([
  z.object({
    ok: z.literal(true),
    opened: z.never().optional(),
    // Non-order clip stages (`created`, `attached`) are invalid for order imports.
    stage: browserClipStage.exclude(["created", "attached"]),
    runShortcode: runShortcode.optional(),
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
  if (data.stage === "captured" && data.runShortcode) {
    toast.info(`Cubby is working on order #${orderId}.`, {
      description: <EntityRefLink entity="run" id={data.runShortcode} />,
    });
    return false;
  }
  toast.success(`Imported order #${orderId} via Chrome.`);
  return true;
}

type InterventionDraft = { url: string; note: string };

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
  const reversibleActionIds = outcomes
    .filter(
      (o) =>
        (localOutcomesOverride.get(o.actionId) ?? o.status) === "applied" &&
        o.undo?.reversible &&
        !o.undo.undoneAt,
    )
    .map((o) => o.actionId);
  const stagedEntries = Object.entries(browserState.stagedImages ?? {});
  const rawFindings = proposal?.proposal.findings ?? [];
  // Gaps and warnings first, notes after.
  const findings = [...rawFindings].sort((a, b) => {
    const rank = (severity: string) =>
      severity === "gap" ? 0 : severity === "warning" ? 1 : 2;
    return rank(a.severity) - rank(b.severity);
  });
  const actions = proposal?.proposal.actions ?? [];
  const isAutoApplied =
    proposal?.applyResult?.decisionSource === "auto" ||
    proposal?.applyResult?.decisionSource === "mixed";
  return {
    badge: derivedRunBadge(run, browserState),
    outcomeByActionId,
    reversibleActionIds,
    stagedEntries,
    findings,
    actions,
    isAutoApplied,
    summaryText: proposal?.proposal.summary ?? browserState.stageLabel ?? "",
    readbackVerified: Boolean(proposal?.applyResult?.readbackVerified),
  };
}

/** One-line summary for the folded Evidence section heading. */
export function summarizeRepairEvidence(
  browserState: BrowserLiveState | undefined,
): string | null {
  if (!browserState) return null;
  const pages = browserState.visitedPages.length;
  const photos = Object.keys(browserState.stagedImages ?? {}).length;
  const parts = [
    pages > 0 ? countLabel(pages, "store page") : null,
    photos > 0 ? countLabel(photos, "photo") : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" · ") : null;
}

function resolveChromeWakeTarget(
  run: RunDetail | undefined,
  effectiveRunId: string,
  browserState: BrowserLiveState | undefined,
  chromeConnected: boolean,
): string | undefined {
  if (run?.status !== "running" || !chromeConnected) return undefined;
  const stage = browserState?.stage;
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
  return waitingForCommand ? (pendingPage ?? effectiveRunId) : undefined;
}

interface SendState {
  key: string;
  /** The agent reads already requested when the send settled. */
  requests: number;
  kind: "sent" | "unconfirmed";
}

function resolveInterventionViewState({
  effectiveRunId,
  runIsActive,
  observationFresh,
  rawIntervention,
  sendState,
}: {
  effectiveRunId: string;
  runIsActive: boolean;
  observationFresh: boolean;
  rawIntervention: BrowserLiveState["pendingIntervention"] | null;
  sendState: SendState | null;
}) {
  const liveIntervention =
    runIsActive && observationFresh ? rawIntervention : null;
  const rawReplyKey = liveIntervention
    ? JSON.stringify([
        effectiveRunId,
        liveIntervention.taskId,
        liveIntervention.interventionId,
      ])
    : null;
  const sendLocked = Boolean(
    rawReplyKey !== null && sendState !== null && sendState.key === rawReplyKey,
  );
  const unconfirmedDelivery = Boolean(
    sendState !== null &&
    sendState.kind === "unconfirmed" &&
    runIsActive &&
    (rawReplyKey === null || sendState.key === rawReplyKey),
  );
  return {
    intervention: sendLocked ? null : liveIntervention,
    replyKey: sendLocked ? null : rawReplyKey,
    unconfirmedDelivery,
  };
}

/**
 * Shared interactive controller for a purchase repair run: owns Chrome wake,
 * undo (with partial-undo `undoneActionIds`), bound-order import, and the
 * intervention reply draft keyed by `[runId, taskId, interventionId]`.
 */
export function useBrowserRepairController({
  run,
  runId,
  browserState,
  authoritativeIntervention,
  observationFresh = true,
  observedAsOf = 0,
  onRefresh,
}: {
  run: RunDetail | undefined;
  runId?: string;
  browserState: BrowserLiveState | undefined;
  /** Authoritative question from a fresh observation (undefined falls back to `browserState`). */
  authoritativeIntervention?: BrowserLiveState["pendingIntervention"] | null;
  /** False after a stream or refresh failure: withdraws approval controls while keeping the draft. */
  observationFresh?: boolean;
  /** When the observation was requested; clears a sent or unconfirmed lock once it is later than the send. */
  observedAsOf?: number;
  onRefresh?: () => void;
}) {
  const effectiveRunId = run?.publicId ?? runId ?? "";
  const queryClient = useQueryClient();
  const { status: chromeStatus } = useChromeBridgeStatus();
  const [submitting, setSubmitting] = useState(false);
  const [undoingKey, setUndoingKey] = useState<string | null>(null);
  const [importingFindingId, setImportingFindingId] = useState<string | null>(
    null,
  );
  const [localOutcomesOverride, setLocalOutcomesOverride] = useState<
    Map<string, BrowserRepairActionOutcome["status"]>
  >(() => new Map());
  const [sendState, setSendState] = useState<SendState | null>(null);

  // Only a response requested after the send settled knows about the answer;
  // one already on its way may still show the question.
  if (
    observationFresh &&
    sendState !== null &&
    observedAsOf > sendState.requests
  ) {
    setSendState(null);
  }

  const proposal = browserState?.latestProposal ?? null;
  const runIsActive = Boolean(run && ACTIVE_STATUSES.has(run.status));
  const rawIntervention =
    authoritativeIntervention !== undefined
      ? authoritativeIntervention
      : (browserState?.pendingIntervention ?? null);

  // Key drafts by run + task + intervention so transient missing snapshots,
  // observation errors, or unconfirmed sends keep the reply, text typed during
  // a send survives, and a replaced question never inherits the previous reply.
  const [reply, setReply] = useState<{
    key: string;
    draft: InterventionDraft;
  } | null>(null);
  const { intervention, replyKey, unconfirmedDelivery } =
    resolveInterventionViewState({
      effectiveRunId,
      runIsActive,
      observationFresh,
      rawIntervention,
      sendState,
    });

  useEffect(() => {
    setLocalOutcomesOverride(new Map());
  }, [proposal?.proposalId]);

  const wakeTarget = resolveChromeWakeTarget(
    run,
    effectiveRunId,
    browserState,
    Boolean(chromeStatus?.connected),
  );
  useEffect(() => {
    if (wakeTarget) void wakeChromeAgentCommands();
  }, [wakeTarget]);

  const canImportBoundOrder = Boolean(
    chromeStatus?.connected &&
    chromeStatus.version &&
    compareSemver(chromeStatus.version, "0.14.1") >= 0,
  );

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

  const handleUndo = async (actionIds?: string[]) => {
    if (!proposal || !effectiveRunId) return;
    const key = actionIds?.length ? actionIds.join(",") : "__all__";
    setUndoingKey(key);
    try {
      const response = await fetch(
        `/api/import/runs/${encodeURIComponent(effectiveRunId)}/browser-decision`,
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
    } catch (error) {
      showErrorToast(error, "Could not undo repair.");
    } finally {
      setUndoingKey(null);
    }
  };

  const draft: InterventionDraft =
    replyKey !== null && reply?.key === replyKey
      ? reply.draft
      : { url: "", note: "" };

  const setDraft = (next: InterventionDraft) => {
    if (replyKey === null) return;
    setReply({ key: replyKey, draft: next });
  };

  const clearSubmittedDraft = (key: string, submitted: InterventionDraft) => {
    setReply((current) =>
      current &&
      current.key === key &&
      current.draft.url === submitted.url &&
      current.draft.note === submitted.note
        ? null
        : current,
    );
  };

  const recordSendResult = (key: string, kind: "sent" | "unconfirmed") => {
    setSendState({ key, requests: latestObservationRequest(), kind });
  };

  const model =
    run && browserState
      ? deriveBrowserRepairModel(run, browserState, localOutcomesOverride)
      : null;

  return {
    model,
    proposal,
    intervention,
    replyKey,
    unconfirmedDelivery,
    recordSendResult,
    draft,
    setDraft,
    clearSubmittedDraft,
    submitting,
    setSubmitting,
    undoingKey,
    importingFindingId,
    localOutcomesOverride,
    chromeConnected: Boolean(chromeStatus?.connected),
    canImportBoundOrder,
    handleOpenInChrome,
    handleImportMissingOrder,
    handleUndo,
  };
}

type BrowserRepairController = ReturnType<typeof useBrowserRepairController>;

/** Needs-you Chrome prompt, built on `Alert` with draft survival across polls and sends. */
export function RepairInterventionAlert({
  runId,
  intervention,
  replyKey,
  draft,
  onDraftChange,
  onSubmitted,
  onSendResult,
  chromeConnected,
  submitting,
  setSubmitting,
  onOpenInChrome,
  onRefresh,
}: {
  runId: RunDetail["publicId"];
  intervention: NonNullable<BrowserLiveState["pendingIntervention"]>;
  replyKey: string;
  draft: InterventionDraft;
  onDraftChange: (draft: InterventionDraft) => void;
  onSubmitted: (key: string, submitted: InterventionDraft) => void;
  onSendResult?: (key: string, kind: "sent" | "unconfirmed") => void;
  chromeConnected: boolean;
  submitting: boolean;
  setSubmitting: (busy: boolean) => void;
  onOpenInChrome: (url: string) => void;
  onRefresh?: () => void;
}) {
  const handleIntervention = async (action: "continue" | "cancel") => {
    const submitted = { ...draft };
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
              submitted.url.trim()
                ? { url: submitted.url.trim() }
                : {}),
              ...(submitted.note.trim() ? { note: submitted.note.trim() } : {}),
            },
          }),
        },
      );
      if (!response.ok) {
        const err = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        if (response.status >= 500) {
          onSendResult?.(replyKey, "unconfirmed");
        }
        toast.error(err?.error ?? "Could not submit response.");
        return;
      }
      onSubmitted(replyKey, submitted);
      onSendResult?.(replyKey, "sent");
      toast.success(
        action === "continue"
          ? "Resuming investigation…"
          : "Cancelled wait — continuing.",
      );
      onRefresh?.();
    } catch (error) {
      onSendResult?.(replyKey, "unconfirmed");
      showErrorToast(
        error,
        "Could not confirm delivery. Check the Run before trying again.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Alert variant="warning" data-testid="repair-intervention">
      <WarningIcon aria-hidden="true" />
      <AlertTitle className="flex flex-wrap items-center gap-2 text-xs">
        <span>Action needed in Chrome</span>
        <Badge variant="warning" size="xs">
          {interventionLabel(intervention.kind)}
        </Badge>
      </AlertTitle>
      <AlertDescription className="mt-1.5 space-y-2.5 text-xs">
        <p className="text-foreground">{intervention.prompt}</p>
        <Row gap="xs" wrap>
          {intervention.kind === "missing_url" ? (
            <Input
              type="url"
              aria-label="Order page URL"
              placeholder="https://store.example.com/orders/..."
              value={draft.url}
              onChange={(event) =>
                onDraftChange({ ...draft, url: event.target.value })
              }
              className="h-8 max-w-sm text-xs"
            />
          ) : null}
          <Input
            type="text"
            aria-label="Note for agent"
            placeholder="Optional note…"
            value={draft.note}
            onChange={(event) =>
              onDraftChange({ ...draft, note: event.target.value })
            }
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
      </AlertDescription>
    </Alert>
  );
}

/** One unified findings list, gaps and warnings first, built on `RecordList` + `RecordRow`. */
function RepairFindingsList({
  findings,
  visitedPages,
  canImportBoundOrder,
  importingFindingId,
  onImportMissingOrder,
}: {
  findings: NonNullable<
    BrowserLiveState["latestProposal"]
  >["proposal"]["findings"];
  visitedPages: BrowserLiveState["visitedPages"];
  canImportBoundOrder: boolean;
  importingFindingId: string | null;
  onImportMissingOrder: (
    findingId: string,
    url: string,
    orderId: string,
  ) => void;
}) {
  const prefix = useRunAnchorPrefix();
  if (findings.length === 0) return null;
  return (
    <section aria-label="Findings" className="grid min-w-0 gap-2">
      <div className="flex items-baseline gap-2">
        <h3 className="text-sm font-semibold text-foreground-strong">
          Findings
        </h3>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {findings.length}
        </span>
      </div>
      <RecordList aria-label="Repair findings">
        {findings.map((finding) => {
          const severity = FINDING_SEVERITY_LABEL[finding.severity] ?? {
            label: "Note",
            variant: "info" as const,
          };
          const matchedPage = finding.sourceUrl
            ? (visitedPages.find(
                (page) =>
                  page.url === finding.sourceUrl && page.inspectedDetail,
              ) ?? visitedPages.find((page) => page.url === finding.sourceUrl))
            : undefined;
          const linkUrl = finding.sourceUrl ?? null;
          const linkText = linkUrl
            ? formatLinkLabel(linkUrl, matchedPage?.title)
            : null;

          const hasDetail = Boolean(
            finding.detail ||
            finding.evidenceQuote ||
            (linkUrl && linkText) ||
            finding.missingOrder,
          );
          const dotState =
            finding.severity === "gap"
              ? "failed"
              : finding.severity === "warning"
                ? "warning"
                : "done";

          return (
            <RecordRow
              key={finding.id}
              leading={
                <RecordDot
                  state={dotState}
                  label={severity.label}
                  spoken={false}
                />
              }
              primary={
                <Row
                  id={`${prefix}repair-finding-${finding.id}`}
                  tabIndex={-1}
                  gap="xs"
                  align="center"
                  wrap
                  className="outline-none"
                >
                  <Badge variant={severity.variant} size="xs">
                    {severity.label}
                  </Badge>
                  <span className="text-sm font-medium text-foreground">
                    <ShortcodeProse>{finding.title}</ShortcodeProse>
                  </span>
                </Row>
              }
              detail={
                hasDetail ? (
                  <div className="space-y-1.5 text-xs text-muted-foreground">
                    {finding.detail ? (
                      <MarkdownText className="text-xs text-muted-foreground">
                        {finding.detail}
                      </MarkdownText>
                    ) : null}
                    {finding.evidenceQuote ? (
                      <blockquote className="border-l-2 border-border pl-2 text-2xs wrap-anywhere whitespace-pre-wrap text-muted-foreground">
                        {finding.evidenceQuote}
                      </blockquote>
                    ) : null}
                    {linkUrl && linkText ? (
                      <div>
                        <a
                          href={linkUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-xs text-link hover:underline"
                        >
                          <WebIcon className="size-3" aria-hidden="true" />
                          <span>{linkText}</span>
                        </a>
                      </div>
                    ) : null}
                    {finding.missingOrder ? (
                      <Row gap="xs" align="center" wrap className="pt-0.5">
                        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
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
                ) : null
              }
            />
          );
        })}
      </RecordList>
    </section>
  );
}

/** Repair outcome headline, context refs, summary prose, findings and order comparison. */
export function RepairOutcomeSection({
  browserState,
  controller,
}: {
  browserState: BrowserLiveState;
  controller: BrowserRepairController;
}) {
  const { model, chromeConnected } = controller;
  if (!model) return null;
  const savedOrders = browserState.savedOrders;
  const storeDetails =
    savedOrders?.storeDetails && savedOrders.storeDetails.total > 0
      ? savedOrders.storeDetails
      : null;
  const stats = [
    savedOrders
      ? `${savedOrders.loaded}/${savedOrders.total} saved orders loaded`
      : null,
    storeDetails
      ? `${storeDetails.opened}/${storeDetails.total} store order ${storeDetails.total === 1 ? "detail" : "details"} opened`
      : null,
    `${browserState.observationsUsed}/${browserState.maxObservations} pages`,
    model.readbackVerified ? "Totals verified" : null,
  ].filter((stat): stat is string => stat !== null);

  return (
    <Stack gap="md">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Row gap="xs" align="center" wrap>
          {model.badge.working ? <Spinner aria-hidden="true" /> : null}
          <Badge variant={model.badge.variant}>{model.badge.label}</Badge>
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
        </Row>
        <Row gap="xs" align="center">
          {stats.length > 0 ? (
            <span className="max-w-full text-xs text-muted-foreground tabular-nums">
              {stats.join(" · ")}
            </span>
          ) : null}
          {browserState.stage === "waiting_for_chrome" && chromeConnected ? (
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

      {model.summaryText ? (
        <MarkdownText className="max-w-[75ch] text-sm text-foreground">
          {model.summaryText}
        </MarkdownText>
      ) : null}

      <RepairFindingsList
        findings={model.findings}
        visitedPages={browserState.visitedPages}
        canImportBoundOrder={controller.canImportBoundOrder}
        importingFindingId={controller.importingFindingId}
        onImportMissingOrder={(id, url, orderId) =>
          void controller.handleImportMissingOrder(id, url, orderId)
        }
      />

      <RepairOrderReview
        state={browserState}
        actionStatus={(action) => {
          const status =
            controller.localOutcomesOverride.get(action.id) ??
            model.outcomeByActionId.get(action.id)?.status;
          return [ACTION_KIND_LABELS[action.kind], status ?? "Suggested"].join(
            " · ",
          );
        }}
      />
    </Stack>
  );
}

function RepairActionEntityRefs({
  action,
  outcome,
}: {
  action: BrowserRepairAction;
  outcome: BrowserRepairActionOutcome | undefined;
}) {
  return (
    <>
      {action.purchaseShortcode ? (
        <EntityRefLink entity="purchase" id={action.purchaseShortcode} />
      ) : null}
      {action.kind === "link_expense_product" ? (
        <EntityRefLink entity="expense" id={action.expenseShortcode} />
      ) : null}
      {outcome?.entityShortcode && action.kind === "link_expense_product" ? (
        <EntityRefLink entity="product" id={outcome.entityShortcode} />
      ) : action.kind === "link_expense_product" &&
        action.existingProductShortcode ? (
        <EntityRefLink entity="product" id={action.existingProductShortcode} />
      ) : null}
      {action.kind === "attach_product_cover" ||
      action.kind === "update_product_metadata" ? (
        <EntityRefLink entity="product" id={action.productShortcode} />
      ) : null}
    </>
  );
}

interface RepairActionDetailInput {
  action: BrowserRepairAction;
  change: string | null;
  effectiveStatus: BrowserRepairActionOutcome["status"] | null;
  outcome: BrowserRepairActionOutcome | undefined;
}

function resolveRepairActionDetail({
  action,
  change,
  effectiveStatus,
  outcome,
}: RepairActionDetailInput) {
  const outcomeDetail =
    (effectiveStatus === "failed" || effectiveStatus === "undone") &&
    outcome?.status === effectiveStatus
      ? outcome.detail
      : null;
  const evidence =
    action.kind === "record_browser_evidence"
      ? (action.productEvidence ?? [])
      : [];
  const showChange = Boolean(change && change !== action.rationale);
  return { outcomeDetail, evidence, showChange };
}

function hasRepairActionDetail(input: RepairActionDetailInput) {
  const { outcomeDetail, evidence, showChange } =
    resolveRepairActionDetail(input);
  return Boolean(
    evidence.length || showChange || input.action.rationale || outcomeDetail,
  );
}

function RepairActionDetail(input: RepairActionDetailInput) {
  const { action, change } = input;
  const { outcomeDetail, evidence, showChange } =
    resolveRepairActionDetail(input);
  if (!evidence.length && !showChange && !action.rationale && !outcomeDetail) {
    return null;
  }
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      {evidence.map((entry) => (
        <div key={JSON.stringify(entry)} className="wrap-anywhere">
          <EntityRefLink entity="product" id={entry.productShortcode} />
          {entry.sku ? <span> SKU: {entry.sku}</span> : null}{" "}
          <a
            href={entry.url}
            target="_blank"
            rel="noreferrer"
            className="text-link hover:underline"
          >
            {formatLinkLabel(entry.url)}
          </a>
        </div>
      ))}
      {showChange ? (
        <p className="wrap-anywhere whitespace-pre-wrap text-foreground">
          {change}
        </p>
      ) : null}
      {action.rationale ? (
        <MarkdownText className="text-xs text-muted-foreground">
          {action.rationale}
        </MarkdownText>
      ) : null}
      {outcomeDetail ? (
        <p className="text-2xs wrap-anywhere text-muted-foreground">
          {outcomeDetail}
        </p>
      ) : null}
    </div>
  );
}

function entityFocusHandlers(
  entityIds: ReadonlySet<string>,
  onHoverEntityIds?: (ids: ReadonlySet<string>) => void,
) {
  if (!onHoverEntityIds || entityIds.size === 0) return {};
  return {
    onFocus: () => onHoverEntityIds(entityIds),
    onBlur: (event: React.FocusEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget)) {
        onHoverEntityIds(new Set());
      }
    },
  };
}

function entityHoverHandlers(
  entityIds: ReadonlySet<string>,
  onHoverEntityIds?: (ids: ReadonlySet<string>) => void,
) {
  if (!onHoverEntityIds || entityIds.size === 0) return {};
  return {
    onMouseEnter: () => onHoverEntityIds(entityIds),
    onMouseLeave: () => onHoverEntityIds(new Set()),
  };
}

function RepairActionRow({
  run,
  browserState,
  action,
  outcome,
  effectiveStatus,
  prefix,
  undoingKey,
  onUndo,
  highlightedEntityIds,
  onHoverEntityIds,
}: {
  run: RunDetail;
  browserState: BrowserLiveState;
  action: BrowserRepairAction;
  outcome: BrowserRepairActionOutcome | undefined;
  effectiveStatus: BrowserRepairActionOutcome["status"] | null;
  prefix: string;
  undoingKey: string | null;
  onUndo: (actionIds: string[]) => void;
  highlightedEntityIds?: ReadonlySet<string>;
  onHoverEntityIds?: (ids: ReadonlySet<string>) => void;
}) {
  const canUndo =
    effectiveStatus === "applied" &&
    Boolean(outcome?.undo?.reversible && !outcome.undo.undoneAt);
  const mediaKey = stagedMediaKeyOf(action);
  const change = proposedChange(action);
  const entityIds = actionEntityIds(action, outcome);
  const rowHighlighted =
    Boolean(highlightedEntityIds?.size) &&
    [...entityIds].some((id) => highlightedEntityIds?.has(id));
  const dotState =
    effectiveStatus === "applied"
      ? "done"
      : effectiveStatus === "failed"
        ? "failed"
        : effectiveStatus === "undone"
          ? "skipped"
          : "not_reached";
  const detailNode = hasRepairActionDetail({
    action,
    change,
    effectiveStatus,
    outcome,
  }) ? (
    <RepairActionDetail
      action={action}
      change={change}
      effectiveStatus={effectiveStatus}
      outcome={outcome}
    />
  ) : null;

  return (
    <div
      className="contents"
      {...entityFocusHandlers(entityIds, onHoverEntityIds)}
    >
      <RecordRow
        className={rowHighlighted ? "bg-row-selected/60" : undefined}
        clip={false}
        data-highlighted={rowHighlighted ? "true" : undefined}
        {...entityHoverHandlers(entityIds, onHoverEntityIds)}
        leading={
          <RecordDot state={dotState} label={effectiveStatus ?? "Suggested"} />
        }
        primary={
          <Row
            id={`${prefix}repair-change-${action.id}`}
            tabIndex={-1}
            gap="xs"
            align="center"
            wrap
            className="outline-none"
          >
            {mediaKey && browserState.stagedImages?.[mediaKey] ? (
              <StagedImageThumb
                runPublicId={run.publicId}
                mediaKey={mediaKey}
                alt={browserState.stagedImages[mediaKey]?.alt || "Staged cover"}
                size={32}
                className="rounded border border-border bg-muted/30"
              />
            ) : null}
            <span className="font-medium text-foreground">{action.label}</span>
            <Badge variant="secondary" size="xs">
              {ACTION_KIND_LABELS[action.kind]}
            </Badge>
            {outcome?.landedCostAttribution ? (
              <Badge variant="info" size="xs">
                Landed-cost
              </Badge>
            ) : null}
            {outcome?.decisionSource === "auto" &&
            effectiveStatus === "applied" ? (
              <Badge variant="positive" size="xs">
                Auto
              </Badge>
            ) : null}
            {effectiveStatus === "undone" ? (
              <Badge variant="secondary" size="xs">
                Undone
              </Badge>
            ) : null}
            {effectiveStatus === "failed" ? (
              <Badge variant="destructive" size="xs">
                Failed
              </Badge>
            ) : null}
          </Row>
        }
        secondary={
          entityIds.size > 0 ? (
            <Row gap="xs" align="center" wrap>
              <RepairActionEntityRefs action={action} outcome={outcome} />
            </Row>
          ) : undefined
        }
        detail={detailNode}
        actions={
          canUndo ? (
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
          ) : null
        }
      />
    </div>
  );
}

/** What changed during a repair: direct writes, questions asked, and proposal actions with Undo. */
export function RepairChangesSection({
  run,
  browserState,
  controller,
  highlightedEntityIds,
  onHoverEntityIds,
}: {
  run: RunDetail;
  browserState: BrowserLiveState;
  controller: BrowserRepairController;
  highlightedEntityIds?: ReadonlySet<string>;
  onHoverEntityIds?: (ids: ReadonlySet<string>) => void;
}) {
  const prefix = useRunAnchorPrefix();
  const { model, proposal, localOutcomesOverride, undoingKey, handleUndo } =
    controller;
  if (!model) return null;
  const writes = (browserState.repairWrites ?? []).filter(
    (write) => write.kind !== "save_product_fact",
  );
  const asked = browserState.repairAsked ?? [];
  const hasAnything =
    writes.length > 0 || asked.length > 0 || model.actions.length > 0;
  if (!hasAnything) return null;

  return (
    <section aria-label="What changed" className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h3 className="text-sm font-semibold text-foreground-strong">
            What changed
          </h3>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {writes.length + asked.length + model.actions.length}
          </span>
        </div>
        {model.reversibleActionIds.length > 0 ? (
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
            Undo all ({model.reversibleActionIds.length})
          </Button>
        ) : null}
      </div>

      {proposal?.status === "findings_only" && model.actions.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          {writes.length
            ? "The changes below were saved on their own."
            : "This investigation made no changes."}{" "}
          Suggested edits need a fresh check before they can be applied.
        </p>
      ) : null}

      <RecordList
        aria-label={
          writes.length + asked.length > 0 && model.actions.length === 0
            ? "Saved and asked"
            : "Repair changes"
        }
      >
        {writes.map((write) => (
          <RecordRow
            key={`write:${write.receiptRef}:${write.kind}`}
            leading={
              <RecordDot
                state={write.undone ? "skipped" : "done"}
                label={write.undone ? "Undone" : "Saved"}
              />
            }
            primary={
              <Row gap="xs" align="center" wrap>
                <span>
                  {"pageOnly" in write
                    ? "Added a store page to"
                    : write.kind === "link_products"
                      ? "Linked"
                      : write.kind === "save_product_cover"
                        ? "Added a cover photo to"
                        : write.kind === "save_order_page"
                          ? "Saved the order page of"
                          : `Added ${write.itemCount} item${write.itemCount === 1 ? "" : "s"} to`}
                </span>
                {!("pageOnly" in write) && write.kind === "link_products" ? (
                  <>
                    <EntityRefLink
                      entity="expense"
                      id={write.expenseShortcode}
                    />
                    <span>to</span>
                  </>
                ) : null}
                {"productShortcode" in write ? (
                  <EntityRefLink entity="product" id={write.productShortcode} />
                ) : (
                  <EntityRefLink
                    entity="purchase"
                    id={write.purchaseShortcode}
                  />
                )}
                {write.undone ? (
                  <Badge variant="secondary" size="xs">
                    Undone
                  </Badge>
                ) : null}
              </Row>
            }
          />
        ))}

        {asked.map(({ slot, purchaseShortcode, title }) => (
          <RecordRow
            key={`asked:${purchaseShortcode}:${slot}`}
            leading={<RecordDot state="warning" label="Asked" />}
            primary={
              <Row gap="xs" align="center" wrap>
                <span>Asked about “{title}” on</span>
                <EntityRefLink entity="purchase" id={purchaseShortcode} />
              </Row>
            }
          />
        ))}

        {model.actions.map((action) => {
          const outcome = model.outcomeByActionId.get(action.id);
          const effectiveStatus =
            localOutcomesOverride.get(action.id) ?? outcome?.status ?? null;
          return (
            <RepairActionRow
              key={action.id}
              run={run}
              browserState={browserState}
              action={action}
              outcome={outcome}
              effectiveStatus={effectiveStatus}
              prefix={prefix}
              undoingKey={undoingKey}
              onUndo={(ids) => void handleUndo(ids)}
              highlightedEntityIds={highlightedEntityIds}
              onHoverEntityIds={onHoverEntityIds}
            />
          );
        })}
      </RecordList>

      {model.isAutoApplied && model.reversibleActionIds.length > 0 ? (
        <p className="text-2xs text-muted-foreground">
          Auto-applied (exact match · no money edits) · reversible anytime
        </p>
      ) : null}
    </section>
  );
}

/** Captured store pages and staged photos for the folded Evidence section. */
export function RepairEvidenceBody({
  runPublicId,
  browserState,
}: {
  runPublicId: string;
  browserState: BrowserLiveState;
}) {
  const stagedEntries = Object.entries(browserState.stagedImages ?? {});
  const pages = browserState.visitedPages;
  if (pages.length === 0 && stagedEntries.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No store pages or photos were captured for this repair.
      </p>
    );
  }
  return (
    <Stack gap="sm">
      {pages.length > 0 ? (
        <RecordList aria-label="Visited store pages">
          {pages.map((page) => (
            <RecordRow
              key={page.pageRef}
              leading={
                <span className="font-mono text-2xs text-muted-foreground">
                  {page.pageRef}
                </span>
              }
              primary={
                <a
                  href={page.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 text-sm text-link hover:underline"
                >
                  <WebIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 wrap-anywhere">
                    {formatLinkLabel(page.url, page.title)}
                  </span>
                </a>
              }
              secondary={
                page.inspectedDetail ? "Order detail inspected" : undefined
              }
            />
          ))}
        </RecordList>
      ) : null}

      {stagedEntries.length > 0 ? (
        <Row gap="sm" wrap align="center">
          {stagedEntries.map(([key, meta]) => (
            <div
              key={key}
              className="flex items-center gap-2 rounded-well border border-border bg-well/40 p-1.5 text-xs"
            >
              <StagedImageThumb
                runPublicId={runPublicId}
                mediaKey={key}
                alt={meta.alt || "Staged photo"}
                size={40}
                className="rounded"
              />
              <EntityRefLink entity="image" id={key} />
            </div>
          ))}
        </Row>
      ) : null}
    </Stack>
  );
}

/** Browser command timings and capture exchanges (Telemetry tab only per audit E7). */
export function RepairBrowserCommands({
  runPublicId,
  browserState,
}: {
  runPublicId: string;
  browserState: BrowserLiveState | undefined;
}) {
  const commands = browserState?.browserCommands ?? [];
  if (commands.length === 0) return null;
  return (
    <Stack gap="sm">
      {commands.map((command) => (
        <div key={command.pageRef} className="text-xs text-muted-foreground">
          <div className="font-mono text-2xs tabular-nums">
            {command.source} · {command.kind} · {command.host} ·{" "}
            {command.status}
            {command.deviceLabel ? ` · ${command.deviceLabel}` : ""}
            {command.elapsedMs !== undefined &&
              (command.pickupMs === undefined
                ? ` · ${formatDuration(command.elapsedMs)} total`
                : ` · ${formatDuration(command.pickupMs)} to claim · ${formatDuration(command.elapsedMs - command.pickupMs)} to report`)}
          </div>
          {command.captureMs ? (
            <CaptureTimings captureMs={command.captureMs} className="mt-0.5" />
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
    </Stack>
  );
}

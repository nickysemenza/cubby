import type {
  BrowserLiveState,
  BrowserRepairAction,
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
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { Spinner } from "~/ui/primitives/spinner";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const ACTION_KIND_LABELS: Record<BrowserRepairAction["kind"], string> = {
  link_expense_product: "Link Product",
  attach_product_cover: "Cover photo",
  update_purchase_metadata: "Metadata",
  record_browser_evidence: "Evidence",
  note_financial_discrepancy: "Discrepancy note",
};

const STAGE_BADGE_VARIANT: Record<
  NonNullable<BrowserLiveState["stage"]>,
  "info" | "warning" | "positive" | "secondary"
> = {
  inspecting_cubby: "info",
  waiting_for_chrome: "info",
  analyzing: "info",
  awaiting_member: "warning",
  awaiting_approval: "warning",
  applying_repair: "info",
  completed: "positive",
};

function StagedImagePreview({
  runPublicId,
  stagedMediaKey,
  stagedImages,
}: {
  runPublicId: string;
  stagedMediaKey: string;
  stagedImages: BrowserLiveState["stagedImages"];
}) {
  const preview = stagedImages?.[stagedMediaKey];
  const authorizedSrc = `/api/import/runs/${encodeURIComponent(runPublicId)}/staged-image/${encodeURIComponent(stagedMediaKey)}`;
  return (
    <Row gap="xs" align="center" wrap className="mt-1">
      <img
        src={authorizedSrc}
        alt={preview?.alt || "Staged product cover preview"}
        className="size-10 rounded border border-border object-cover"
      />
      <EntityRefLink entity="image" id={stagedMediaKey} />
    </Row>
  );
}

/**
 * Renders the exact canonical fields that will be written when this action is
 * approved, so approval never relies solely on model-authored labels.
 */
function ActionMutationPreview({
  runPublicId,
  action,
  stagedImages,
}: {
  runPublicId: string;
  action: BrowserRepairAction;
  stagedImages: BrowserLiveState["stagedImages"];
}) {
  if (action.kind === "link_expense_product") {
    return (
      <div className="mt-1.5 space-y-1 rounded bg-muted/40 p-2 text-xs">
        <div>
          <span className="text-muted-foreground">Target expense: </span>
          <EntityRefLink entity="expense" id={action.expenseShortcode} />
        </div>
        {action.existingProductShortcode ? (
          <div>
            <span className="text-muted-foreground">
              Link existing product:{" "}
            </span>
            <EntityRefLink
              entity="product"
              id={action.existingProductShortcode}
            />
          </div>
        ) : action.createProduct ? (
          <div className="space-y-0.5">
            <div className="font-medium text-foreground">
              Create Product: {action.createProduct.name}
            </div>
            {action.createProduct.brand ? (
              <div className="text-muted-foreground">
                Brand: {action.createProduct.brand}
              </div>
            ) : null}
            {action.createProduct.sku ? (
              <div className="text-muted-foreground">
                SKU: {action.createProduct.sku}
              </div>
            ) : null}
            {action.createProduct.productUrl ? (
              <div className="truncate text-muted-foreground">
                URL:{" "}
                <a
                  href={action.createProduct.productUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="underline"
                >
                  {action.createProduct.productUrl}
                </a>
              </div>
            ) : null}
            {action.createProduct.stagedMediaKey ? (
              <StagedImagePreview
                runPublicId={runPublicId}
                stagedMediaKey={action.createProduct.stagedMediaKey}
                stagedImages={stagedImages}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }
  if (action.kind === "attach_product_cover") {
    return (
      <div className="mt-1.5 space-y-1 rounded bg-muted/40 p-2 text-xs">
        <div>
          <span className="text-muted-foreground">Target product: </span>
          <EntityRefLink entity="product" id={action.productShortcode} />
        </div>
        <StagedImagePreview
          runPublicId={runPublicId}
          stagedMediaKey={action.stagedMediaKey}
          stagedImages={stagedImages}
        />
      </div>
    );
  }
  if (action.kind === "update_purchase_metadata") {
    return (
      <div className="mt-1.5 space-y-0.5 rounded bg-muted/40 p-2 text-xs">
        {action.orderId ? (
          <div>
            <span className="text-muted-foreground">Order ID: </span>
            <span className="font-mono">{action.orderId}</span>
          </div>
        ) : null}
        {action.orderLocatorUrl ? (
          <div className="truncate">
            <span className="text-muted-foreground">Order locator URL: </span>
            <a
              href={action.orderLocatorUrl}
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              {action.orderLocatorUrl}
            </a>
          </div>
        ) : null}
        {action.notes ? (
          <div className="whitespace-pre-wrap">
            <span className="text-muted-foreground">Append notes: </span>
            {action.notes}
          </div>
        ) : null}
      </div>
    );
  }
  if (action.kind === "record_browser_evidence") {
    return (
      <div className="mt-1.5 space-y-1 rounded bg-muted/40 p-2 text-xs">
        {action.detailUrl ? (
          <div className="truncate">
            <span className="text-muted-foreground">Order detail URL: </span>
            <a
              href={action.detailUrl}
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              {action.detailUrl}
            </a>
          </div>
        ) : null}
        {action.productEvidence?.map((ev) => (
          <div key={`${ev.productShortcode}-${ev.url}`} className="truncate">
            <EntityRefLink entity="product" id={ev.productShortcode} /> →{" "}
            <a
              href={ev.url}
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              {ev.url}
            </a>
            {ev.sku ? ` (SKU: ${ev.sku})` : ""}
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="mt-1.5 rounded bg-muted/40 p-2 text-xs whitespace-pre-wrap">
      <span className="text-muted-foreground">Append audit note: </span>
      {action.note}
    </div>
  );
}

/**
 * Interactive workspace for a `purchase_repair` Pi Run:
 * - Streams live stage & visited pages from `BrowserInvestigationDoc`
 * - Automatically wakes the connected Chrome extension while commands wait
 * - Renders `ask_member` sign-in / URL intervention cards with 1-click Chrome open
 * - Renders `propose_purchase_repair` cited findings & per-action approval controls
 */
export function BrowserRepairRunView({
  run,
  browserState,
}: {
  run: RunDetail;
  browserState: BrowserLiveState | undefined;
}) {
  const { status: chromeStatus } = useChromeBridgeStatus();
  const queryClient = useQueryClient();
  const [selection, setSelection] = useState<{
    proposalId: string;
    ids: string[];
  } | null>(null);
  const [interventionUrl, setInterventionUrl] = useState("");
  const [interventionNote, setInterventionNote] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const stage = browserState?.stage;
  const proposal = browserState?.latestProposal ?? null;
  const intervention = browserState?.pendingIntervention ?? null;

  // Keep Chrome short-polling while Pi is waiting on a browser observation.
  useEffect(() => {
    if (
      run.status !== "running" ||
      !chromeStatus?.connected ||
      chromeStatus.paused
    )
      return;
    if (stage === "waiting_for_chrome" || stage === "inspecting_cubby") {
      void wakeChromeAgentCommands();
    }
  }, [run.status, stage, chromeStatus?.connected, chromeStatus?.paused]);

  const effectiveSelectedIds = !proposal
    ? []
    : proposal.status !== "proposed"
      ? (proposal.approvedActionIds ?? [])
      : selection?.proposalId === proposal.proposalId
        ? selection.ids
        : proposal.proposal.actions.map((action) => action.id);

  const toggleAction = (actionId: string) => {
    if (!proposal) return;
    const proposalId = proposal.proposalId;
    setSelection((prev) => {
      const base =
        prev?.proposalId === proposalId
          ? prev.ids
          : proposal.proposal.actions.map((action) => action.id);
      const next = base.includes(actionId)
        ? base.filter((id) => id !== actionId)
        : [...base, actionId];
      return { proposalId, ids: next };
    });
  };

  const handleOpenInChrome = async (url: string) => {
    const res = await captureUrlWithChrome({
      url,
      destination: "auto",
      openVisible: true,
    });
    if (!res.ok) toast.error(res.error);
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
        const body = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        toast.error(body?.error ?? "Could not send response to agent.");
        return;
      }
      if (action === "continue") {
        void wakeChromeAgentCommands();
        toast.success("Resumed browser investigation.");
      } else {
        toast.info("Cancelled browser wait.");
      }
      setInterventionUrl("");
      setInterventionNote("");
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
        const body = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        toast.error(body?.error ?? "Could not record repair decision.");
        return;
      }
      const saved = (await response.json().catch(() => null)) as {
        status?: string;
      } | null;
      const persistedStatus = saved?.status ?? decision;
      if (persistedStatus === "approved" || persistedStatus === "applied") {
        toast.success(
          persistedStatus === "applied"
            ? "Repairs were already applied."
            : "Approved! Applying selected repairs…",
        );
        void invalidateOperationTags(
          queryClient,
          rippleFor(["purchase", "product", "expense", "image"]),
        );
      } else {
        toast.info(`Proposal status: ${persistedStatus}.`);
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!browserState) return null;

  const isWorking =
    run.status === "running" &&
    (stage === "inspecting_cubby" ||
      stage === "waiting_for_chrome" ||
      stage === "analyzing" ||
      stage === "applying_repair");

  return (
    <Stack gap="md">
      <Panel tone="default">
        <Stack gap="sm">
          <Row justify="between" align="center" wrap gap="sm">
            <Row gap="sm" align="center" wrap>
              {isWorking ? <Spinner aria-hidden="true" /> : null}
              <Badge variant={stage ? STAGE_BADGE_VARIANT[stage] : "secondary"}>
                {stage?.replaceAll("_", " ") ?? "starting"}
              </Badge>
              {browserState.purchaseShortcode ? (
                <EntityRefLink
                  entity="purchase"
                  id={browserState.purchaseShortcode}
                />
              ) : null}
              <span className="text-sm text-foreground">
                {browserState.stageLabel}
              </span>
            </Row>
            <Row gap="xs" align="center">
              <span className="text-xs text-muted-foreground">
                {browserState.observationsUsed} / {browserState.maxObservations}{" "}
                pages
              </span>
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
          </Row>

          {browserState.visitedPages.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 text-xs text-muted-foreground">
              {browserState.visitedPages.map((page) => (
                <a
                  key={page.pageRef}
                  href={page.url}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded border border-border px-2 py-0.5 hover:bg-muted"
                >
                  {page.pageRef}: {page.title || page.url}
                </a>
              ))}
            </div>
          ) : null}
        </Stack>
      </Panel>

      {intervention ? (
        <Panel tone="warning">
          <Stack gap="sm">
            <Row justify="between" align="center" wrap gap="sm">
              <strong className="text-sm">Action needed in Chrome</strong>
              <Badge variant="warning">
                {intervention.kind.replaceAll("_", " ")}
              </Badge>
            </Row>
            <p className="text-sm">{intervention.prompt}</p>
            {intervention.kind === "missing_url" ? (
              <Input
                type="url"
                placeholder="https://store.example.com/orders/..."
                value={interventionUrl}
                onChange={(e) => setInterventionUrl(e.target.value)}
              />
            ) : null}
            <Input
              type="text"
              placeholder="Optional note for the agent…"
              value={interventionNote}
              onChange={(e) => setInterventionNote(e.target.value)}
            />
            <Row gap="xs" wrap>
              {intervention.openUrl && chromeStatus?.connected ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleOpenInChrome(intervention.openUrl!)}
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
                {submitting ? <Spinner className="mr-1.5" /> : null}
                Continue investigation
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
        </Panel>
      ) : null}

      {proposal ? (
        <Panel tone={proposal.status === "proposed" ? "warning" : "default"}>
          <Stack gap="md">
            <Row justify="between" align="center" wrap gap="sm">
              <strong className="text-base">
                Investigation & repair proposal
              </strong>
              <Badge
                variant={
                  proposal.status === "applied"
                    ? "positive"
                    : proposal.status === "proposed"
                      ? "warning"
                      : "secondary"
                }
              >
                {proposal.status}
              </Badge>
            </Row>

            <p className="text-sm text-foreground">
              {proposal.proposal.summary}
            </p>

            {proposal.proposal.findings.length > 0 ? (
              <Stack gap="xs">
                <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  Findings
                </h4>
                {proposal.proposal.findings.map((finding) => (
                  <div
                    key={finding.id}
                    className="rounded-md border border-border p-2.5 text-sm"
                  >
                    <Row gap="xs" align="center" wrap>
                      <Badge
                        variant={
                          finding.severity === "gap"
                            ? "warning"
                            : finding.severity === "warning"
                              ? "warning"
                              : "info"
                        }
                      >
                        {finding.severity}
                      </Badge>
                      <span className="font-medium">{finding.title}</span>
                    </Row>
                    <p className="mt-1 text-muted-foreground">
                      {finding.detail}
                    </p>
                    {finding.evidenceQuote ? (
                      <blockquote className="mt-1.5 border-l-2 border-border pl-2 text-xs text-muted-foreground italic">
                        “{finding.evidenceQuote}”
                      </blockquote>
                    ) : null}
                  </div>
                ))}
              </Stack>
            ) : null}

            {proposal.proposal.actions.length > 0 ? (
              <Stack gap="xs">
                <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  Proposed repairs
                </h4>
                {proposal.proposal.actions.map((action) => {
                  const checked = effectiveSelectedIds.includes(action.id);
                  const canEdit = proposal.status === "proposed";
                  return (
                    <label
                      key={action.id}
                      htmlFor={`repair-action-${action.id}`}
                      aria-label={action.label}
                      className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border p-2.5 text-sm"
                    >
                      <input
                        id={`repair-action-${action.id}`}
                        type="checkbox"
                        className="mt-1"
                        checked={checked}
                        disabled={!canEdit}
                        onChange={() => toggleAction(action.id)}
                      />
                      <div className="min-w-0 flex-1">
                        <Row gap="xs" align="center" wrap>
                          <Badge variant="secondary">
                            {ACTION_KIND_LABELS[action.kind]}
                          </Badge>
                          <span className="font-medium">{action.label}</span>
                          {action.kind === "link_expense_product" ? (
                            <EntityRefLink
                              entity="expense"
                              id={action.expenseShortcode}
                            />
                          ) : null}
                          {action.kind === "link_expense_product" &&
                          action.existingProductShortcode ? (
                            <EntityRefLink
                              entity="product"
                              id={action.existingProductShortcode}
                            />
                          ) : null}
                          {action.kind === "attach_product_cover" ? (
                            <EntityRefLink
                              entity="product"
                              id={action.productShortcode}
                            />
                          ) : null}
                        </Row>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {action.rationale}
                        </p>
                        <ActionMutationPreview
                          runPublicId={run.publicId}
                          action={action}
                          stagedImages={browserState.stagedImages}
                        />
                      </div>
                    </label>
                  );
                })}
              </Stack>
            ) : null}

            {proposal.status === "proposed" ? (
              <Row gap="xs" wrap>
                <Button
                  type="button"
                  size="sm"
                  disabled={submitting || effectiveSelectedIds.length === 0}
                  onClick={() => void handleProposalDecision("approved")}
                >
                  {submitting ? <Spinner className="mr-1.5" /> : null}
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
            ) : null}

            {proposal.applyResult ? (
              <Stack gap="xs">
                <h4 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  Applied results ({proposal.applyResult.appliedCount} applied ·{" "}
                  {proposal.applyResult.skippedCount} skipped ·{" "}
                  {proposal.applyResult.failedCount} failed)
                </h4>
                {proposal.applyResult.outcomes.map((outcome) => (
                  <Row
                    key={outcome.actionId}
                    gap="xs"
                    align="center"
                    wrap
                    className="text-xs"
                  >
                    <Badge
                      variant={
                        outcome.status === "applied"
                          ? "positive"
                          : outcome.status === "failed"
                            ? "warning"
                            : "secondary"
                      }
                    >
                      {outcome.status}
                    </Badge>
                    <span>{outcome.detail}</span>
                  </Row>
                ))}
              </Stack>
            ) : null}
          </Stack>
        </Panel>
      ) : null}
    </Stack>
  );
}

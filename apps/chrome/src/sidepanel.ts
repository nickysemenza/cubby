/**
 * Persistent Chrome Side Panel for live Pi investigations.
 *
 * Survives popup close and tab switches: shows pages Chrome read, sign-in
 * handoffs (open store page + continue), findings, and inline non-financial
 * proposal approvals (product links, covers, metadata, evidence). Financial
 * or discrepancy items always stay gated to Cubby web.
 */
import type {
  RunDecisionResponse,
  RunInterventionResponse,
  RunStatusResponse,
} from "./api.ts";
import { displayDomain } from "./deny-list.ts";
import { sendToWorker } from "./messages.ts";
import { readSession, readState, type SessionState } from "./state.ts";

type ActiveRunSession = NonNullable<SessionState["activeRun"]>;

const byId = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

const subtitleEl = byId("panel-subtitle");
const stagePill = byId("run-stage-pill");
const emptyState = byId("empty-state");
const runBody = byId("run-body");
const runTarget = byId("run-target");
const runCode = byId("run-code");
const runSummary = byId("run-summary");
const openCubby = byId<HTMLAnchorElement>("open-cubby");
const dismissBtn = byId<HTMLButtonElement>("dismiss-run");

const interventionCard = byId("intervention-card");
const interventionKind = byId("intervention-kind");
const interventionPrompt = byId("intervention-prompt");
const interventionOpen = byId<HTMLButtonElement>("intervention-open");
const interventionContinue = byId<HTMLButtonElement>("intervention-continue");
const interventionCancel = byId<HTMLButtonElement>("intervention-cancel");
const interventionStatus = byId("intervention-status");

const stepsCard = byId("steps-card");
const stepsList = byId("steps-list");
const findingsCard = byId("findings-card");
const findingsList = byId("findings-list");

const proposalCard = byId("proposal-card");
const proposalStatus = byId("proposal-status");
const proposalSummary = byId("proposal-summary");
const proposalActions = byId("proposal-actions");
const financialNotice = byId("financial-notice");
const proposalButtons = byId("proposal-buttons");
const approveBtn = byId<HTMLButtonElement>("approve-selected");
const rejectBtn = byId<HTMLButtonElement>("reject-proposal");
const proposalResult = byId("proposal-result");

let pollTimer: ReturnType<typeof setTimeout> | null = null;
let pollGeneration = 0;
let latestStatus: RunStatusResponse | null = null;
let selectedActionIds = new Set<string>();
let lastProposalId: string | null = null;

const clickHandlers = new WeakMap<HTMLElement, EventListener>();
function bindClick(target: HTMLElement, listener: () => void) {
  const prev = clickHandlers.get(target);
  if (prev) target.removeEventListener("click", prev);
  const next: EventListener = () => listener();
  clickHandlers.set(target, next);
  target.addEventListener("click", next);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  opts: { className?: string; text?: string } = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (opts.className) node.className = opts.className;
  if (opts.text !== undefined) node.textContent = opts.text;
  return node;
}

function stageBadge(status: RunStatusResponse | null): {
  label: string;
  cls: string;
} {
  if (!status) return { label: "Starting", cls: "pill" };
  if (status.pendingIntervention)
    return { label: "Needs you", cls: "pill warn" };
  if (status.pendingProposal?.status === "proposed")
    return { label: "Ready to review", cls: "pill info" };
  if (status.status === "completed")
    return { label: "Completed", cls: "pill ok" };
  if (status.status === "failed")
    return { label: "Failed", cls: "pill problem" };
  if (status.status === "cancelled") return { label: "Cancelled", cls: "pill" };
  if (status.stage === "waiting_for_chrome")
    return { label: "Reading page", cls: "pill info" };
  return { label: "Investigating", cls: "pill info" };
}

function renderPanel(
  origin: string | null,
  activeRun: ActiveRunSession | null,
  status: RunStatusResponse | null,
) {
  if (!activeRun || !origin) {
    subtitleEl.textContent = "Ready when you are";
    stagePill.hidden = true;
    emptyState.hidden = false;
    runBody.hidden = true;
    return;
  }

  emptyState.hidden = false;
  emptyState.hidden = true;
  runBody.hidden = false;

  const badge = stageBadge(status);
  stagePill.hidden = false;
  stagePill.className = badge.cls;
  stagePill.textContent = badge.label;

  subtitleEl.textContent =
    status?.targetLabel ?? activeRun.targetLabel ?? activeRun.runShortcode;
  runTarget.textContent =
    status?.targetLabel ?? activeRun.targetLabel ?? "Investigation";
  runCode.textContent = activeRun.runShortcode;
  runSummary.textContent =
    status?.summary ?? `Investigating ${activeRun.targetLabel}…`;
  openCubby.href = new URL(status?.runUrl ?? activeRun.runUrl, origin).href;

  // Intervention handoff
  const iv = status?.pendingIntervention ?? null;
  if (iv && status?.status === "running") {
    interventionCard.hidden = false;
    interventionKind.textContent = iv.kind.replace("_", " ");
    interventionPrompt.textContent = iv.prompt;
    interventionOpen.hidden = !iv.openUrl;
    bindClick(interventionOpen, () => {
      if (iv.openUrl) {
        void sendToWorker({ type: "open-url-tab", url: iv.openUrl });
      }
    });
    const sendIv = (action: "continue" | "cancel") => {
      if (!iv.interventionId || !iv.taskId) return;
      interventionContinue.disabled = true;
      interventionCancel.disabled = true;
      interventionStatus.hidden = false;
      interventionStatus.className = "status-line";
      interventionStatus.textContent =
        action === "continue" ? "Resuming investigation…" : "Cancelling…";
      void sendToWorker<
        | { ok: true; result: RunInterventionResponse }
        | { ok: false; message: string }
      >({
        type: "run-intervention",
        runShortcode: activeRun.runShortcode,
        intervention: {
          interventionId: iv.interventionId,
          taskId: iv.taskId,
          action,
        },
      }).then((res) => {
        interventionContinue.disabled = false;
        interventionCancel.disabled = false;
        if (!res?.ok) {
          interventionStatus.className = "status-line problem";
          interventionStatus.textContent =
            res?.message ?? "Could not send response.";
          return;
        }
        interventionStatus.textContent =
          action === "continue"
            ? "Resumed — watching for next page."
            : "Cancelled.";
        void pollOnce();
      });
    };
    bindClick(interventionContinue, () => sendIv("continue"));
    bindClick(interventionCancel, () => sendIv("cancel"));
  } else {
    interventionCard.hidden = true;
  }

  // Observed pages / steps
  const steps = status?.steps ?? [];
  stepsCard.hidden = steps.length === 0;
  stepsList.replaceChildren(
    ...steps.map((step) => {
      const li = el("li", { className: "step-row" });
      const main = el("div", { className: "step-main" });
      main.append(
        el("span", {
          className: "step-title",
          text: step.title || displayDomain(step.url) || step.url,
        }),
        el("span", { className: "step-url", text: step.url }),
      );
      const pillCls =
        step.status === "completed"
          ? "pill ok"
          : step.status === "failed" || step.status === "expired"
            ? "pill problem"
            : "pill info";
      li.append(main, el("span", { className: pillCls, text: step.status }));
      return li;
    }),
  );

  // Findings
  const findings = status?.pendingProposal?.findings ?? [];
  findingsCard.hidden = findings.length === 0;
  findingsList.replaceChildren(
    ...findings.map((finding) => {
      const li = el("li", { className: "finding-row" });
      const top = el("div", { className: "between" });
      top.append(
        el("strong", { text: finding.title }),
        el("span", {
          className:
            finding.severity === "gap"
              ? "pill warn"
              : finding.severity === "warning"
                ? "pill problem"
                : "pill",
          text: finding.missingOrderId
            ? `Missing #${finding.missingOrderId}`
            : finding.severity,
        }),
      );
      li.append(top, el("p", { text: finding.detail }));
      return li;
    }),
  );

  // Proposal & inline non-financial approvals
  const proposal = status?.pendingProposal ?? null;
  if (proposal) {
    proposalCard.hidden = false;
    proposalStatus.textContent = proposal.status;
    proposalStatus.className =
      proposal.status === "applied" || proposal.status === "approved"
        ? "pill ok"
        : proposal.status === "rejected"
          ? "pill problem"
          : "pill info";
    proposalSummary.textContent = proposal.summary;

    if (proposal.proposalId && proposal.proposalId !== lastProposalId) {
      lastProposalId = proposal.proposalId;
      selectedActionIds = new Set(
        proposal.actions.filter((a) => a.nonFinancial).map((a) => a.id),
      );
    }

    const canDecide =
      proposal.status === "proposed" &&
      status?.status === "running" &&
      Boolean(proposal.proposalId);
    const approvable = proposal.actions.filter((a) => a.nonFinancial);
    // Mixed proposals containing any financial/discrepancy action must be
    // reviewed as a whole in Cubby web; never silently skip financial items.
    const canApproveInline =
      canDecide && !proposal.hasFinancialActions && approvable.length > 0;

    proposalActions.replaceChildren(
      ...proposal.actions.map((action) => {
        const li = el("li", { className: "proposal-row" });
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.disabled = !canApproveInline || !action.nonFinancial;
        cb.checked =
          canApproveInline &&
          action.nonFinancial &&
          selectedActionIds.has(action.id);
        cb.addEventListener("change", () => {
          if (cb.checked) selectedActionIds.add(action.id);
          else selectedActionIds.delete(action.id);
          approveBtn.disabled =
            !canApproveInline || selectedActionIds.size === 0;
        });
        const body = el("div", { className: "proposal-row-body" });
        body.append(
          el("span", { className: "proposal-row-title", text: action.label }),
          el("span", {
            className: "proposal-row-sub",
            text: action.nonFinancial
              ? action.rationale
              : `${action.rationale} · Review in Cubby web`,
          }),
        );
        li.append(cb, body);
        return li;
      }),
    );

    financialNotice.hidden = !proposal.hasFinancialActions;
    proposalButtons.hidden = !canDecide;
    approveBtn.hidden = !canApproveInline;
    approveBtn.disabled = !canApproveInline || selectedActionIds.size === 0;
    bindClick(approveBtn, () => {
      if (
        !canApproveInline ||
        !proposal.proposalId ||
        selectedActionIds.size === 0
      )
        return;
      approveBtn.disabled = true;
      rejectBtn.disabled = true;
      proposalResult.hidden = false;
      proposalResult.className = "status-line";
      proposalResult.textContent = "Applying approved updates…";
      void sendToWorker<
        | { ok: true; result: RunDecisionResponse }
        | { ok: false; message: string }
      >({
        type: "run-decision",
        runShortcode: activeRun.runShortcode,
        decision: {
          proposalId: proposal.proposalId,
          decision: "approved",
          approvedActionIds: [...selectedActionIds],
        },
      }).then((res) => {
        approveBtn.disabled = false;
        rejectBtn.disabled = false;
        if (!res?.ok) {
          proposalResult.className = "status-line problem";
          proposalResult.textContent =
            res?.message ?? "Could not approve updates.";
          return;
        }
        proposalResult.textContent = `Approved ${res.result.approvedActionIds.length} update(s).`;
        void pollOnce();
      });
    });
    bindClick(rejectBtn, () => {
      if (!proposal.proposalId) return;
      approveBtn.disabled = true;
      rejectBtn.disabled = true;
      proposalResult.hidden = false;
      proposalResult.className = "status-line";
      proposalResult.textContent = "Rejecting proposal…";
      void sendToWorker<
        | { ok: true; result: RunDecisionResponse }
        | { ok: false; message: string }
      >({
        type: "run-decision",
        runShortcode: activeRun.runShortcode,
        decision: {
          proposalId: proposal.proposalId,
          decision: "rejected",
        },
      }).then((res) => {
        approveBtn.disabled = false;
        rejectBtn.disabled = false;
        if (!res?.ok) {
          proposalResult.className = "status-line problem";
          proposalResult.textContent =
            res?.message ?? "Could not reject proposal.";
          return;
        }
        proposalResult.textContent = "Proposal rejected.";
        void pollOnce();
      });
    });
  } else {
    proposalCard.hidden = true;
  }
}

async function pollOnce() {
  const gen = ++pollGeneration;
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  const [state, session] = await Promise.all([readState(), readSession()]);
  if (gen !== pollGeneration) return;
  const origin = state.connection?.origin ?? null;
  const activeRun = session.activeRun ?? null;
  if (!activeRun || !origin || state.connection?.refusedAt) {
    latestStatus = null;
    lastProposalId = null;
    selectedActionIds.clear();
    renderPanel(origin, null, null);
    return;
  }
  if (latestStatus && latestStatus.runShortcode !== activeRun.runShortcode) {
    latestStatus = null;
    lastProposalId = null;
    selectedActionIds.clear();
  }
  renderPanel(origin, activeRun, latestStatus);
  const status = await sendToWorker<RunStatusResponse | null>({
    type: "run-status",
    runShortcode: activeRun.runShortcode,
  }).catch(() => null);
  if (gen !== pollGeneration) return;
  const freshSession = await readSession();
  if (
    gen !== pollGeneration ||
    freshSession.activeRun?.runShortcode !== activeRun.runShortcode
  ) {
    return;
  }
  if (status) {
    latestStatus = status;
    renderPanel(origin, activeRun, status);
    if (status.status === "running") {
      pollTimer = setTimeout(() => void pollOnce(), 2_500);
    }
  } else {
    // Transient offline/worker hiccup: back off and keep polling.
    pollTimer = setTimeout(() => void pollOnce(), 5_000);
  }
}

dismissBtn.addEventListener("click", () => {
  pollGeneration++;
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  latestStatus = null;
  lastProposalId = null;
  selectedActionIds.clear();
  void sendToWorker({ type: "dismiss-active-run" }).then(() => pollOnce());
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (
    (area === "session" && Object.hasOwn(changes, "activeRun")) ||
    (area === "local" && Object.hasOwn(changes, "connection"))
  ) {
    void pollOnce();
  }
});

void pollOnce();

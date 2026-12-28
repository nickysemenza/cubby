import type { AgentConversationMessage } from "@cubby/schemas/agent-conversation";
import { machineryCostLabel } from "@cubby/schemas/field-envelope-presentation";

import type { RunDetail } from "~/domains/run/run.contract";
import { GATE_STATUS_LABEL } from "~/domains/system/ui/sources/provider-gate-model";
import { formatCompactCount, formatCount } from "~/lib/number-format";

import {
  clockTime,
  failedPasses,
  formatAge,
  formatCountdown,
  runHealthBadge,
  waitCauseLabel,
} from "./run-health-model";

export type AnnunciatorTileId =
  | "state"
  | "heartbeat"
  | "lease"
  | "gate"
  | "wake"
  | "passes"
  | "cost"
  | "context";

type AnnunciatorSeverity = "quiet" | "info" | "warning" | "fault";

export interface AnnunciatorTile {
  id: AnnunciatorTileId;
  label: string;
  value: string;
  detail?: string;
  severity: AnnunciatorSeverity;
  /** True on at most one tile during a fault cascade (ISA-18.2 first-out). */
  firstOut: boolean;
  /** Optional 0..1 fill/drain bar ratio (e.g. heartbeat freshness or context fill). */
  ratio?: number;
}

export interface ContextTelemetry {
  latestInputTokens: number;
  contextWindow: number | null;
  fillPercent: number | null;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  cacheHitPercent: number | null;
  turnCount: number;
}

/** Heartbeat older than this while expecting live progress flags a stale warning. */
const HEARTBEAT_STALE_S = 90;
const HEARTBEAT_WINDOW_S = 120;

export function formatLiveTimer(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function computeContextTelemetry(
  messages: readonly AgentConversationMessage[],
): ContextTelemetry {
  let latestInputTokens = 0;
  let contextWindow: number | null = null;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let turnCount = 0;

  for (const message of messages) {
    if (message.role !== "assistant") continue;
    turnCount += 1;
    const usage = message.metadata?.usage;
    if (usage) {
      const turnInput =
        usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
      if (turnInput > 0) latestInputTokens = turnInput;
      totalInputTokens += turnInput;
      totalCacheReadTokens += usage.cacheReadTokens;
    }
    if (message.metadata?.contextWindow) {
      contextWindow = message.metadata.contextWindow;
    }
  }

  const fillPercent =
    contextWindow && latestInputTokens > 0
      ? Math.min(100, Math.round((latestInputTokens / contextWindow) * 100))
      : null;
  const cacheHitPercent =
    totalInputTokens > 0
      ? Math.round((totalCacheReadTokens / totalInputTokens) * 100)
      : null;

  return {
    latestInputTokens,
    contextWindow,
    fillPercent,
    totalInputTokens,
    totalCacheReadTokens,
    cacheHitPercent,
    turnCount,
  };
}

function resolveFirstOutTile({
  run,
  gateClosed,
  failedStatus,
  hasStuckPasses,
  leaseExpired,
  staleHeartbeat,
}: {
  run: RunDetail;
  gateClosed: boolean;
  failedStatus: boolean;
  hasStuckPasses: boolean;
  leaseExpired: boolean;
  staleHeartbeat: boolean;
}): AnnunciatorTileId | null {
  const { health } = run;
  if (gateClosed) return "gate";
  if (
    health.waitingOn?.cause === "funding" ||
    Boolean(run.dispatch.error) ||
    failedStatus
  ) {
    return "state";
  }
  if (hasStuckPasses) return "passes";
  if (leaseExpired) return "lease";
  if (staleHeartbeat) return "heartbeat";
  if (health.verdict === "stalled") return "state";
  return null;
}

function buildStateTile(
  run: RunDetail,
  failedStatus: boolean,
  firstOutId: AnnunciatorTileId | null,
): AnnunciatorTile {
  const { health } = run;
  const badge = runHealthBadge(health);
  let severity: AnnunciatorSeverity = "quiet";
  if (failedStatus || health.verdict === "stalled") severity = "fault";
  else if (health.verdict === "needs_you" || health.verdict === "held")
    severity = "warning";
  else if (health.verdict === "progressing") severity = "info";

  const value = failedStatus
    ? run.status === "dispatch_failed"
      ? "Dispatch failed"
      : "Failed"
    : badge.label;
  const reason = health.waitingOn
    ? waitCauseLabel(health.waitingOn.cause)
    : health.stallReason;

  return {
    id: "state",
    label: "State",
    value,
    detail: reason === value ? undefined : (reason ?? undefined),
    severity,
    firstOut: firstOutId === "state",
  };
}

function buildHeartbeatTile(
  run: RunDetail,
  ended: boolean,
  staleHeartbeat: boolean,
  firstOutId: AnnunciatorTileId | null,
): AnnunciatorTile {
  const { health } = run;
  const ratio =
    !ended && health.heartbeatAgeS !== null
      ? Math.max(0, Math.min(1, 1 - health.heartbeatAgeS / HEARTBEAT_WINDOW_S))
      : undefined;
  let severity: AnnunciatorSeverity = "quiet";
  if (staleHeartbeat) severity = "fault";
  else if (
    !ended &&
    health.heartbeatAgeS !== null &&
    health.heartbeatAgeS >= 45
  )
    severity = "warning";

  return {
    id: "heartbeat",
    label: "Heartbeat",
    value: ended
      ? "Ended"
      : health.heartbeatAgeS === null
        ? "—"
        : `${formatAge(health.heartbeatAgeS)} ago`,
    detail:
      health.lastProgressAgeS !== null
        ? `Progress ${formatAge(health.lastProgressAgeS)} ago`
        : undefined,
    severity,
    firstOut: firstOutId === "heartbeat",
    ratio,
  };
}

function buildLeaseTile(
  run: RunDetail,
  ended: boolean,
  leaseExpired: boolean,
  firstOutId: AnnunciatorTileId | null,
): AnnunciatorTile {
  const { lease } = run.health;
  let value = "Unclaimed";
  if (ended) value = "Released";
  else if (lease)
    value = lease.expired ? "Expired" : (lease.executor ?? "Active");

  return {
    id: "lease",
    label: "Lease",
    value,
    detail:
      !ended && lease?.deadline
        ? `${lease.expired ? "Expired" : "Until"} ${clockTime(lease.deadline)}`
        : undefined,
    severity: leaseExpired ? "fault" : "quiet",
    firstOut: firstOutId === "lease",
  };
}

function buildGateTile(
  run: RunDetail,
  gateClosed: boolean,
  firstOutId: AnnunciatorTileId | null,
): AnnunciatorTile {
  const gate = run.health.externalGate;
  let severity: AnnunciatorSeverity = "quiet";
  if (gateClosed && gate) {
    severity =
      gate.status === "rate_limited" ||
      gate.status === "disconnected" ||
      gate.status === "funding"
        ? "fault"
        : "warning";
  }

  return {
    id: "gate",
    label: "Gate",
    value:
      gateClosed && gate
        ? GATE_STATUS_LABEL[gate.status]
        : gate
          ? "Open"
          : "Clear",
    detail:
      gateClosed && gate
        ? [
            gate.label,
            gate.upstream429Count > 0
              ? `${formatCount(gate.upstream429Count)}× 429`
              : null,
          ]
            .filter(Boolean)
            .join(" · ")
        : undefined,
    severity,
    firstOut: firstOutId === "gate",
  };
}

function buildWakeTile(
  run: RunDetail,
  ended: boolean,
  now: number,
  firstOutId: AnnunciatorTileId | null,
): AnnunciatorTile {
  const { health } = run;
  const wakeUntilMs = health.nextWakeAt ? Date.parse(health.nextWakeAt) : null;
  const severity: AnnunciatorSeverity =
    !ended &&
    (health.verdict === "held" || health.verdict === "waiting") &&
    wakeUntilMs !== null
      ? "warning"
      : "quiet";

  return {
    id: "wake",
    label: "Next wake",
    value: ended || !wakeUntilMs ? "—" : formatCountdown(wakeUntilMs, now),
    detail:
      !ended && health.nextWakeAt
        ? `${clockTime(health.nextWakeAt)}${health.wakeSource ? ` · ${health.wakeSource}` : ""}`
        : undefined,
    severity,
    firstOut: firstOutId === "wake",
  };
}

function buildPassesTile(
  run: RunDetail,
  firstOutId: AnnunciatorTileId | null,
): AnnunciatorTile {
  const stuckPasses = failedPasses(run.health);
  const { passes } = run.health.debug;
  const passesCount = passes.length;
  const timedSteps = passes.some((pass) => "source" in pass);
  const firstStuck = stuckPasses[0];

  return {
    id: "passes",
    label: timedSteps ? "Steps" : "Passes",
    value:
      stuckPasses.length > 0
        ? `${formatCount(stuckPasses.length)} stuck`
        : passesCount > 0
          ? `${formatCount(passesCount)} ${timedSteps ? "timed" : "ok"}`
          : "—",
    detail: firstStuck
      ? `${firstStuck.name} (${firstStuck.attempts}/${firstStuck.maxAttempts})`
      : undefined,
    severity: stuckPasses.length > 0 ? "fault" : "quiet",
    firstOut: firstOutId === "passes",
  };
}

function buildCostTile(
  run: RunDetail,
  context: ContextTelemetry,
): AnnunciatorTile {
  const { cost } = run.health;
  const value =
    cost.micros > 0
      ? machineryCostLabel(cost.micros)
      : cost.tokensIn > 0
        ? "$0.00"
        : "—";
  const detail =
    context.cacheHitPercent !== null
      ? `${context.cacheHitPercent}% cached`
      : cost.tokensIn > 0
        ? `${formatCompactCount(cost.tokensIn, 1)} in`
        : undefined;

  return {
    id: "cost",
    label: "AI cost",
    value,
    detail,
    severity: "quiet",
    firstOut: false,
  };
}

function buildContextTile(context: ContextTelemetry): AnnunciatorTile {
  const value =
    context.fillPercent !== null
      ? `${context.fillPercent}%`
      : context.latestInputTokens > 0
        ? formatCompactCount(context.latestInputTokens, 1)
        : "—";
  const detail =
    context.latestInputTokens > 0 && context.contextWindow
      ? `${formatCompactCount(context.latestInputTokens, 1)} / ${formatCompactCount(context.contextWindow, 0)}`
      : context.turnCount > 0
        ? `${formatCount(context.turnCount)} ${context.turnCount === 1 ? "turn" : "turns"}`
        : undefined;

  return {
    id: "context",
    label: "Context",
    value,
    detail,
    severity:
      context.fillPercent !== null && context.fillPercent >= 85
        ? "warning"
        : "quiet",
    firstOut: false,
    ratio: context.fillPercent !== null ? context.fillPercent / 100 : undefined,
  };
}

/**
 * Dark-cockpit 8-tile annunciator state for a Run.
 * Tiles stay quiet when nominal and illuminate only on active work or faults;
 * during a fault cascade, exactly one tile receives `firstOut: true` to point
 * straight at the primary root cause rather than secondary symptoms.
 */
export function buildAnnunciatorTiles({
  run,
  messages,
  now,
}: {
  run: RunDetail;
  messages: readonly AgentConversationMessage[];
  now: number;
}): {
  tiles: AnnunciatorTile[];
  firstOutId: AnnunciatorTileId | null;
  staleHeartbeat: boolean;
  context: ContextTelemetry;
} {
  const { health } = run;
  const ended = health.verdict === "ended";
  const failedStatus =
    run.status === "failed" || run.status === "dispatch_failed";
  const gateClosed = Boolean(
    health.externalGate && health.externalGate.status !== "open",
  );
  const hasStuckPasses = failedPasses(health).length > 0;
  const leaseExpired = Boolean(!ended && health.lease?.expired);
  const expectingBeat =
    !ended && health.verdict !== "held" && health.verdict !== "waiting";
  const staleHeartbeat = Boolean(
    expectingBeat &&
    health.heartbeatAgeS !== null &&
    health.heartbeatAgeS >= HEARTBEAT_STALE_S,
  );
  const context = computeContextTelemetry(messages);

  const firstOutId = resolveFirstOutTile({
    run,
    gateClosed,
    failedStatus,
    hasStuckPasses,
    leaseExpired,
    staleHeartbeat,
  });

  const tiles: AnnunciatorTile[] = [
    buildStateTile(run, failedStatus, firstOutId),
    buildHeartbeatTile(run, ended, staleHeartbeat, firstOutId),
    buildLeaseTile(run, ended, leaseExpired, firstOutId),
    buildGateTile(run, gateClosed, firstOutId),
    buildWakeTile(run, ended, now, firstOutId),
    buildPassesTile(run, firstOutId),
    buildCostTile(run, context),
    buildContextTile(context),
  ];

  return { tiles, firstOutId, staleHeartbeat, context };
}

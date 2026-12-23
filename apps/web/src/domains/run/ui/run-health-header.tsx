import { machineryCostLabel } from "@cubby/schemas/field-envelope-presentation";
import type { RunHealth } from "@cubby/schemas/run-health";
import {
  formatRunWorkPhaseEstimate,
  type RunWorkPhase,
} from "@cubby/schemas/run-work-progress";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import type { RunDetail } from "~/domains/run/run.contract";
import { GATE_STATUS_LABEL } from "~/domains/system/ui/sources/provider-gate-model";
import { runHref } from "~/entity/routing/purchase-import-links";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import {
  AttributeIcon,
  registerAttributeIcons,
} from "~/ui/domain/attribute-icon";
import { type Fact, Facts } from "~/ui/domain/facts";
import { StateBadge } from "~/ui/domain/state-badge";
import { ActivityIcon } from "~/ui/icons/activity.gen";
import { AiIcon } from "~/ui/icons/ai.gen";
import { HealthIcon } from "~/ui/icons/health.gen";
import { LockIcon } from "~/ui/icons/lock.gen";
import { ScheduledIcon } from "~/ui/icons/scheduled.gen";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { Pill } from "~/ui/primitives/pill";
import { Row } from "~/ui/surfaces/row";

import { AuthorizeAgentLink } from "./authorize-agent-link";
import {
  clockTime,
  failedPasses,
  formatAge,
  formatCountdown,
  VERDICT_BADGE,
  verdictReason,
} from "./run-health-model";
import { humanizeKey } from "./run-view-model";

// Run health fact glyphs outside the eager core and entity sets.
registerAttributeIcons({
  activity: ActivityIcon,
  ai: AiIcon,
  health: HealthIcon,
  lock: LockIcon,
  scheduled: ScheduledIcon,
});

/** Where "Inspect last tool call" lands, first present wins; the debug drawer is the fallback. */
const TRANSCRIPT_SECTIONS = [
  "import-agent-live",
  "import-agent-stopped",
  "import-timeline",
  "changes",
] as const;
export const RUN_DEBUG_ID = "run-debug";

const jumpTo = (id: string) =>
  document.getElementById(id)?.scrollIntoView({
    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? "instant"
      : "smooth",
    block: "start",
  });

/**
 * One authoritative health header for every Run purpose: the verdict and its
 * exact cause with a live countdown, liveness facts, the active-work estimate
 * apart from hold time, the Run's AI cost, the watchdog receipt and the
 * preflighted recovery actions.
 */
export function RunHealthHeader({
  run,
  workPhase,
  now,
}: {
  run: RunDetail;
  /** The record's current work phase, for the active-work estimate. */
  workPhase: RunWorkPhase | null;
  now: number;
}) {
  const { health } = run;
  const badge = VERDICT_BADGE[health.verdict];
  return (
    <div
      className="grid min-w-0 gap-2 border-b border-border pb-3"
      data-testid="run-health-header"
      aria-live="polite"
    >
      <Row wrap gap="sm" align="center">
        <StateBadge
          option={{ label: badge.label, stage: badge.stage }}
          phase={badge.phase}
          stalled={health.verdict === "stalled"}
          reason={verdictReason(health, now)}
          size="header"
        />
        {health.waitingOn?.cause === "funding" ? (
          <Link
            to="/system/infra"
            search={{ view: "usage" }}
            hash="ai-funding"
            className="text-sm text-link hover:underline"
          >
            AI funding
          </Link>
        ) : null}
        {health.waitingOn?.cause === "authorization" ? (
          <AuthorizeAgentLink />
        ) : null}
        <ExternalGatePill gate={health.externalGate} now={now} />
        {health.lastWatchdogNudgeAt ? (
          <Pill className="border-border text-muted-foreground">
            Cubby nudged this Run at {clockTime(health.lastWatchdogNudgeAt)}
          </Pill>
        ) : null}
      </Row>
      <Facts
        layout="inline"
        className="text-sm"
        facts={livenessFacts(health, workPhase, now)}
      />
      <RunCostStrip cost={health.cost} />
      <RunRecovery run={run} />
    </div>
  );
}

/** The provider gate behind the wait, while it is closed: `External gate: Shop · Nicky · Rate limited · 3× 429`. */
function ExternalGatePill({
  gate,
  now,
}: {
  gate: RunHealth["externalGate"];
  now: number;
}) {
  if (!gate || gate.status === "open") return null;
  const until = gate.blockedUntil ? Date.parse(gate.blockedUntil) : null;
  return (
    <Pill
      className="border-warning/40 font-mono text-warning tabular-nums"
      title={
        until !== null && until > now
          ? `${gate.gateKey} · lifts ${clockTime(gate.blockedUntil ?? "")} (${formatCountdown(until, now)})`
          : gate.gateKey
      }
    >
      External gate: {gate.label} · {GATE_STATUS_LABEL[gate.status]}
      {gate.upstream429Count > 0
        ? ` · ${formatCount(gate.upstream429Count)}× 429`
        : ""}
    </Pill>
  );
}

function livenessFacts(
  health: RunHealth,
  workPhase: RunWorkPhase | null,
  now: number,
): Fact[] {
  const mono = "font-mono tabular-nums";
  const ended = health.verdict === "ended";
  const work = activeWorkText(health, workPhase);
  return [
    {
      id: "work",
      label: "Work",
      icon: <AttributeIcon name="work" />,
      value: work ?? undefined,
      className: mono,
    },
    {
      id: "heartbeat",
      label: "Heartbeat",
      icon: <AttributeIcon name="health" />,
      value:
        health.heartbeatAgeS === null
          ? undefined
          : `${formatAge(health.heartbeatAgeS)} ago`,
      className: mono,
      hide: ended,
    },
    {
      id: "progress",
      label: "Last progress",
      icon: <AttributeIcon name="activity" />,
      value:
        health.lastProgressAgeS === null
          ? undefined
          : `${formatAge(health.lastProgressAgeS)} ago`,
      className: mono,
      tone: health.verdict === "stalled" ? "warning" : undefined,
    },
    {
      id: "lease",
      label: "Lease",
      icon: <AttributeIcon name="lock" />,
      value: health.lease
        ? `${health.lease.executor ?? "Unknown executor"}${
            health.lease.deadline
              ? health.lease.expired
                ? ` · expired ${clockTime(health.lease.deadline)}`
                : ` · until ${clockTime(health.lease.deadline)}`
              : ""
          }`
        : undefined,
      tone: health.lease?.expired ? "destructive" : undefined,
      hide: ended,
    },
    {
      id: "wake",
      label: "Next wake",
      icon: <AttributeIcon name="scheduled" />,
      value: health.nextWakeAt
        ? `${clockTime(health.nextWakeAt)} (${formatCountdown(Date.parse(health.nextWakeAt), now)})${
            health.wakeSource ? ` · ${health.wakeSource}` : ""
          }`
        : undefined,
      className: mono,
      hide: ended,
    },
  ];
}

/**
 * Remaining active work, kept apart from the hold: `~7 min work remaining ·
 * resumes 7:00 AM`. The estimate is the recorded pace over computing time
 * only, so a quiet-hours night never inflates it.
 */
function activeWorkText(
  health: RunHealth,
  phase: RunWorkPhase | null,
): string | null {
  if (health.verdict === "ended" || !phase) return null;
  const resumes = phase.resumesAt ?? health.waitingOn?.until ?? null;
  const parts = [
    formatRunWorkPhaseEstimate(
      phase,
      formatInstant(phase.sampledAt, "dateShortTime"),
    ),
    resumes ? `resumes ${clockTime(resumes)}` : null,
  ].filter((part) => part !== null);
  return parts.length ? parts.join(" · ") : null;
}

/** The Run's own AI cost: total, tokens and any tier that spent. */
function RunCostStrip({ cost }: { cost: RunHealth["cost"] }) {
  const tiers = Object.entries(cost.byTier).filter(([, micros]) => micros > 0);
  if (cost.micros === 0 && cost.tokensIn === 0 && cost.tokensOut === 0)
    return null;
  return (
    <Facts
      layout="inline"
      className="text-sm"
      facts={[
        {
          id: "cost",
          label: "AI cost",
          icon: <AttributeIcon name="money" />,
          value: machineryCostLabel(cost.micros),
          className: "font-mono tabular-nums",
        },
        {
          id: "tokens",
          label: "Tokens",
          icon: <AttributeIcon name="number" />,
          value: `${formatCount(cost.tokensIn)} in · ${formatCount(cost.tokensOut)} out`,
          className: "font-mono tabular-nums",
        },
        ...tiers.map(([tier, micros]) => ({
          id: `tier:${tier}`,
          label: humanizeKey(tier),
          icon: <AttributeIcon name="ai" />,
          value: machineryCostLabel(micros),
          className: "font-mono tabular-nums",
        })),
      ]}
    />
  );
}

type RecoveryAction = "resume" | "wake_now" | "retry_failed_slice";
interface Recovery {
  action: RecoveryAction;
  label: string;
  /** What the action will do, shown before it runs. */
  preflight: string;
}

function recoveriesFor(run: RunDetail) {
  const { health } = run;
  const recoveries: Recovery[] = [];
  if (run.status.startsWith("paused"))
    recoveries.push({
      action: "resume",
      label: "Resume",
      preflight:
        health.waitingOn?.cause === "funding"
          ? "Resumes this paused Run. It pauses again if no AI funding source answers."
          : "Resumes this paused Run; its queued work is admitted again from where it stopped.",
    });
  if (
    health.verdict === "held" ||
    health.verdict === "waiting" ||
    health.verdict === "stalled"
  )
    recoveries.push({
      action: "wake_now",
      label: "Wake now",
      preflight:
        health.waitingOn?.cause === "quiet_hours"
          ? "Starts this Run's held work now, bypassing quiet hours for this Run only."
          : health.waitingOn?.until
            ? `Wakes this Run's waiting work now instead of at ${clockTime(health.waitingOn.until)}.`
            : "Wakes this Run's waiting work now; nothing already finished runs again.",
    });
  const passes = failedPasses(health).length;
  if (health.verdict !== "ended" && passes > 0)
    recoveries.push({
      action: "retry_failed_slice",
      label: "Retry failed slice",
      preflight: `Re-admits ${formatCount(passes)} failed ${passes === 1 ? "pass" : "passes"} for this Run with fresh attempts; finished work is kept.`,
    });
  return recoveries;
}

/** Every recorded failure, for one paste into an issue or a chat. */
function errorText(run: RunDetail): string | null {
  const lines = [
    run.failureCode ? `failureCode: ${run.failureCode}` : null,
    run.dispatch.error ? `dispatch: ${run.dispatch.error}` : null,
    run.health.stallReason ? `stall: ${run.health.stallReason}` : null,
    ...run.health.debug.passes.flatMap((pass) =>
      "lastError" in pass && pass.lastError
        ? [`pass ${pass.name}:${pass.key}: ${pass.lastError}`]
        : [],
    ),
  ].filter((line) => line !== null);
  return lines.length ? `${run.publicId}\n${lines.join("\n")}` : null;
}

/**
 * One-click recovery, each preflighted: the first click says exactly what
 * will happen and the second runs it. Inspect and Copy change nothing.
 */
function RunRecovery({ run }: { run: RunDetail }) {
  const [armed, setArmed] = useState<RecoveryAction | null>(null);
  const control = useMutation(
    runOperations.control.mutationOptions({
      onSuccess: ({ successor }) => {
        setArmed(null);
        if (successor) window.location.assign(runHref(successor.publicId));
      },
    }),
  );
  const recoveries = recoveriesFor(run);
  const pending = recoveries.find((item) => item.action === armed);
  const error = errorText(run);
  const tool = run.health.lastTool;
  if (!recoveries.length && !error && !tool) return null;
  return (
    <div className="grid min-w-0 gap-1.5">
      <Row wrap gap="sm" align="center">
        {recoveries.map((item) => (
          <Button
            key={item.action}
            type="button"
            size="sm"
            variant={armed === item.action ? "default" : "outline"}
            aria-pressed={armed === item.action}
            disabled={control.isPending}
            onClick={() =>
              setArmed((current) =>
                current === item.action ? null : item.action,
              )
            }
          >
            {item.label}
          </Button>
        ))}
        {tool ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() =>
              jumpTo(
                TRANSCRIPT_SECTIONS.find((id) => document.getElementById(id)) ??
                  RUN_DEBUG_ID,
              )
            }
          >
            Inspect last tool call
          </Button>
        ) : null}
        {error ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => void copyTextWithToast(error, "Copied Run error")}
          >
            Copy error
          </Button>
        ) : null}
        {tool ? (
          <span className="min-w-0 font-mono text-xs break-words text-muted-foreground tabular-nums">
            {humanizeKey(tool.name)} · {humanizeKey(tool.outcome)}
            {tool.durationMs !== null
              ? ` · ${formatDuration(tool.durationMs)}`
              : ""}{" "}
            · {clockTime(tool.at)}
          </span>
        ) : null}
      </Row>
      {pending ? (
        <fieldset className="flex min-w-0 flex-wrap items-center gap-2 border-0 border-l-2 border-border pl-2">
          <legend className="sr-only">Confirm {pending.label}</legend>
          <p className="min-w-0 text-sm text-foreground">{pending.preflight}</p>
          <Button
            type="button"
            size="sm"
            disabled={control.isPending}
            onClick={() =>
              control.mutate({ runId: run.publicId, action: pending.action })
            }
          >
            {control.isPending
              ? "Working…"
              : `Confirm ${pending.label.toLowerCase()}`}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={control.isPending}
            onClick={() => setArmed(null)}
          >
            Cancel
          </Button>
        </fieldset>
      ) : null}
      {control.isError ? (
        <ActionFailureNotice
          title="Couldn't change the run"
          error={control.error}
        />
      ) : null}
    </div>
  );
}

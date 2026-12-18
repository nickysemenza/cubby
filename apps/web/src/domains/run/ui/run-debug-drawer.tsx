import { kernelStageLabel } from "@cubby/schemas/field-envelope-presentation";
import type { RunHealth } from "@cubby/schemas/run-health";
import { sentenceCase } from "@cubby/schemas/values/text-case";

import { GATE_STATUS_LABEL } from "~/domains/system/ui/sources/provider-gate-model";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { type Fact, Facts, FactsDensityProvider } from "~/ui/domain/facts";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { formatAge, VERDICT_BADGE, waitCauseLabel } from "./run-health-model";

// Exact to the second, read as a date a member recognises (not an ISO stamp).
const exact = (at: string | null) =>
  at ? formatInstant(at, "dateTime") : undefined;
const mono = "font-mono text-xs tabular-nums break-all";

/**
 * The raw kernel state behind the health header, folded at the bottom of the
 * Run's work: why it stalled, how it next wakes, and every Pass row as stored.
 */
export function RunDebugDrawer({
  health,
  id,
}: {
  health: RunHealth;
  id: string;
}) {
  const { passes } = health.debug;
  return (
    <div id={id} className="scroll-mt-4 border-t border-border pt-2">
      <Disclosure
        trace
        summary="Debug"
        meta={`${formatCount(passes.length)} ${passes.length === 1 ? "pass" : "passes"}`}
      >
        <div className="grid min-w-0 gap-3 pt-2">
          <FactsDensityProvider density="compact">
            <Facts
              layout="list"
              facts={[
                {
                  label: "Verdict",
                  value: VERDICT_BADGE[health.verdict].label,
                  className: mono,
                },
                {
                  label: "Stall reason",
                  value: health.stallReason ?? undefined,
                  className: mono,
                },
                {
                  label: "Waiting on",
                  value: health.waitingOn
                    ? `${waitCauseLabel(health.waitingOn.cause)} · ${health.waitingOn.detail}${health.waitingOn.until ? ` · until ${exact(health.waitingOn.until)}` : ""}`
                    : undefined,
                  className: mono,
                },
                {
                  label: "Next wake",
                  value: exact(health.nextWakeAt),
                  className: mono,
                },
                {
                  label: "Wake source",
                  value: health.wakeSource
                    ? sentenceCase(health.wakeSource)
                    : undefined,
                  className: mono,
                },
                {
                  label: "Lease",
                  value: health.lease
                    ? `${health.lease.executor ?? "unknown"} · ${exact(health.lease.deadline) ?? "no deadline"}${health.lease.expired ? " · expired" : ""}`
                    : undefined,
                  className: mono,
                  tone: health.lease?.expired ? "destructive" : undefined,
                },
                {
                  label: "Heartbeat age",
                  value:
                    health.heartbeatAgeS === null
                      ? undefined
                      : formatAge(health.heartbeatAgeS),
                  className: mono,
                },
                {
                  label: "Watchdog nudge",
                  value: exact(health.lastWatchdogNudgeAt),
                  className: mono,
                },
                ...gateFacts(health.externalGate),
              ]}
            />
          </FactsDensityProvider>
          {passes.length ? (
            <ul aria-label="Passes" className="grid min-w-0 gap-2">
              {passes.map((pass) => (
                <li
                  key={`${"source" in pass ? pass.source : pass.name}:${pass.key}`}
                  className="grid min-w-0 gap-1 border-t border-border pt-2"
                >
                  <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm">
                    <span className="font-medium">
                      {"source" in pass ? pass.label : pass.name}
                    </span>
                    <span className="font-mono text-xs break-all text-muted-foreground">
                      {pass.key}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {"source" in pass ? "Step" : kernelStageLabel(pass.stage)}
                    </span>
                  </p>
                  <FactsDensityProvider density="compact">
                    <Facts layout="list" facts={passFacts(pass)} />
                  </FactsDensityProvider>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">
              No Pass rows carry this Run.
            </p>
          )}
        </div>
      </Disclosure>
    </div>
  );
}

/** The provider gate this Run waits behind, one row per recorded field. */
function gateFacts(gate: RunHealth["externalGate"]): Fact[] {
  if (!gate) return [];
  return [
    {
      id: "gate",
      label: "External gate",
      value: gate.gateKey,
      className: mono,
    },
    {
      id: "gate-status",
      label: "Gate status",
      value: GATE_STATUS_LABEL[gate.status],
      className: mono,
      tone: gate.status === "open" ? undefined : "warning",
    },
    {
      id: "gate-until",
      label: "Gate blocked until",
      value: exact(gate.blockedUntil),
      className: mono,
    },
    {
      id: "gate-streak",
      label: "Gate streak",
      value: formatCount(gate.streak),
      className: mono,
    },
    {
      id: "gate-429",
      label: "Gate 429s",
      value: formatCount(gate.upstream429Count),
      className: mono,
    },
    {
      id: "gate-deferrals",
      label: "Gate deferrals",
      value: formatCount(gate.localDeferralCount),
      className: mono,
    },
    {
      id: "gate-error",
      label: "Gate last error",
      value: gate.lastErrorDetail ? (
        <pre className="max-h-40 overflow-auto font-mono text-xs break-words whitespace-pre-wrap text-destructive">
          {gate.lastErrorDetail}
        </pre>
      ) : undefined,
      fullWidth: true,
    },
  ];
}

function passFacts(pass: RunHealth["debug"]["passes"][number]): Fact[] {
  if ("source" in pass)
    return [
      {
        label: "Elapsed",
        value: formatDuration(pass.lastDurationMs),
        className: mono,
      },
      {
        label: "Median",
        value: formatDuration(pass.p50DurationMs),
        className: mono,
      },
      {
        label: "Samples",
        value: formatCount(pass.sampleCount),
        className: mono,
      },
    ];
  const history = pass.durationHistory;
  return [
    {
      label: "Attempts",
      value: `${formatCount(pass.attempts)} / ${formatCount(pass.maxAttempts)}`,
      className: mono,
      tone: pass.attempts >= pass.maxAttempts ? "destructive" : undefined,
    },
    {
      label: "Wait cause",
      value: pass.waitCause
        ? `${pass.waitCause} (${waitCauseLabel(pass.waitCause)})`
        : undefined,
      className: mono,
    },
    { label: "Available at", value: exact(pass.availableAt), className: mono },
    {
      label: "Claim token",
      value: pass.claimToken ?? undefined,
      className: mono,
    },
    {
      label: "Claim deadline",
      value: exact(pass.claimDeadline),
      className: mono,
    },
    {
      label: "Durations",
      value: history.length
        ? history
            .slice(-6)
            .map((sample) => formatDuration(sample.ms))
            .join(" · ") +
          (history.length > 6 ? ` (last 6 of ${history.length})` : "")
        : undefined,
      className: mono,
    },
    {
      label: "Cursor",
      value:
        pass.cursor === null ? undefined : (
          <pre className="max-h-40 overflow-auto font-mono text-xs break-all whitespace-pre-wrap">
            {JSON.stringify(pass.cursor, null, 2)}
          </pre>
        ),
      fullWidth: true,
    },
    {
      label: "Last error",
      value: pass.lastError ? (
        <pre className="max-h-40 overflow-auto font-mono text-xs break-words whitespace-pre-wrap text-destructive">
          {pass.lastError}
        </pre>
      ) : undefined,
      fullWidth: true,
    },
  ];
}

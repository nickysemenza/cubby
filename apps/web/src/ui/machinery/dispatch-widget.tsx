import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import { formatCount } from "~/lib/number-format";

export type DispatchStatus = {
  /** Background work items running right now; undefined until the read lands. */
  running: number | undefined;
  /** Ready or waiting items behind them. */
  queued: number | undefined;
  /** Actionable Needs-you holds for the signed-in member. */
  needsYou: number | undefined;
  /** Work that cannot finish on its own. */
  stuck: number;
  /** The status read failed or may be out of date. */
  behind: boolean;
};

/** The ocean-cyan running pulse; still under reduced motion. */
function RunningPulse({ active }: { active: boolean }) {
  return (
    <span aria-hidden="true" className="relative flex size-2 shrink-0">
      {active ? (
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-running opacity-60 motion-reduce:animate-none" />
      ) : null}
      <span
        className={cn(
          "relative inline-flex size-2 rounded-full",
          active ? "bg-running" : "bg-muted-foreground/40",
        )}
      />
    </span>
  );
}

function runningPhrase({ running, queued }: DispatchStatus) {
  if (running === undefined) return "Checking work…";
  if (running > 0) return `${formatCount(running)} running`;
  if (queued) return `${formatCount(queued)} queued`;
  return "All quiet";
}

/**
 * The sidebar's pinned live-work card: what Cubby is running now, a citron
 * Needs-you badge into Work, and the background refresh indicator. The rail
 * variant keeps the same two signals as stacked marks in a 48px column.
 */
export function DispatchWidget({
  status,
  variant,
  refreshStatus,
}: {
  status: DispatchStatus;
  variant: "card" | "rail";
  /** The shell's background-refresh indicator, rendered as-is. */
  refreshStatus?: ReactNode;
}) {
  const needsYou = status.needsYou ?? 0;
  const active = (status.running ?? 0) > 0;
  const label = [
    runningPhrase(status),
    needsYou > 0 ? `${formatCount(needsYou)} need you` : null,
    status.stuck > 0 ? `${formatCount(status.stuck)} stuck` : null,
    status.behind ? "may be out of date" : null,
  ]
    .filter(Boolean)
    .join(", ");

  if (variant === "rail") {
    return (
      <Link
        to="/work"
        aria-label={`Dispatch: ${label}`}
        title={label}
        data-slot="dispatch-widget"
        className="relative mx-auto flex size-9 flex-col items-center justify-center gap-1 rounded-well text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground"
      >
        <RunningPulse active={active} />
        {needsYou > 0 ? (
          <span className="rounded-full bg-signal px-1 font-mono text-2xs leading-4 font-semibold text-signal-ink tabular-nums">
            {formatCount(needsYou)}
          </span>
        ) : null}
      </Link>
    );
  }

  return (
    <section
      aria-label="Dispatch"
      data-slot="dispatch-widget"
      className="sunroom-sheet flex min-w-0 flex-col gap-2 p-2.5"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="text-2xs font-semibold tracking-[0.06em] text-muted-foreground uppercase">
          Dispatch
        </span>
        <span className="flex min-w-0 items-center">{refreshStatus}</span>
      </div>
      <Link
        to="/system/pipelines"
        className="flex min-w-0 items-center gap-2 rounded-well text-sm text-foreground-secondary hover:text-foreground"
      >
        <RunningPulse active={active} />
        <span
          className={cn(
            "min-w-0 truncate font-mono text-xs tabular-nums",
            active && "font-semibold text-running",
          )}
        >
          {runningPhrase(status)}
        </span>
        {active && status.queued ? (
          <span className="ml-auto shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
            +{formatCount(status.queued)} queued
          </span>
        ) : null}
      </Link>
      <div className="flex min-w-0 items-center gap-1.5">
        <Link
          to="/work"
          className={cn(
            "inline-flex min-w-0 flex-1 items-center justify-between gap-2 rounded-full px-2.5 py-1 text-xs font-semibold transition-[filter] hover:brightness-95",
            needsYou > 0
              ? "bg-signal text-signal-ink"
              : "bg-well text-muted-foreground",
          )}
        >
          <span className="truncate">
            {needsYou > 0 ? "Needs you" : "Nothing needs you"}
          </span>
          {needsYou > 0 ? (
            <span className="font-mono tabular-nums">
              {formatCount(needsYou)}
            </span>
          ) : null}
        </Link>
        {status.stuck > 0 || status.behind ? (
          <Link
            to="/system/pipelines"
            aria-label={
              status.stuck > 0
                ? `${formatCount(status.stuck)} background items stuck`
                : "Work status may be out of date"
            }
            title={
              status.stuck > 0
                ? `${formatCount(status.stuck)} stuck`
                : "May be out of date"
            }
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-warning-surface text-warning-ink"
          >
            <WarningIcon className="size-3.5" aria-hidden="true" />
          </Link>
        ) : null}
      </div>
    </section>
  );
}

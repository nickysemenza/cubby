import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import { formatCount } from "~/lib/number-format";
import { RunningPulse } from "~/ui/machinery/running-pulse";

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

function runningPhrase({ running, queued }: DispatchStatus) {
  if (running === undefined) return "Checking work…";
  if (running > 0) return `${formatCount(running)} running`;
  if (queued) return `${formatCount(queued)} queued`;
  return "All quiet";
}

/** The stuck / out-of-date warning, always as visible words (never title-only). */
function WarningLink({
  status,
  className,
}: {
  status: DispatchStatus;
  className?: string;
}) {
  if (status.stuck === 0 && !status.behind) return null;
  const text =
    status.stuck > 0
      ? `${formatCount(status.stuck)} stuck`
      : "May be out of date";
  return (
    <Link
      to="/system/pipelines"
      aria-label={
        status.stuck > 0
          ? `${formatCount(status.stuck)} background items stuck`
          : "Work status may be out of date"
      }
      className={cn(
        "inline-flex min-w-0 shrink-0 items-center gap-1 rounded-full bg-warning-surface px-2 py-0.5 text-2xs font-medium text-warning-ink tabular-nums transition-[filter] hover:brightness-95",
        className,
      )}
    >
      <WarningIcon className="size-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{text}</span>
    </Link>
  );
}

/**
 * The sidebar's live-work signal. `card` is the pinned card: what Cubby is
 * running now, a citron Needs-you link into Work, and the background refresh
 * indicator. `footer` is one quiet line for a sidebar footer — running,
 * queued, and a visible stuck warning — and leaves Needs-you to the nav. The
 * rail variant keeps running and Needs-you as stacked marks in a 48px column.
 */
export function DispatchWidget({
  status,
  variant,
  refreshStatus,
}: {
  status: DispatchStatus;
  variant: "card" | "footer" | "rail";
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
    const trouble = status.stuck > 0 || status.behind;
    return (
      <Link
        to="/work"
        aria-label={`Background work: ${label}`}
        title={label}
        data-slot="dispatch-widget"
        className="relative mx-auto flex size-9 flex-col items-center justify-center gap-1 rounded-well text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground"
      >
        <RunningPulse active={active} />
        {needsYou > 0 ? (
          <span className="rounded-full bg-signal px-1 font-mono text-2xs leading-4 font-medium text-signal-ink tabular-nums">
            {formatCount(needsYou)}
          </span>
        ) : null}
        {trouble ? (
          <WarningIcon
            aria-hidden="true"
            className="absolute top-0.5 right-0.5 size-3 text-warning-ink"
          />
        ) : null}
      </Link>
    );
  }

  if (variant === "footer") {
    return (
      <section
        aria-label="Background work"
        data-slot="dispatch-widget"
        data-variant="footer"
        className="flex min-h-8 min-w-0 items-center gap-1.5 px-1.5 text-2xs"
      >
        <Link
          to="/system/pipelines"
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-well py-1 text-foreground-secondary tabular-nums hover:text-foreground"
        >
          <RunningPulse active={active} />
          <span
            className={cn(
              "min-w-0 truncate whitespace-nowrap",
              active && "text-foreground",
            )}
          >
            {runningPhrase(status)}
            {active && status.queued ? (
              <span className="text-muted-foreground">
                {" "}
                · {formatCount(status.queued)} queued
              </span>
            ) : null}
          </span>
        </Link>
        <WarningLink status={status} />
        {refreshStatus ? (
          <span className="flex shrink-0 items-center">{refreshStatus}</span>
        ) : null}
      </section>
    );
  }

  return (
    <section
      aria-label="Background work"
      data-slot="dispatch-widget"
      className="sunroom-sheet flex min-w-0 flex-col gap-2 p-2.5"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <Link
          to="/system/pipelines"
          className="flex min-w-0 items-center gap-2 rounded-well text-xs text-foreground-secondary tabular-nums hover:text-foreground"
        >
          <RunningPulse active={active} />
          <span className={cn("min-w-0 truncate", active && "text-foreground")}>
            {runningPhrase(status)}
          </span>
          {active && status.queued ? (
            <span className="shrink-0 text-muted-foreground">
              · {formatCount(status.queued)} queued
            </span>
          ) : null}
        </Link>
        {refreshStatus ? (
          <span className="flex min-w-0 items-center">{refreshStatus}</span>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Link
          to="/work"
          className={cn(
            "inline-flex min-w-0 flex-1 items-center justify-between gap-2 rounded-full px-2.5 py-1 text-xs font-medium transition-[filter] hover:brightness-95",
            needsYou > 0
              ? "bg-signal text-signal-ink"
              : "bg-well text-muted-foreground",
          )}
        >
          <span className="truncate">
            {needsYou > 0 ? "Needs you" : "Nothing needs you"}
          </span>
          {needsYou > 0 ? (
            <span className="font-mono font-normal tabular-nums">
              {formatCount(needsYou)}
            </span>
          ) : null}
        </Link>
        <WarningLink status={status} />
      </div>
    </section>
  );
}

import type {
  BackgroundGoalEntry,
  GoalProgress,
} from "@cubby/schemas/background-overview";
import { cn } from "cn";

import { MeterBar } from "~/ui/data-ink/meter-bar";
import { StateBadge } from "~/ui/domain/state-badge";
import { BackIcon } from "~/ui/icons/back.gen";
import { PauseIcon } from "~/ui/icons/pause.gen";
import { TimeIcon } from "~/ui/icons/time.gen";
import { UnknownIcon } from "~/ui/icons/unknown.gen";
import { Badge } from "~/ui/primitives/badge";

export type GoalState = BackgroundGoalEntry["state"];

/**
 * Render a goal, source, or account state using glyph + label (never colour alone).
 * `unknown` always renders as a muted question badge and never looks caught up.
 */
export function GoalStateBadge({
  state,
  label,
}: {
  state: GoalState;
  label: string;
}) {
  switch (state) {
    case "running":
      return <StateBadge option={{ label, stage: "working" }} phase="active" />;
    case "done":
      return <StateBadge option={{ label, stage: "done" }} phase="finished" />;
    case "failed":
      return <StateBadge option={{ label, stage: "stuck" }} phase="needs" />;
    case "paused":
      return (
        <Badge variant="warning" size="sm" className="gap-1 whitespace-nowrap">
          <PauseIcon aria-hidden className="size-3 shrink-0" />
          <span>{label}</span>
        </Badge>
      );
    case "waiting":
      return <StateBadge option={{ label, stage: "waiting" }} phase="active" />;
    case "off":
      return <StateBadge option={{ label, stage: "ended" }} phase="finished" />;
    case "unknown":
      return (
        <Badge
          variant="outline"
          size="sm"
          data-goal-state="unknown"
          className="gap-1 whitespace-nowrap text-muted-foreground"
        >
          <UnknownIcon aria-hidden className="size-3 shrink-0" />
          <span>{label}</span>
        </Badge>
      );
  }
}

function fractionBarTone(state: GoalState | undefined) {
  switch (state) {
    case "running":
      return "bg-running";
    case "done":
      return "bg-progress-done";
    case "failed":
      return "bg-destructive";
    case "paused":
      return "bg-stalled-mark";
    case "off":
    case "unknown":
      return "bg-paused";
    default:
      return "bg-running";
  }
}

/**
 * Visually distinct renderers for the four `GoalProgress` kinds:
 * - `fraction`: proportional bar + percent (only when `percent !== null`)
 * - `cursor`: open-horizon dashed track + pin + date label (no percent)
 * - `freshness`: clock icon + time label (no bar, no percent)
 * - `count`: mono count + optional Shared badge (no bar, no percent)
 */
export function GoalProgressCell({
  progress,
  state,
  compact = false,
}: {
  progress: GoalProgress;
  state?: GoalState;
  compact?: boolean;
}) {
  if (progress.kind === "fraction") {
    const pct = progress.percent;
    const isUnknown = state === "unknown";
    return (
      <div
        data-progress-kind="fraction"
        className="flex min-w-0 flex-col gap-1"
      >
        <div className="flex items-baseline justify-between gap-2">
          <span
            className={cn(
              "font-mono text-xs tabular-nums",
              isUnknown
                ? "text-muted-foreground"
                : "font-medium text-foreground",
            )}
          >
            {progress.label}
          </span>
          {pct !== null && !isUnknown ? (
            <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
              {pct}%
            </span>
          ) : null}
        </div>
        {pct !== null && !isUnknown ? (
          <>
            <MeterBar
              value={progress.done}
              max={progress.total}
              size="sm"
              fillClassName={fractionBarTone(state)}
            />
            <progress
              className="sr-only"
              aria-label={progress.label}
              value={progress.done}
              max={progress.total}
            />
          </>
        ) : null}
        {progress.detail ? (
          <span className="text-2xs leading-4 text-muted-foreground">
            {progress.detail}
          </span>
        ) : null}
      </div>
    );
  }

  if (progress.kind === "cursor") {
    return (
      <div data-progress-kind="cursor" className="flex min-w-0 flex-col gap-1">
        <span className="inline-flex items-center gap-1 font-mono text-xs font-medium text-foreground tabular-nums">
          <BackIcon
            aria-hidden
            className="size-3 shrink-0 text-muted-foreground"
          />
          <span>{progress.label}</span>
        </span>
        {!compact ? (
          <div aria-hidden className="flex h-1.5 w-full items-center gap-1">
            <span className="h-0 flex-1 border-t border-dashed border-hairline-strong" />
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full border bg-sheet",
                state === "paused" || state === "failed"
                  ? "border-warning-ink"
                  : "border-running",
              )}
            />
            <span className="h-1 w-1/3 rounded-full bg-running/60" />
          </div>
        ) : null}
        {progress.detail ? (
          <span className="text-2xs leading-4 text-muted-foreground">
            {progress.detail}
          </span>
        ) : null}
      </div>
    );
  }

  if (progress.kind === "freshness") {
    const unavailable = state === "unknown" || progress.checkedAt === null;
    return (
      <div
        data-progress-kind="freshness"
        className="flex min-w-0 flex-col gap-0.5"
      >
        <span
          className={cn(
            "inline-flex items-center gap-1 font-mono text-xs tabular-nums",
            unavailable
              ? "text-muted-foreground"
              : "font-medium text-foreground",
          )}
        >
          <TimeIcon
            aria-hidden
            className="size-3 shrink-0 text-muted-foreground"
          />
          <span>{progress.label}</span>
        </span>
        {progress.detail ? (
          <span className="text-2xs leading-4 text-muted-foreground">
            {progress.detail}
          </span>
        ) : null}
      </div>
    );
  }

  // kind === "count"
  return (
    <div data-progress-kind="count" className="flex min-w-0 flex-col gap-0.5">
      <span className="inline-flex flex-wrap items-center gap-1">
        <span className="font-mono text-xs font-medium text-foreground tabular-nums">
          {progress.label}
        </span>
        {progress.shared && !compact && !/shared/iu.test(progress.label) ? (
          <Badge variant="outline" size="xs">
            Shared
          </Badge>
        ) : null}
      </span>
      {progress.detail ? (
        <span className="text-2xs leading-4 text-muted-foreground">
          {progress.detail}
        </span>
      ) : null}
    </div>
  );
}

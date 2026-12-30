import { cn } from "cn";
import type { ReactNode } from "react";

import { Button } from "~/ui/primitives/button";
import { Eyebrow } from "~/ui/primitives/eyebrow";
import { Pill } from "~/ui/primitives/pill";

export type ReadoutState = "idle" | "scrub" | "locked";
export type ReadoutTone = "positive" | "destructive" | "muted";

const TONE_CLASS: Record<ReadoutTone, string> = {
  positive: "text-positive",
  destructive: "text-destructive",
  muted: "text-muted-foreground",
};

/**
 * The Robinhood-style live header: idle it states the window figure; while
 * the shared cursor scrubs or is locked it states the active bucket. The
 * figure is the chart's accessible reading (polite live region), so
 * time-series charts draw no floating tooltip.
 */
export function LiveReadout({
  title,
  state,
  status,
  value,
  delta,
  deltaTone = "muted",
  context,
  onUnlock,
  action,
  size = "hero",
  className,
}: {
  /** Eyebrow, such as "Spending by category · 12 months". */
  title?: ReactNode;
  state: ReadoutState;
  /** Pill text: "Window total" idle, "Scrub · Nov 2026", "Locked · Nov 2026". */
  status?: ReactNode;
  /** The figure: window total idle, the bucket's value when active. */
  value: ReactNode;
  /** Delta vs prior period or bucket, or "partial month". */
  delta?: ReactNode;
  deltaTone?: ReadoutTone;
  /** Quiet mono subline: "Dec partial · hatched horizon past Dec 15". */
  context?: ReactNode;
  /** Shown while locked, as an Unlock control. */
  onUnlock?: () => void;
  /** A trailing control such as a drill link when locked. */
  action?: ReactNode;
  /** `hero` for a chart card's headline; `compact` beside a card title. */
  size?: "hero" | "compact";
  className?: string;
}) {
  const live = state !== "idle";
  return (
    <div
      data-slot="live-readout"
      data-state={state}
      className={cn("flex min-w-0 flex-col gap-1", className)}
    >
      {title != null ||
      status != null ||
      (state === "locked" && onUnlock) ||
      action ? (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {title != null ? <Eyebrow as="span">{title}</Eyebrow> : null}
            {status != null ? (
              <Pill
                className={cn(
                  "font-mono tabular-nums",
                  live
                    ? "border-primary text-primary"
                    : "bg-secondary text-foreground",
                )}
              >
                {status}
              </Pill>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {action}
            {state === "locked" && onUnlock ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={onUnlock}
                className="px-2 font-sans"
              >
                Unlock
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      <div
        className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5"
        aria-live="polite"
        aria-atomic="true"
      >
        <span
          className={cn(
            "font-mono font-normal text-foreground-strong tabular-nums",
            size === "hero"
              ? "text-2xl leading-tight tracking-[-0.02em]"
              : "text-base leading-snug",
          )}
        >
          {value}
        </span>
        {delta != null ? (
          <span
            className={cn(
              "font-mono text-xs font-semibold tabular-nums",
              TONE_CLASS[deltaTone],
            )}
          >
            {delta}
          </span>
        ) : null}
        {context != null ? (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {context}
          </span>
        ) : null}
      </div>
    </div>
  );
}

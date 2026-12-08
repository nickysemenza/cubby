import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { cn } from "cn";
import { useEffect, useRef } from "react";

/**
 * A stateful record's lifecycle as one horizontal stepper: steps before the
 * current one are done, the current one is filled, the rest wait. A failed
 * current step reads as destructive; a finished record marks every step up
 * to and including the current one done. The caller derives the steps from
 * the record's declared state — the stepper never invents a stage. Done
 * steps keep their label in plain ink; only the check carries the positive
 * tone. On a narrow screen the current step scrolls into view.
 */
export function LifecycleStepper({
  label,
  steps,
  current,
  failed = false,
  finished = false,
}: {
  /** Accessible name ("Purchase lifecycle"). */
  label: string;
  steps: readonly { id: string; label: string }[];
  /** Index of the record's step in `steps`. */
  current: number;
  failed?: boolean;
  finished?: boolean;
}) {
  const listRef = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const list = listRef.current;
    if (!list || list.scrollWidth <= list.clientWidth) return;
    const step = list.querySelector<HTMLElement>('[aria-current="step"]');
    if (!step) return;
    const reduce = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    // Scroll only this list horizontally (the `relative` list is the step's
    // offset parent), centering the step; never move the page.
    const left = step.offsetLeft - (list.clientWidth - step.offsetWidth) / 2;
    list.scrollTo({ left, behavior: reduce ? "auto" : "smooth" });
  }, [current, steps.length]);
  return (
    // `relative` keeps each step's sr-only text inside this scroll box, so it
    // cannot widen the page past a 390px viewport.
    <ol
      ref={listRef}
      aria-label={label}
      data-lifecycle-stepper=""
      className="sunroom-sheet relative flex min-w-0 items-center overflow-x-auto px-3 py-1.5"
    >
      {steps.map((step, index) => {
        const done = index < current || (finished && index === current);
        const here = index === current && !done;
        const stuck = here && failed;
        return (
          // One <li> per step, so the list count is exactly `steps.length`;
          // the connector into a step is drawn inside that step's item.
          <li
            key={step.id}
            aria-current={index === current ? "step" : undefined}
            className={cn(
              "flex items-center text-xs font-medium whitespace-nowrap",
              index > 0 ? "flex-1" : "shrink-0",
              done && "font-normal text-foreground",
              here && "font-semibold text-foreground-strong",
              stuck && "text-destructive",
              !done && !here && "text-muted-foreground",
            )}
          >
            {index > 0 ? (
              <span
                aria-hidden="true"
                className={cn(
                  "mx-2.5 h-px min-w-6 flex-1",
                  index <= current && !stuck
                    ? "bg-positive"
                    : "bg-hairline-strong",
                )}
              />
            ) : null}
            <span className="inline-flex shrink-0 items-center gap-1.5">
              <span
                aria-hidden="true"
                className={cn(
                  "inline-flex size-5 items-center justify-center rounded-full border-[1.5px] font-mono text-2xs font-medium",
                  done && "border-positive bg-positive-surface text-positive",
                  here &&
                    !failed &&
                    "border-primary bg-primary text-primary-foreground",
                  stuck &&
                    "border-destructive bg-destructive-surface text-destructive",
                  !done && !here && "border-hairline-strong",
                )}
              >
                {done ? (
                  <CheckIcon weight="bold" className="size-3" />
                ) : stuck ? (
                  <XIcon weight="bold" className="size-3" />
                ) : (
                  index + 1
                )}
              </span>
              {step.label}
              {done ? <span className="sr-only"> (done)</span> : null}
              {stuck ? <span className="sr-only"> (failed)</span> : null}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { cn } from "cn";

/**
 * A stateful record's lifecycle as one horizontal stepper: steps before the
 * current one are done, the current one is filled, the rest wait. A failed
 * current step reads as destructive; a finished record marks every step up
 * to and including the current one done. The caller derives the steps from
 * the record's declared state — the stepper never invents a stage.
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
  return (
    // `relative` keeps each step's sr-only text inside this scroll box, so it
    // cannot widen the page past a 390px viewport.
    <ol
      aria-label={label}
      data-lifecycle-stepper=""
      className="sunroom-sheet relative flex min-w-0 items-center overflow-x-auto px-3.5 py-2.5"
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
              done && "text-positive",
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
                  "inline-flex size-5 items-center justify-center rounded-full border-[1.5px] font-mono text-2xs font-bold",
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

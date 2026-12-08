import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { WarningCircleIcon } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { cn } from "cn";
import type { ReactNode } from "react";

import { Row } from "~/ui/surfaces/row";
import { Spinner } from "~/ui/primitives/spinner";
import { Pill } from "~/ui/primitives/pill";

export type ProgressStepState = "pending" | "active" | "completed" | "error";

export type ProgressStepItem = {
  readonly key: string;
  readonly label: string;
  readonly state: ProgressStepState;
  readonly detail?: string;
};

const STEP_PILL_CLASS: Record<ProgressStepState, string> = {
  pending: "border-border bg-muted/40 text-muted-foreground",
  active: "border-warning/40 bg-warning-surface text-warning-ink",
  completed: "border-positive/30 bg-positive-surface text-positive",
  error: "border-destructive/40 bg-destructive-surface text-destructive",
};

/**
 * Generic horizontal multi-step progress strip. Renders ordered step pills
 * (`pending`, `active`, `completed`, `error`) with optional per-step counts
 * and a trailing slot (e.g. a Run link pill or ETA readout).
 */
export function ProgressStepStrip({
  steps,
  ariaLabel = "Progress steps",
  trailing,
  testId,
  className,
}: {
  steps: readonly ProgressStepItem[];
  ariaLabel?: string;
  trailing?: ReactNode;
  testId?: string;
  className?: string;
}) {
  if (steps.length === 0) return null;
  return (
    <Row
      align="center"
      justify="between"
      gap="sm"
      wrap
      className={cn(
        "border border-border bg-muted/20 px-2.5 py-1.5",
        className,
      )}
      data-testid={testId}
    >
      <ol
        aria-label={ariaLabel}
        className="flex min-w-0 flex-wrap items-center gap-1"
      >
        {steps.map((step, index) => (
          <li
            key={step.key}
            className="inline-flex items-center gap-1"
            data-stage={step.key}
            data-stage-state={step.state}
          >
            {index > 0 && (
              <CaretRightIcon
                aria-hidden
                className="size-3 shrink-0 text-muted-foreground/50"
              />
            )}
            <Pill className={cn("shrink-0", STEP_PILL_CLASS[step.state])}>
              {step.state === "active" ? (
                <Spinner className="size-2.5 shrink-0" />
              ) : step.state === "completed" ? (
                <CheckIcon
                  weight="bold"
                  className="size-2.5 shrink-0"
                  aria-hidden
                />
              ) : step.state === "error" ? (
                <WarningCircleIcon
                  weight="bold"
                  className="size-2.5 shrink-0"
                  aria-hidden
                />
              ) : (
                <span
                  aria-hidden
                  className="size-1.5 shrink-0 rounded-full bg-muted-foreground/40"
                />
              )}
              <span>{step.label}</span>
              {step.detail ? (
                <span className="font-mono text-2xs tabular-nums opacity-85">
                  {step.detail}
                </span>
              ) : null}
            </Pill>
          </li>
        ))}
      </ol>
      {trailing ?? null}
    </Row>
  );
}

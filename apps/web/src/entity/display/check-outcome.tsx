import { cn } from "cn";

import { CheckIcon } from "~/ui/icons/check.gen";
import { DecrementIcon } from "~/ui/icons/decrement.gen";
import { ExcludedIcon } from "~/ui/icons/excluded.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";

const outcomes = {
  pass: [CheckIcon, "Passed", "text-positive"],
  gap: [WarningIcon, "Gap", "text-warning-ink"],
  excepted: [ExcludedIcon, "Exempt", "text-muted-foreground"],
  not_applicable: [DecrementIcon, "Not applicable", "text-muted-foreground"],
} as const;

export function CheckOutcome({
  state,
  label,
  defect = false,
  iconOnly = false,
}: {
  state: keyof typeof outcomes | "satisfied";
  label?: string;
  defect?: boolean;
  iconOnly?: boolean;
}) {
  const [Icon, text, tone] = outcomes[state === "satisfied" ? "pass" : state];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 align-middle",
        defect ? "text-destructive" : tone,
      )}
    >
      <Icon aria-hidden="true" weight="bold" className="size-3.5 shrink-0" />
      <span
        className={cn(
          iconOnly
            ? "sr-only"
            : state === "pass" || state === "satisfied"
              ? "text-foreground"
              : undefined,
        )}
      >
        {label ?? text}
      </span>
    </span>
  );
}

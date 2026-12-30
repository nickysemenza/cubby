import type { ReactNode } from "react";

import { ChevronLeftIcon } from "~/ui/icons/chevron-left.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { Button } from "~/ui/primitives/button";

type Step = {
  label: string;
  onClick: () => void;
  onIntent?: () => void;
  disabled?: boolean;
  shortcut?: string;
};
export function PrevNextButtons({
  previous,
  next,
  children,
  compact = false,
}: {
  previous: Step;
  next: Step;
  children?: ReactNode;
  compact?: boolean;
}) {
  const renderStep = (step: Step, icon: ReactNode) => (
    <Button
      type="button"
      variant="outline"
      size={compact ? "icon-xs" : "icon-sm"}
      mobileSize={compact ? "compact" : "touch"}
      aria-label={step.label}
      aria-keyshortcuts={step.shortcut}
      title={step.shortcut ? `${step.label} (${step.shortcut})` : undefined}
      disabled={step.disabled}
      onPointerEnter={step.onIntent}
      onFocus={step.onIntent}
      onClick={step.onClick}
    >
      {icon}
    </Button>
  );

  return (
    <>
      {renderStep(previous, <ChevronLeftIcon aria-hidden />)}
      {children}
      {renderStep(next, <ChevronRightIcon aria-hidden />)}
    </>
  );
}

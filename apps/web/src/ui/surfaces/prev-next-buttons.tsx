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
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size={compact ? "icon-xs" : "icon-sm"}
        mobileSize={compact ? "compact" : "touch"}
        aria-label={previous.label}
        aria-keyshortcuts={previous.shortcut}
        title={
          previous.shortcut
            ? `${previous.label} (${previous.shortcut})`
            : undefined
        }
        disabled={previous.disabled}
        onPointerEnter={previous.onIntent}
        onFocus={previous.onIntent}
        onClick={previous.onClick}
      >
        <ChevronLeftIcon aria-hidden />
      </Button>
      {children}
      <Button
        type="button"
        variant="outline"
        size={compact ? "icon-xs" : "icon-sm"}
        mobileSize={compact ? "compact" : "touch"}
        aria-label={next.label}
        aria-keyshortcuts={next.shortcut}
        title={next.shortcut ? `${next.label} (${next.shortcut})` : undefined}
        disabled={next.disabled}
        onPointerEnter={next.onIntent}
        onFocus={next.onIntent}
        onClick={next.onClick}
      >
        <ChevronRightIcon aria-hidden />
      </Button>
    </>
  );
}

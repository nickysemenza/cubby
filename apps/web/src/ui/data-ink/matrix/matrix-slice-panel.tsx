import { cn } from "cn";
import type { ReactNode } from "react";

import { CloseIcon } from "~/ui/icons/close.gen";
import { Button } from "~/ui/primitives/button";

export interface MatrixSlicePanelProps {
  title: ReactNode;
  badges?: ReactNode;
  actions?: ReactNode;
  onClose?: () => void;
  children: ReactNode;
  className?: string;
}

/**
 * Reusable docked slice inspector paired with `RelationalMatrix` or
 * `HierarchicalSheet` to display the records or controls for the active row,
 * column, or `(row × column)` intersection.
 */
export function MatrixSlicePanel({
  title,
  badges,
  actions,
  onClose,
  children,
  className,
}: MatrixSlicePanelProps) {
  return (
    <section
      data-slot="matrix-slice-panel"
      aria-label="Selected slice"
      className={cn(
        "rounded-sheet border border-border bg-sheet p-4",
        className,
      )}
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <div className="min-w-0 font-medium text-foreground-strong">
            {title}
          </div>
          {badges}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {actions}
          {onClose && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onClose}
              aria-label="Close slice panel"
            >
              <CloseIcon aria-hidden="true" className="size-3.5" />
              Close
            </Button>
          )}
        </div>
      </div>
      {children}
    </section>
  );
}

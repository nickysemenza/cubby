import { type ReactNode, useRef } from "react";

import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";
import { Sheet, SheetContent, SheetTitle } from "~/ui/primitives/sheet";

import { useContinuumKeys } from "./peek-popover";

/**
 * Level 2 of the detail continuum: a 44% right slide-over Sunroom sheet that
 * holds a record's full inspector over the list. J/K keep stepping the list's
 * current row underneath (the inspector owns those keys), Esc closes, and
 * ⌘Enter or the footer CTA opens the full dossier.
 */
export function NestedSheet({
  open,
  title,
  onClose,
  onPrev,
  onNext,
  onOpenFull,
  children,
}: {
  open: boolean;
  /** The sheet's accessible title ("Product PRD-4K7M"). */
  title: string;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  /** Absent when the record has no dossier route. */
  onOpenFull?: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useContinuumKeys(ref, open, { onPrev, onNext, onOpenFull });
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        ref={ref}
        side="right"
        showCloseButton={false}
        data-nested-sheet=""
        className="shadow-overlay !top-3 !right-3 !bottom-3 !h-auto !w-[44vw] !max-w-[calc(100vw-1.5rem)] min-w-[min(22.5rem,calc(100vw-1.5rem))] overflow-hidden rounded-tray border border-hairline-strong p-0 max-md:!inset-0 max-md:!w-screen max-md:!max-w-none max-md:rounded-none [&_[data-side-panel-resize]]:!hidden"
      >
        <SheetTitle className="sr-only">{title}</SheetTitle>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {children}
        </div>
        {onOpenFull ? (
          <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-well px-4 py-2">
            <Button size="sm" onClick={onOpenFull}>
              Open dossier{" "}
              <Kbd className="bg-primary-foreground/20 text-primary-foreground">
                ⌘↵
              </Kbd>
            </Button>
          </footer>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

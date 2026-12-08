import { ProhibitIcon } from "@phosphor-icons/react/dist/csr/Prohibit";
import { cn } from "cn";
import type { ComponentProps } from "react";

/**
 * The floating card that follows a drag. A drop that will be refused shows a
 * prohibit glyph as well as the destructive tint, so the state never rests on
 * color alone.
 */
export function DragPreviewFrame({
  className,
  valid = true,
  children,
  ...props
}: ComponentProps<"div"> & { valid?: boolean }) {
  return (
    <div
      data-valid={valid || undefined}
      data-invalid={!valid || undefined}
      className={cn(
        "pointer-events-none flex items-center gap-1.5 rounded-sheet border bg-sheet text-card-foreground shadow-overlay outline-none",
        "data-valid:border-primary data-valid:bg-action-create-surface",
        "data-invalid:border-destructive data-invalid:bg-destructive-surface",
        className,
      )}
      {...props}
    >
      {valid ? null : (
        <ProhibitIcon
          aria-hidden
          className="size-3.5 shrink-0 text-destructive"
        />
      )}
      <span className="min-w-0 flex-1">{children}</span>
    </div>
  );
}

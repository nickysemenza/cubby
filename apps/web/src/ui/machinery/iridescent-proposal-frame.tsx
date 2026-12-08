import { cn } from "cn";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

/**
 * Iridescent hairline proposal border.
 *
 * RULE: Reserved EXCLUSIVELY for unconfirmed AI/machinery proposals.
 * Never use on ordinary cards, selected rows, or focus rings.
 * Once a proposal is confirmed or dismissed, render as a plain sheet.
 */
export function IridescentProposalFrame({
  active = true,
  className,
  innerClassName,
  children,
  ...props
}: ComponentPropsWithoutRef<"div"> & {
  active?: boolean;
  innerClassName?: string;
  children: ReactNode;
}) {
  if (!active) {
    return (
      <div
        data-slot="proposal-frame"
        data-proposal-active="false"
        className={cn("sunroom-sheet min-w-0", innerClassName, className)}
        {...props}
      >
        {children}
      </div>
    );
  }
  return (
    <div
      data-slot="proposal-frame"
      data-proposal-active="true"
      className={cn("iridescent-proposal-frame min-w-0", className)}
      {...props}
    >
      <div className={cn("iridescent-proposal-inner min-w-0", innerClassName)}>
        {children}
      </div>
    </div>
  );
}

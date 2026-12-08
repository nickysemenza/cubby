import { cn } from "cn";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

/**
 * Iridescent hairline proposal border.
 *
 * RULE: Reserved EXCLUSIVELY for unconfirmed AI/machinery proposals.
 * Never use on ordinary cards, selected rows, or focus rings.
 * Once a proposal is confirmed or dismissed, render as a plain sheet.
 *
 * The gradient alone never marks a proposal (WCAG 1.4.1). Pass `showLabel`
 * to draw the `✦ Cubby proposes` pill at the top of the frame, or render your
 * own proposal wording inside it.
 */
export function IridescentProposalFrame({
  active = true,
  label = "Cubby proposes",
  showLabel = false,
  className,
  innerClassName,
  children,
  ...props
}: ComponentPropsWithoutRef<"div"> & {
  active?: boolean;
  /** The proposal pill's wording when `showLabel` is set. */
  label?: string;
  /** Draw the proposal pill above the children while the frame is active. */
  showLabel?: boolean;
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
        {showLabel ? (
          <span
            data-slot="proposal-label"
            className="w-fit rounded-full bg-link-surface px-1.5 text-2xs leading-4 font-semibold text-link"
          >
            <span aria-hidden="true">✦ </span>
            {label}
          </span>
        ) : null}
        {children}
      </div>
    </div>
  );
}

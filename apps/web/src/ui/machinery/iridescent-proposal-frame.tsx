import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { cn } from "cn";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

/**
 * Proposal frame: a flat 1px proposal hairline on the proposal surface.
 *
 * RULE: Reserved EXCLUSIVELY for unconfirmed AI/machinery proposals.
 * Never use on ordinary cards, selected rows, or focus rings.
 * Once a proposal is confirmed or dismissed, render as a plain sheet.
 *
 * The border alone never marks a proposal (WCAG 1.4.1). Pass `showLabel`
 * to draw the padded `Suggested` pill at the top of the frame, or render your
 * own proposal wording inside it.
 */
export function IridescentProposalFrame({
  active = true,
  label = SHARED_COPY.proposal.suggested,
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
        className={cn(
          "min-w-0 rounded-sheet bg-card shadow-sheet",
          innerClassName,
          className,
        )}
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
          // Inset from the rounded corner so the pill never meets the frame.
          <div className="px-3 pt-2.5">
            <span
              data-slot="proposal-label"
              className="inline-flex w-fit items-center rounded-full border border-proposal-border bg-positive-surface/70 px-2 py-0.5 text-2xs leading-4 font-medium text-foreground-secondary"
            >
              {label}
            </span>
          </div>
        ) : null}
        {children}
      </div>
    </div>
  );
}

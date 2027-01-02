import type { AmountKind } from "@cubby/recipebridge";
import { cn } from "cn";

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/ui/primitives/tooltip";

import { kindIconFor } from "./kind-icons";

/**
 * A single lit/dim kind-icon with a tooltip + sr-only label. Shared by the
 * coverage-chip row (ConversionCapabilities) and the per-row leading marker
 * (UnitMappingsTable's KindAccent). Lit = the kind participates in a working
 * conversion; dim = no conversion.
 */
export function KindIcon({
  kind,
  lit,
  className,
}: {
  kind: AmountKind;
  lit: boolean;
  /** Extra classes for the tooltip-trigger span (positioning/padding). */
  className?: string;
}) {
  const { Icon, label } = kindIconFor(kind);
  const state = lit ? "convertible" : "no conversion";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Tooltip trigger must take keyboard focus; the sr-only label names it.
            tabIndex={0}
            className={cn(
              "relative inline-flex shrink-0 items-center justify-center rounded-chip outline-none focus-visible:ring-2 focus-visible:ring-ring",
              !lit &&
                "after:pointer-events-none after:absolute after:inset-x-0 after:top-1/2 after:h-px after:-rotate-45 after:bg-muted-foreground",
              className,
            )}
          />
        }
      >
        <span className="sr-only">{`${label}: ${state}`}</span>
        <Icon
          className={cn(
            "size-3.5",
            lit ? "text-foreground" : "text-muted-foreground",
          )}
          aria-hidden
        />
      </TooltipTrigger>
      <TooltipContent sideOffset={6}>{`${label}: ${state}`}</TooltipContent>
    </Tooltip>
  );
}

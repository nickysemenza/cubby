import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { buttonVariants } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";
import { SunroomSheet } from "~/ui/surfaces/sunroom";

import type { buildExploreSearch } from "./plot-format";

/**
 * Shared bare analytics toolbar strip matching Cash Flow's Orchard chrome:
 * segmented window/scope pickers on the left, quiet "Open in Explore" link
 * pinned on the right (icon-only below `sm`).
 */
export function AnalyticsToolbar({
  children,
  exploreSearch,
  className,
}: {
  children: ReactNode;
  exploreSearch?: ReturnType<typeof buildExploreSearch>;
  className?: string;
}) {
  return (
    <Row
      align="center"
      gap="sm"
      className={cn("min-h-9 flex-wrap border-b border-border pb-3", className)}
    >
      {children}
      {exploreSearch ? (
        <Link
          to="/explore"
          search={exploreSearch}
          aria-label="Open in Explore"
          className={cn(
            buttonVariants({ size: "sm", variant: "ghost" }),
            "ms-auto shrink-0 gap-1.5 text-muted-foreground hover:text-foreground",
          )}
        >
          <span className="hidden sm:inline">Open in Explore</span>
          <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
        </Link>
      ) : null}
    </Row>
  );
}

/** Shared error panel for analytics hub queries. */
export function QueryErrorSheet({
  label,
  error,
}: {
  label: string;
  error: unknown;
}) {
  return (
    <SunroomSheet className="border-destructive/40 p-4 text-sm text-destructive">
      Could not load {label}:{" "}
      {error instanceof Error ? error.message : "Unknown error"}
    </SunroomSheet>
  );
}

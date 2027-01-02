import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { LocationTreeNode, LocationType } from "@cubby/schemas/location";
import { cn } from "cn";
import * as React from "react";

import {
  OVERFLOW_FADE_X,
  useOverflowFade,
} from "~/lib/hooks/use-overflow-fade";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "~/ui/primitives/breadcrumb";

import { LocationIcon } from "./location-icons";

interface LocationSegment {
  id?: string;
  name: string;
  type: LocationType | null;
}

/**
 * Convert an LocationTreeNode (with parent chain) to an array of LocationSegments.
 * Returns segments from root to leaf.
 *
 * Exported because the same walk is how a picker row derives its breadcrumb for
 * a location fetched by shortcode — that read carries a nested `parent` chain
 * rather than the flat `ancestors` the search endpoint returns.
 */
export function locationToSegments(
  location: LocationTreeNode,
): LocationSegment[] {
  const segments: LocationSegment[] = [];

  let current: LocationTreeNode | null | undefined = location;
  while (current) {
    segments.unshift({
      id: current.id,
      name: current.name,
      type: fieldValueOf(current.fields.type),
    });
    current = current.parent;
  }

  return segments;
}

interface LocationBreadcrumbProps {
  /** Array of location segments from root to leaf (alternative to location prop) */
  segments?: LocationSegment[];
  /** Location object to derive segments from (alternative to segments prop) */
  location?: LocationTreeNode;
  /** Callback when segment is clicked */
  onSegmentClick?: (locationId: string) => void;
  /** Truncate long segment names */
  compact?: boolean;
  /** Add bg-primary/10 tint to active (last) segment */
  activeHighlight?: boolean;
  className?: string;
}

/**
 * Unified location breadcrumb component.
 * Accepts either segments array or a location object.
 */
export function LocationBreadcrumb({
  segments: segmentsProp,
  location,
  onSegmentClick,
  compact = false,
  activeHighlight = false,
  className,
}: LocationBreadcrumbProps) {
  const scrollerRef = React.useRef<HTMLElement>(null);
  useOverflowFade(scrollerRef);

  // Derive segments from location if not provided directly
  const segments =
    segmentsProp ?? (location ? locationToSegments(location) : []);
  if (segments.length === 0) return null;

  return (
    <Breadcrumb
      ref={scrollerRef}
      className={cn("overflow-x-auto", OVERFLOW_FADE_X, className)}
    >
      <BreadcrumbList className="flex-nowrap">
        {segments.map((segment, index) => {
          const isLast = index === segments.length - 1;

          const content = (
            <span
              className={cn(
                "inline-flex items-center gap-1",
                isLast && "font-medium",
                isLast && activeHighlight && "rounded bg-primary/10 px-1 py-px",
              )}
            >
              <LocationIcon
                type={segment.type}
                product={null}
                size={12}
                colored
              />
              <span
                className={cn("min-w-0", compact && "max-w-32 truncate")}
                title={compact ? segment.name : undefined}
              >
                {segment.name}
              </span>
            </span>
          );

          return (
            <React.Fragment key={segment.id ?? index}>
              {index > 0 && <BreadcrumbSeparator />}
              <BreadcrumbItem>
                {onSegmentClick && segment.id && !isLast ? (
                  <button
                    type="button"
                    onClick={() => onSegmentClick(segment.id!)}
                    className="inline-flex min-h-11 items-center transition-opacity duration-(--brand-motion-fast) ease-cozy hover:opacity-80"
                  >
                    {content}
                  </button>
                ) : isLast ? (
                  <BreadcrumbPage>{content}</BreadcrumbPage>
                ) : (
                  content
                )}
              </BreadcrumbItem>
            </React.Fragment>
          );
        })}
      </BreadcrumbList>
    </Breadcrumb>
  );
}

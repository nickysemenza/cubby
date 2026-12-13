import { hashKey, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useSyncExternalStore, type ReactElement, type ReactNode } from "react";

import { formatCompactCount, formatCount } from "~/lib/number-format";
import {
  badgeMayBeStale,
  subscribeBadgeFreshness,
} from "~/lib/read-consistency";
import { WarningIcon } from "~/ui/icons/warning.gen";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/ui/primitives/tooltip";

export type BadgeLinkProps = {
  render: (badge: ReactNode) => ReactElement;
  railLabel?: string;
};

export function useBadgeMayBeStale(key: QueryKey) {
  const cache = useQueryClient().getQueryCache();
  const hash = hashKey(key);
  return useSyncExternalStore(
    subscribeBadgeFreshness,
    () => badgeMayBeStale(cache.get(hash)),
    () => false,
  );
}

export function BadgeWarning({
  label = "May be out of date",
}: {
  label?: string;
}) {
  return (
    <>
      {/* On the current row's primary fill the warning hue loses contrast,
          so the glyph takes the row's ink; the label still says why. */}
      <WarningIcon
        aria-hidden
        className="size-3.5 shrink-0 text-warning-ink in-[[aria-current=page]]:text-primary-foreground"
      />
      <span className="sr-only">{label}</span>
    </>
  );
}

/**
 * A sidebar count: compact on screen (`544K`, `1.2M`) so the row never
 * crowds, with the exact figure as its hover title and accessible text.
 */
export function BadgeCount({ count, noun }: { count: number; noun: string }) {
  const exact = formatCount(count);
  return (
    <>
      <span aria-hidden="true" title={exact}>
        {Math.abs(count) < 1000 ? exact : formatCompactCount(count, 1)}
      </span>
      <span className="sr-only">
        {exact} {noun}
      </span>
    </>
  );
}

/** The destination itself owns hover and keyboard focus, including in the rail. */
export function BadgeLink({
  render,
  railLabel,
  badge,
  stale = false,
}: BadgeLinkProps & {
  badge?: ReactNode;
  stale?: boolean;
}) {
  const label = [railLabel, stale && "May be out of date"]
    .filter(Boolean)
    .join(" · ");
  if (!label) return render(badge);
  return (
    <Tooltip>
      <TooltipTrigger render={render(badge)} />
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

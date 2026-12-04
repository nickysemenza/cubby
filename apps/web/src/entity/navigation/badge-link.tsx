import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { hashKey, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useSyncExternalStore, type ReactElement, type ReactNode } from "react";

import {
  badgeMayBeStale,
  subscribeBadgeFreshness,
} from "~/lib/read-consistency";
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
      <WarningIcon aria-hidden className="size-3.5 shrink-0 text-warning-ink" />
      <span className="sr-only">{label}</span>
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

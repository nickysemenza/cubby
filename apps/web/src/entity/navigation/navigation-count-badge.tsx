import {
  dashboardLocalCounts,
  type DashboardCountsOut,
} from "@cubby/schemas/dashboard";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { useQuery } from "@tanstack/react-query";
import { useCallback } from "react";

import { dashboard } from "~/integrations/tanstack-query/generated/domains/dashboard.gen";
import { formatCount } from "~/lib/number-format";

import {
  BadgeLink,
  BadgeWarning,
  useBadgeMayBeStale,
  type BadgeLinkProps,
} from "./badge-link";
import type { NavItem } from "./nav-items";
import { SystemBadgeLink, WorkBadgeLink } from "./work-nav-status";

const localCountKeys = dashboardLocalCounts.keyof();

function navigationCount(
  counts: Partial<DashboardCountsOut> | undefined,
  entity: BrowserRoutedEntity | undefined,
): number | undefined {
  if (!counts || !entity) return undefined;
  if (entity === "usda-food") {
    return counts.usdaFoodsAvailable ? counts.usdaFoods : undefined;
  }
  const key = localCountKeys.safeParse(entity);
  return key.success ? counts[key.data] : undefined;
}

export type NavigationCount = { count?: number; stale?: boolean };
export type NavigationCountFor = (item: NavItem) => NavigationCount;

export function useNavigationCounts(): NavigationCountFor {
  const options = dashboard.counts.queryOptions();
  const { data, isError } = useQuery(options);
  const behind = useBadgeMayBeStale(options.queryKey);
  return useCallback(
    (item) => {
      const count = navigationCount(data, item.entity);
      return { count, stale: isError || (behind && count !== undefined) };
    },
    [data, isError, behind],
  );
}

function CountBadgeLink({
  count,
  stale,
  ...link
}: BadgeLinkProps & NavigationCount) {
  return (
    <BadgeLink
      {...link}
      stale={stale}
      badge={
        (count !== undefined || stale) && (
          <span className="ml-auto flex shrink-0 items-center gap-1 pl-1 font-mono text-xs text-muted-foreground/80 tabular-nums">
            {stale && <BadgeWarning />}
            {count !== undefined && (
              <>
                <span aria-hidden="true">{formatCount(count)}</span>
                <span className="sr-only">{formatCount(count)} records</span>
              </>
            )}
          </span>
        )
      }
    />
  );
}

export function NavigationBadgeLink({
  item,
  count,
  stale,
  ...link
}: BadgeLinkProps & NavigationCount & { item: NavItem }) {
  if (item.to === "/work") return <WorkBadgeLink {...link} />;
  if (item.to === "/system") return <SystemBadgeLink {...link} />;
  if (item.entity && !link.railLabel)
    return <CountBadgeLink count={count} stale={stale} {...link} />;
  return link.railLabel ? <BadgeLink {...link} /> : link.render(null);
}

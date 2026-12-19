import {
  dashboardCountsOut,
  dashboardLocalCounts,
  type DashboardCountsOut,
} from "@cubby/schemas/dashboard";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { dashboard } from "~/integrations/tanstack-query/generated/domains/dashboard.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import {
  getShellBadgeActorScope,
  readShellBadgeSnapshot,
  subscribeShellBadgeActorScope,
} from "~/lib/read-consistency";

import {
  BadgeCount,
  BadgeLink,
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
  const hydrated = useHydrated();
  const actorScope = useSyncExternalStore(
    subscribeShellBadgeActorScope,
    getShellBadgeActorScope,
    () => null,
  );
  const options = dashboard.counts.queryOptions();
  const snapshot = useMemo(
    () =>
      actorScope
        ? readShellBadgeSnapshot("dashboard.counts", dashboardCountsOut)
        : undefined,
    [actorScope],
  );
  const { data, isError } = useQuery({
    ...options,
    enabled: hydrated,
    ...(snapshot
      ? {
          initialData: snapshot.data,
          initialDataUpdatedAt: snapshot.updatedAt,
        }
      : {}),
  });
  const behind = useBadgeMayBeStale(options.queryKey);
  return useCallback(
    (item) => {
      if (!hydrated) return { count: undefined, stale: false };
      const count = navigationCount(data, item.entity);
      return { count, stale: isError || (behind && count !== undefined) };
    },
    [hydrated, data, isError, behind],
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
        count !== undefined && (
          // Full-strength muted ink: at 80% it fell to 3.2–3.6:1 on the light
          // sidebar. Full strength is ≥4.7:1 on every light surface and both
          // dark sidebars; the current row is a primary fill, so its count
          // takes the row's `primary-foreground` ink.
          //
          // One `dashboard.counts` read feeds every row, and any member write
          // marks it possibly stale until the post-write refresh lands. A
          // warning glyph per row turned one routine refresh into a column of
          // triangles, so a stale count only dims; the row's tooltip says
          // why, and a failed read surfaces once in the sidebar footer.
          <span
            className={cn(
              "ml-auto flex shrink-0 items-center pl-1 font-mono text-xs text-muted-foreground tabular-nums in-[[aria-current=page]]:text-primary-foreground",
              stale && "opacity-60",
            )}
          >
            <BadgeCount count={count} noun="records" />
            {stale ? (
              <span className="sr-only">, may be out of date</span>
            ) : null}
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

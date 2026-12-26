import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { memo, useId } from "react";

import { IconTile } from "~/ui/domain/icon-tile";

import {
  type NavItem,
  navCurrentClass,
  navIconClass,
  navItemLinkProps,
  navRoots,
  navShortcuts,
} from "./nav-items";
import {
  NavigationBadgeLink,
  type NavigationCount,
  type NavigationCountFor,
} from "./navigation-count-badge";

/** One icon in the 48px rail; its tooltip names it. */
export function SidebarRailLeaf({
  item,
  active,
}: {
  item: NavItem;
  active: boolean;
}) {
  const Icon = item.icon;
  return (
    <NavigationBadgeLink
      item={item}
      railLabel={item.label}
      render={(badge) => (
        <Link
          {...navItemLinkProps(item, active)}
          className={cn(
            "relative mb-0.5 flex size-7 items-center justify-center rounded-md transition-colors",
            active
              ? navCurrentClass
              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
          )}
        >
          <Icon
            className={cn("size-3.5", !active && navIconClass(item))}
            weight={active ? "bold" : "regular"}
          />
          {badge}
          <span className="sr-only">{item.label}</span>
        </Link>
      )}
    />
  );
}

const SidebarFullLeaf = memo(function SidebarFullLeaf({
  item,
  active,
  count,
  stale,
}: NavigationCount & { item: NavItem; active: boolean }) {
  const Icon = item.icon;
  return (
    <NavigationBadgeLink
      count={count}
      stale={stale}
      item={item}
      render={(badge) => (
        <Link
          {...navItemLinkProps(item, active)}
          className={cn(
            "flex h-7 min-w-0 items-center gap-[7px] rounded-well px-1.5 text-[13px]",
            active
              ? navCurrentClass
              : "text-foreground-secondary hover:bg-sidebar-accent hover:text-foreground-strong",
          )}
        >
          {item.domain ? (
            <IconTile
              size="xs"
              domain={item.domain}
              variant="solid"
              className="size-[18px] rounded-[5px] [&>svg]:size-[13px]"
            >
              <Icon weight="bold" />
            </IconTile>
          ) : (
            <Icon
              className={cn("size-3.5 shrink-0", !active && navIconClass(item))}
              weight={active ? "bold" : "regular"}
            />
          )}
          <span className="min-w-0 truncate">{item.label}</span>
          {badge}
        </Link>
      )}
    />
  );
});

type SidebarNavProps = {
  /** The labelled rail; otherwise the same links are icons. */
  expanded: boolean;
  current: NavItem | undefined;
  countFor: NavigationCountFor;
};

function SidebarRows({
  items,
  expanded,
  current,
  countFor,
}: SidebarNavProps & { items: readonly NavItem[] }) {
  return items.map((item) => (
    <li key={item.label}>
      {expanded ? (
        <SidebarFullLeaf
          {...countFor(item)}
          item={item}
          active={item === current}
        />
      ) : (
        <SidebarRailLeaf item={item} active={item === current} />
      )}
    </li>
  ));
}

export function SidebarShortcuts(props: SidebarNavProps) {
  const headingId = useId();
  return (
    <>
      <h2
        id={headingId}
        className={
          props.expanded
            ? "mt-[11px] flex h-[23px] items-center px-1.5 text-[11px] font-semibold tracking-[0.85px] text-muted-foreground uppercase"
            : "sr-only"
        }
      >
        Shortcuts
      </h2>
      {!props.expanded && (
        <div aria-hidden="true" className="my-1.5 border-t border-border" />
      )}
      <ul aria-labelledby={headingId}>
        <SidebarRows {...props} items={navShortcuts} />
      </ul>
    </>
  );
}

/** The desktop rail: five roots, then seven direct links. */
export function SidebarNav(props: SidebarNavProps) {
  return (
    <>
      <ul aria-label="Main">
        <SidebarRows {...props} items={navRoots} />
      </ul>
      <SidebarShortcuts {...props} />
    </>
  );
}

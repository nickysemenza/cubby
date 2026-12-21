import { Link, type LinkProps, useRouterState } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import { useSlidingIndicator } from "~/lib/hooks/use-sliding-indicator";
import type { Icon } from "~/ui/icon";

import { hubTabForPath, type Hub } from "./hubs";
import { StuckTabStatus, WorkTabStatus } from "./work-nav-status";

type RouteTab = {
  to: NonNullable<LinkProps["to"]>;
  label: string;
  icon: Icon;
  /** A count or problem glyph after the label, with its own screen-reader text. */
  adornment?: ReactNode;
};

/**
 * Sibling pages as pill-highlighted underline tabs. Each tab is a link to its
 * own URL, so the row is a `nav` with `aria-current`, not a tablist: it changes
 * the page rather than a panel, and keeps middle-click, copy-link and Back.
 */
function RouteTabs({
  label,
  tabs,
  current,
  pending,
}: {
  label: string;
  tabs: readonly RouteTab[];
  /** The selected tab's `to`: the location being shown or being loaded. */
  current: string | undefined;
  pending: boolean;
}) {
  const { containerRef, indicatorRef } = useSlidingIndicator<HTMLElement>(
    current,
    { scrollActiveIntoView: true },
  );
  return (
    <nav
      aria-label={label}
      ref={containerRef}
      className="relative flex min-w-0 [scrollbar-width:none] items-stretch gap-1 overflow-x-auto overscroll-x-contain"
    >
      {tabs.map((tab) => {
        const active = String(tab.to) === current;
        const TabIcon = tab.icon;
        return (
          <Link
            key={String(tab.to)}
            to={tab.to}
            preload="intent"
            preloadDelay={40}
            activeOptions={{ exact: true, includeSearch: false }}
            aria-current={active ? "page" : undefined}
            data-indicator-active={active ? "" : undefined}
            data-pending={active && pending ? "" : undefined}
            className={cn(
              "group/hub-tab flex h-9 shrink-0 items-center whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-md:h-11 md:h-full",
              active
                ? "text-foreground-strong"
                : "text-muted-foreground hover:text-foreground",
              "data-pending:opacity-70",
            )}
          >
            <span
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-sm font-medium transition-colors duration-(--brand-motion-fast) ease-cozy",
                active
                  ? "bg-fill-2 text-foreground-strong"
                  : "group-hover/hub-tab:bg-fill-1",
              )}
            >
              <TabIcon aria-hidden className="size-3.5 shrink-0" />
              {tab.label}
              {tab.adornment}
            </span>
          </Link>
        );
      })}
      <span
        ref={indicatorRef}
        aria-hidden="true"
        className="pointer-events-none absolute bottom-0 left-0 h-0.5 w-(--indicator-w) translate-x-(--indicator-x) rounded-full bg-primary data-armed:transition-[translate,width] data-armed:duration-(--brand-motion-standard) data-armed:ease-move"
      />
    </nav>
  );
}

function tabsFor(hub: Hub): RouteTab[] {
  return hub.tabs.map((tab) => ({
    to: tab.to,
    label: tab.label,
    icon: tab.icon,
    adornment:
      tab.to === "/work" ? (
        <WorkTabStatus />
      ) : tab.to === "/system/pipelines" ? (
        <StuckTabStatus />
      ) : undefined,
  }));
}

/**
 * The hub's name and its sibling pages, rendered once by the shell above the
 * route outlet so it stays mounted (indicator, focus, scroll) across tab
 * switches. It appears only on an exact tab path; records and create pages
 * under a hub keep their own header.
 */
export function HubRow() {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const pending = useRouterState({
    select: (state) => state.status === "pending",
  });
  const match = hubTabForPath(pathname);
  if (!match) return null;
  const { hub, tab } = match;
  return (
    <div
      data-hub-row={hub.id}
      className="flex min-w-0 items-stretch gap-4 border-b border-border bg-card px-2 md:min-h-(--app-sidebar-header-height) md:bg-sidebar md:px-4 print:hidden"
    >
      {/* Phones name the hub in the top bar. The page's own title stays its
          H1 (visually hidden), so the hub name is not a second heading. */}
      <p className="shrink-0 self-center text-xl/7 font-semibold text-foreground-strong max-md:hidden">
        {hub.label}
      </p>
      <RouteTabs
        key={hub.id}
        label={`${hub.label} pages`}
        tabs={tabsFor(hub)}
        current={String(tab.to)}
        pending={pending}
      />
    </div>
  );
}

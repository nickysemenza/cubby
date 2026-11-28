import { useRouterState } from "@tanstack/react-router";

import { RouteTabs, type RouteTab } from "~/ui/navigation/route-tabs";

import { hubTabForPath, type Hub } from "./hubs";
import { WorkTabStatus } from "./work-nav-status";

function tabsFor(hub: Hub): RouteTab[] {
  return hub.tabs.map((tab) => ({
    to: tab.to,
    label: tab.label,
    icon: tab.icon,
    adornment:
      tab.to === "/work" ? (
        <WorkTabStatus part="needsYou" />
      ) : tab.to === "/work/background" ? (
        <WorkTabStatus part="stuck" />
      ) : undefined,
  }));
}

/**
 * The hub's name and its sibling pages, rendered once by the shell above the
 * route outlet so it stays mounted (indicator, focus, scroll) across tab
 * switches. It appears only on an exact tab path; records and create pages
 * under a hub keep their own header.
 */
export function HubRow({ immersive }: { immersive: boolean }) {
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
      className={
        immersive
          ? "hidden border-b border-border bg-card px-4 md:flex md:min-w-0 md:items-stretch md:gap-4 print:hidden"
          : "flex min-w-0 items-stretch gap-4 border-b border-border bg-card px-2 md:px-4 print:hidden"
      }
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

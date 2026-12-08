import type { Icon } from "@phosphor-icons/react/lib";
import { Link, type LinkProps } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useLayoutEffect } from "react";

import { useSlidingIndicator } from "~/lib/hooks/use-sliding-indicator";

export type RouteTab = {
  to: NonNullable<LinkProps["to"]>;
  label: string;
  icon: Icon;
  /** A count or problem glyph after the label, with its own screen-reader text. */
  adornment?: ReactNode;
};

/**
 * Sibling pages as underline tabs. Each tab is a link to its own URL, so the
 * row is a `nav` with `aria-current`, not a tablist: it changes the page rather
 * than a panel, and keeps middle-click, copy-link and Back.
 */
export function RouteTabs({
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
  const { containerRef, indicatorRef } =
    useSlidingIndicator<HTMLElement>(current);
  useLayoutEffect(() => {
    containerRef.current
      ?.querySelector("[data-indicator-active]")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [containerRef, current]);
  return (
    <nav
      aria-label={label}
      ref={containerRef}
      className="relative flex min-w-0 [scrollbar-width:none] items-stretch gap-0.5 overflow-x-auto overscroll-x-contain"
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
              "flex h-9 shrink-0 items-center gap-1.5 rounded-sm px-2.5 text-sm font-medium whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset max-md:h-11",
              active
                ? "text-foreground-strong"
                : "text-muted-foreground hover:text-foreground",
              "data-pending:opacity-70",
            )}
          >
            <TabIcon aria-hidden className="size-3.5 shrink-0" />
            {tab.label}
            {tab.adornment}
          </Link>
        );
      })}
      <span
        ref={indicatorRef}
        aria-hidden="true"
        className="pointer-events-none absolute bottom-0 left-0 h-0.5 w-(--indicator-w) translate-x-(--indicator-x) bg-foreground data-armed:transition-[translate,width] data-armed:duration-(--brand-motion-standard) data-armed:ease-move"
      />
    </nav>
  );
}

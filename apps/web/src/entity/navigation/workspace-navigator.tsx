import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useEffect, useMemo, useRef, useState } from "react";

import { actionItems } from "~/entity/actions/action-items";
import { focusOnMount } from "~/lib/hooks/focus-on-mount";
import { IconTile } from "~/ui/domain/icon-tile";
import { SearchIcon } from "~/ui/icons/search.gen";
import { BackgroundRefreshStatus } from "~/ui/primitives/background-refresh-status";
import { Input } from "~/ui/primitives/input";
import { domainChipClass } from "~/ui/surfaces/domain-wayfinding";
import { Overlay } from "~/ui/surfaces/overlay";

import {
  hubPageLeaves,
  sidebarSections,
  settingsNavItem,
  type NavItem,
  navIconClass,
  navCurrentClass,
} from "./nav-items";
import {
  NavigationBadgeLink,
  useNavigationCounts,
  type NavigationCount,
} from "./navigation-count-badge";

type SearchItem = { item: NavItem; section: string; keywords: string[] };
const searchableItems: SearchItem[] = sidebarSections.flatMap((section) =>
  section.children
    .flatMap((item) =>
      item.hub
        ? [item, ...hubPageLeaves.filter((page) => page.hub === item.hub)]
        : [item],
    )
    .map((item) => ({
      item,
      section: section.label,
      keywords: [
        ...(item.aliases ?? []),
        ...actionItems
          .filter((action) => action.path === item.to)
          .flatMap((action) => action.keywords ?? []),
      ],
    })),
);
function filterWorkspaceDestinations(query: string): SearchItem[] {
  const needle = query.trim().toLocaleLowerCase();
  return needle
    ? searchableItems.filter(({ item, section, keywords }) =>
        `${item.label} ${section} ${keywords.join(" ")}`
          .toLocaleLowerCase()
          .includes(needle),
      )
    : [];
}
function NavigatorLink({
  count,
  stale,
  item,
  activeTo,
  section,
  onNavigate,
}: NavigationCount & {
  item: NavItem;
  activeTo: string | undefined;
  section?: string;
  onNavigate: () => void;
}) {
  const active = item.to === activeTo;
  const Icon = item.icon;
  return (
    <NavigationBadgeLink
      count={count}
      stale={stale}
      item={item}
      render={(badge) => (
        <Link
          to={item.to}
          onClick={onNavigate}
          className={cn(
            "flex min-h-11 items-center gap-2.5 rounded-well px-2.5 text-sm transition-colors",
            active
              ? navCurrentClass
              : "text-foreground-secondary hover:bg-sidebar-accent hover:text-foreground-strong",
          )}
          aria-current={active ? "page" : undefined}
        >
          {!active && item.domain ? (
            <IconTile
              size="xs"
              domain={item.domain}
              variant="solid"
              aria-hidden="true"
            >
              <Icon weight="bold" />
            </IconTile>
          ) : (
            <Icon
              className={cn("size-4 shrink-0", !active && navIconClass(item))}
              weight={active ? "bold" : "regular"}
              aria-hidden
            />
          )}
          <span className="min-w-0 flex-1 truncate">{item.label}</span>
          {badge}
          {section && (
            <span
              className={cn(
                "shrink-0 text-xs",
                !active && "text-muted-foreground",
              )}
            >
              {section}
            </span>
          )}
        </Link>
      )}
    />
  );
}
export function WorkspaceNavigator({
  open,
  onOpenChange,
  activeTo,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeTo: string | undefined;
}) {
  const countFor = useNavigationCounts();
  const [query, setQuery] = useState("");
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      returnFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    } else if (!open && wasOpenRef.current) {
      requestAnimationFrame(() => returnFocusRef.current?.focus());
    }
    wasOpenRef.current = open;
  }, [open]);

  useEffect(() => {
    if (open) setQuery("");
  }, [open]);
  const results = useMemo(() => filterWorkspaceDestinations(query), [query]);
  const close = () => onOpenChange(false);
  return (
    <Overlay
      placement="panel"
      open={open}
      onOpenChange={onOpenChange}
      title="More"
      bodyMode="form"
    >
      <div className="relative shrink-0 border-b border-border p-3">
        <SearchIcon className="absolute top-1/2 left-6 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={focusOnMount}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Find a destination…"
          aria-label="Find a workspace destination"
          className="pl-8"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))]">
        {query.trim() ? (
          <section aria-label="Destination search results">
            {results.length ? (
              results.map(({ item, section }) => (
                <NavigatorLink
                  {...countFor(item)}
                  key={item.to}
                  item={item}
                  section={section}
                  activeTo={activeTo}
                  onNavigate={close}
                />
              ))
            ) : (
              <p className="py-6 text-center text-sm text-muted-foreground">
                No destination matched “{query.trim()}”.
              </p>
            )}
          </section>
        ) : (
          sidebarSections.map((section) => (
            <section
              key={section.id}
              aria-label={section.label || "Home and work"}
              className="mt-2.5"
            >
              {section.label && (
                <h3 className="flex h-6 items-center gap-1.5 px-2.5 text-2xs font-semibold tracking-[0.06em] text-muted-foreground uppercase">
                  {section.domain && (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        domainChipClass(section.domain),
                      )}
                    />
                  )}
                  {section.label}
                </h3>
              )}
              {section.children.map((item) => (
                <NavigatorLink
                  {...countFor(item)}
                  key={item.to}
                  item={item}
                  activeTo={activeTo}
                  onNavigate={close}
                />
              ))}
            </section>
          ))
        )}
        <div className="mt-3 flex items-center border-t border-border pt-1">
          <div className="min-w-0 flex-1">
            <NavigatorLink
              item={settingsNavItem}
              activeTo={activeTo}
              onNavigate={close}
            />
          </div>
          <BackgroundRefreshStatus />
        </div>
      </div>
    </Overlay>
  );
}

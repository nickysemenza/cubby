import { createLink } from "@tanstack/react-router";
import { cn } from "cn";
import { type ComponentPropsWithRef, memo } from "react";

import { IconTile } from "~/ui/domain/icon-tile";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";

import {
  type NavItem,
  type NavSection,
  navCurrentClass,
  navIconClass,
  navItemLinkProps,
  navSections,
} from "./nav-items";
import {
  NavigationBadgeLink,
  type NavigationCount,
  type NavigationCountFor,
} from "./navigation-count-badge";

/**
 * Link marks every page above the current one, and both of two rows that open
 * the same page (Plan and Calendar). The sidebar marks one row, so it decides.
 */
const SidebarLink = createLink(function SidebarAnchor({
  current,
  children,
  ...props
}: ComponentPropsWithRef<"a"> & { current: boolean }) {
  return (
    <a {...props} aria-current={current ? "page" : undefined}>
      {children}
    </a>
  );
});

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
        <SidebarLink
          {...navItemLinkProps(item, active)}
          current={active}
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
        </SidebarLink>
      )}
    />
  );
}

const SidebarFullLeaf = memo(function SidebarFullLeaf({
  item,
  active,
  count,
  stale,
  heading = false,
}: NavigationCount & {
  item: NavItem;
  active: boolean;
  /** A root, titling its section. */
  heading?: boolean;
}) {
  const Icon = item.icon;
  return (
    <NavigationBadgeLink
      count={count}
      stale={stale}
      item={item}
      render={(badge) => (
        <SidebarLink
          {...navItemLinkProps(item, active)}
          current={active}
          className={cn(
            "flex min-h-7 min-w-0 items-center gap-[7px] rounded-well px-1.5 py-1 text-[13px] leading-5",
            active
              ? navCurrentClass
              : heading
                ? "font-semibold text-foreground-strong hover:bg-sidebar-accent"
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
              // Centred on the tiles below, so every label lines up.
              className={cn(
                "mx-0.5 size-3.5 shrink-0",
                !active && navIconClass(item),
              )}
              weight={active ? "bold" : "regular"}
            />
          )}
          <span className="min-w-0 wrap-anywhere" title={item.label}>
            {item.label}
          </span>
          {badge}
          {heading && item.to === "/records" && (
            <>
              {/* Keeps the link's name two words, "Records All". */}{" "}
              <span className="ml-auto flex shrink-0 items-center gap-0.5 text-xs font-normal opacity-80">
                All
                <ChevronRightIcon aria-hidden className="size-3" />
              </span>
            </>
          )}
        </SidebarLink>
      )}
    />
  );
});

type SidebarNavProps = {
  /** The labelled sidebar; otherwise the same links are icons. */
  expanded: boolean;
  current: NavItem | undefined;
  countFor: NavigationCountFor;
};

function SidebarSection({
  section: { root, visible, more },
  expanded,
  current,
  countFor,
}: SidebarNavProps & { section: NavSection }) {
  const open =
    current === root ||
    (current !== undefined &&
      (visible.includes(current) || more.includes(current)));
  // Icons without names stay few: only the open section's main links.
  const links = expanded
    ? open
      ? [...visible, ...more]
      : visible
    : open
      ? visible
      : [];
  // A page the icon rail leaves out is marked on its root.
  const rootActive =
    open && (current === root || !links.some((link) => link === current));
  return (
    <li
      className={
        expanded
          ? "not-first:mt-1.5"
          : links.length > 0
            ? "mb-1 border-b border-border pb-1"
            : undefined
      }
    >
      {expanded ? (
        <SidebarFullLeaf item={root} active={rootActive} heading />
      ) : (
        <SidebarRailLeaf item={root} active={rootActive} />
      )}
      {links.length > 0 && (
        <ul aria-label={`${root.label} pages`}>
          {links.map((item) => (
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
          ))}
        </ul>
      )}
    </li>
  );
}

/**
 * The desktop sidebar: five roots as clickable section titles over their main
 * links. The section holding the current page also lists the rest of its pages.
 */
export function SidebarNav({
  sections = navSections,
  ...props
}: SidebarNavProps & { sections?: readonly NavSection[] }) {
  return (
    <ul aria-label="Main">
      {sections.map((section) => (
        <SidebarSection key={section.root.root} {...props} section={section} />
      ))}
    </ul>
  );
}

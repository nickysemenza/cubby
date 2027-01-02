import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import type { WayfindingDomain } from "@cubby/schemas/entity-summary";
import {
  type CatalogueDestination,
  NAV_CONTEXT,
  NAV_ROOTS,
  NAV_VISIBLE,
  type NavRootId,
  navDestination,
  SIDEBAR_SECTIONS,
} from "@cubby/schemas/sidebar-manifest";
import { type LinkProps, useLocation } from "@tanstack/react-router";

import { entityIdentity } from "~/entity/entity-identity";
import {
  HUBS,
  type Hub,
  hubTabForPath,
  pageForSearch,
} from "~/entity/navigation/hubs";
import { navIcons } from "~/entity/navigation/nav-icons";
import type { Icon } from "~/ui/icon";
import { DocsIcon } from "~/ui/icons/docs.gen";
import { SettingsIcon } from "~/ui/icons/settings.gen";
import { TodayIcon } from "~/ui/icons/today.gen";
import {
  domainForEntity,
  domainForRoute,
  domainIconClass,
} from "~/ui/surfaces/domain-wayfinding";

export type NavItem = {
  to: NonNullable<LinkProps["to"]>;
  /** Search the destination opens with (Garden year's plan mode). */
  search?: Readonly<Record<string, string>>;
  entity?: BrowserRoutedEntity;
  label: string;
  icon: Icon;
  domain?: WayfindingDomain | null;
  /** The root that owns it; absent for Settings and System tools. */
  root?: NavRootId;
  /** Other names search matches. */
  aliases?: readonly string[];
};
/** A list in the Records chooser, with the actions that belong to it. */
type RecordList = { item: NavItem; actions: NavItem[] };
type RecordTopic = {
  id: string;
  label: string;
  domain: WayfindingDomain | null;
  lists: RecordList[];
};

function destinationItem(
  { route, label, search, entity, icon, root, aliases }: CatalogueDestination,
  domain: WayfindingDomain | null,
): NavItem {
  const to = route === "/system" ? "/system/background" : route;
  const resolvedSearch =
    search ??
    (route === "/system/background" || route === "/system"
      ? { view: "providers" }
      : undefined);
  return {
    to,
    label,
    domain,
    icon: entity ? entityIdentity[entity].icon : navIcons[icon],
    ...(resolvedSearch ? { search: resolvedSearch } : {}),
    ...(entity ? { entity } : {}),
    ...(root ? { root } : {}),
    ...(aliases ? { aliases } : {}),
  };
}

const catalogue = SIDEBAR_SECTIONS.flatMap((section) =>
  section.destinations.map((destination: CatalogueDestination) => ({
    destination,
    item: destinationItem(destination, section.domain),
  })),
);
const itemFor = (id: string): NavItem => {
  const found = catalogue.find(({ destination }) => destination.id === id);
  if (!found) throw new Error(`No navigation destination ${id}`);
  return found.item;
};

/** The five main destinations, on the desktop rail and the phone tab bar. */
export const navRoots: (NavItem & { root: NavRootId })[] = NAV_ROOTS.map(
  ({ id, label, icon, opens }) => ({
    to: navDestination(opens).route,
    label,
    icon: navIcons[icon],
    domain: null,
    root: id,
  }),
);
/** The Records chooser: every record list by topic. */
export const recordTopics: RecordTopic[] = SIDEBAR_SECTIONS.map((section) => {
  const destinations: readonly CatalogueDestination[] = section.destinations;
  const rows = destinations.filter(
    ({ id, root }) => root === "records" && id !== "records",
  );
  return {
    id: section.id,
    label: section.label,
    domain: section.domain,
    lists: rows
      .filter((row) => !row.actionOf)
      .map((row) => ({
        item: itemFor(row.id),
        actions: rows
          .filter((action) => action.actionOf === row.id)
          .map((action) => itemFor(action.id)),
      })),
  };
}).filter((topic) => topic.lists.length > 0);

export const settingsNavItem: NavItem = {
  to: "/settings/account",
  label: "Settings",
  icon: SettingsIcon,
};

function segmentMatches(pathname: string, prefix: string) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** The leaf whose path is the longest segment prefix of the pathname. */
function longestPrefix(
  leaves: readonly NavItem[],
  pathname: string,
): NavItem | undefined {
  let best: NavItem | undefined;
  for (const leaf of leaves)
    if (
      segmentMatches(pathname, String(leaf.to)) &&
      (!best || String(leaf.to).length > String(best.to).length)
    )
      best = leaf;
  return best;
}

const catalogueItems = catalogue.map(({ item }) => item);
const cataloguePaths = new Set(catalogueItems.map((item) => item.to));

/**
 * Every page search can find: the catalogue, then the hub pages it leaves out.
 * A hub page belongs to the destination above it, so Project matrix is Plan's.
 */
export const completeNavLeaves: NavItem[] = [
  ...catalogueItems,
  ...HUBS.flatMap((hub) =>
    hub.tabs
      .filter((tab) => !cataloguePaths.has(tab.to))
      .map((tab): NavItem => {
        const above = longestPrefix(catalogueItems, String(tab.to));
        return {
          to: tab.to,
          label: tab.name,
          icon: tab.icon,
          domain: above?.domain ?? null,
          ...(above?.root ? { root: above.root } : {}),
          ...(tab.entity ? { entity: tab.entity } : {}),
          ...(tab.aliases ? { aliases: tab.aliases } : {}),
        };
      }),
  ),
];

export type NavSection = {
  root: NavItem & { root: NavRootId };
  /** Always listed, so they never move. */
  visible: readonly NavItem[];
  /** Listed after them while the section holds the current page. */
  more: readonly NavItem[];
};

/**
 * The desktop sidebar: each root over its links. A root's own web-only pages
 * (Work's Changes) come from its hub, not the manifest.
 */
export const navSections: NavSection[] = navRoots.map((root) => {
  const own = new Set(
    HUBS.find((hub) => hub.id === root.root)
      ?.tabs.map((tab) => tab.to)
      .filter((to) => !cataloguePaths.has(to)),
  );
  const visible = NAV_VISIBLE[root.root];
  return {
    root,
    visible: visible.map(itemFor),
    more: [
      ...completeNavLeaves.filter((leaf) => own.has(leaf.to)),
      ...NAV_CONTEXT[root.root]
        .filter((id) => !visible.includes(id))
        .map(itemFor),
    ],
  };
});

/** The page a path belongs to: a planting record's is Plantings. */
export const navLeafForPath = (pathname: string): NavItem | undefined =>
  longestPrefix(completeNavLeaves, pathname);

export const navRootForPath = (pathname: string): NavRootId | undefined =>
  navLeafForPath(pathname)?.root;

const sectionForPath = (pathname: string): NavSection | undefined => {
  const root = navRootForPath(pathname);
  return navSections.find((section) => section.root.root === root);
};

/**
 * The one current sidebar row: the link that owns the page, otherwise its
 * root. Only the page's own section counts, so it always matches the phone tab.
 */
export function currentSidebarItem(
  pathname: string,
  search: Readonly<Record<string, unknown>> = {},
): NavItem | undefined {
  if (segmentMatches(pathname, "/settings")) return settingsNavItem;
  const section = sectionForPath(pathname);
  if (!section) return undefined;
  const links = [...section.visible, ...section.more];
  const owner = longestPrefix(links, pathname);
  if (!owner) return section.root;
  return pageForSearch(
    links.filter((link) => link.to === owner.to),
    search,
  );
}

/** Reactive {@link currentSidebarItem} for the current location. */
export function useCurrentSidebarItem(): NavItem | undefined {
  return useLocation({
    select: ({ pathname, search }) => currentSidebarItem(pathname, search),
  });
}

/**
 * Whether the page's hub shows its tab row. `unlabelled` hubs show it only
 * where the sidebar is not spelled out (phones, narrow and collapsed desktop):
 * the full sidebar already lists every one of their tabs.
 */
type HubRowVisibility = "always" | "unlabelled" | "never";

function listsEveryTab({ root, visible, more }: NavSection, hub: Hub) {
  const items = [root, ...visible, ...more];
  return hub.tabs.every((tab) => {
    const search = Object.entries(tab.search ?? {});
    return items.some(
      (item) =>
        item.to === tab.to &&
        Object.keys(item.search ?? {}).length === search.length &&
        search.every(([key, value]) => item.search?.[key] === value),
    );
  });
}

export function hubRowVisibility(pathname: string): HubRowVisibility {
  const hub = hubTabForPath(pathname)?.hub;
  if (!hub) return "never";
  const section = sectionForPath(pathname);
  return section && listsEveryTab(section, hub) ? "unlabelled" : "always";
}

export function useHubRowVisibility(): HubRowVisibility {
  return useLocation({
    select: (location) => hubRowVisibility(location.pathname),
  });
}

export function navIconClass(node: NavItem): string {
  const domain =
    node.domain !== undefined
      ? node.domain
      : node.entity
        ? domainForEntity(node.entity)
        : domainForRoute(node.to);
  return domainIconClass(domain) || "text-muted-foreground";
}
/**
 * The current destination in the rail: a solid primary row. Drop
 * `navIconClass` on that row so the icon, label and count all take
 * `primary-foreground`; a domain hue on the fill falls below contrast. Hover
 * keeps the fill, so the you-are-here cue never flickers.
 */
export const navCurrentClass =
  "bg-primary font-semibold text-primary-foreground hover:bg-primary hover:text-primary-foreground";
export function navItemLinkProps(item: NavItem, active: boolean) {
  return {
    // Widened: a typed route would demand its own search type for `search`.
    to: String(item.to),
    ...(item.search ? { search: item.search } : {}),
    preload: "intent" as const,
    preloadDelay: 40,
    "aria-current": active ? ("page" as const) : undefined,
  };
}
export const publicNavItems: NavItem[] = [
  { to: "/", label: "Today", icon: TodayIcon },
  { to: "/docs", label: "Docs", icon: DocsIcon },
];
/** The catalogue topic that lists an entity, for records outside every domain. */
export function entityTopicLabel(
  entity: BrowserRoutedEntity,
): string | undefined {
  return SIDEBAR_SECTIONS.find((section) =>
    section.destinations.some(
      (destination: CatalogueDestination) => destination.entity === entity,
    ),
  )?.label;
}

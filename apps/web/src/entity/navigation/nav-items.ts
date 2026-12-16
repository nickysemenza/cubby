import {
  WAYFINDING_DOMAINS,
  WAYFINDING_DOMAIN_PRESENTATION,
} from "@cubby/schemas/entity-definitions/definition-constants";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import type { WayfindingDomain } from "@cubby/schemas/entity-summary";
import { SIDEBAR_SECTIONS } from "@cubby/schemas/sidebar-manifest";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { mapRecord } from "@cubby/schemas/values/record";
import { type LinkProps, useLocation } from "@tanstack/react-router";
import { uniq } from "es-toolkit";

import { entityIdentity } from "~/entity/entity-identity";
import {
  HUBS,
  type Hub,
  hubForPath,
  hubForRoute,
} from "~/entity/navigation/hubs";
import type { Icon } from "~/ui/icon";
import { ActivityIcon } from "~/ui/icons/activity.gen";
import { CalendarIcon } from "~/ui/icons/calendar.gen";
import { CookIcon } from "~/ui/icons/cook.gen";
import { DocsIcon } from "~/ui/icons/docs.gen";
import { FinanceIcon } from "~/ui/icons/finance.gen";
import { GardenIcon } from "~/ui/icons/garden.gen";
import { GraphIcon } from "~/ui/icons/graph.gen";
import { HouseIcon } from "~/ui/icons/house.gen";
import { InsightsIcon } from "~/ui/icons/insights.gen";
import { LabelsIcon } from "~/ui/icons/labels.gen";
import { LayoutIcon } from "~/ui/icons/layout.gen";
import { PantryIcon } from "~/ui/icons/pantry.gen";
import { PlanIcon } from "~/ui/icons/plan.gen";
import { PurchasesIcon } from "~/ui/icons/purchases.gen";
import { RecordsIcon } from "~/ui/icons/records.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { SettingsIcon } from "~/ui/icons/settings.gen";
import { SystemIcon } from "~/ui/icons/system.gen";
import { TodayIcon } from "~/ui/icons/today.gen";
import {
  domainForEntity,
  domainForRoute,
  domainIconClass,
} from "~/ui/surfaces/domain-wayfinding";

export type NavItem = {
  to: LinkProps["to"];
  entity?: BrowserRoutedEntity;
  label: string;
  icon: Icon;
  domain?: WayfindingDomain | null;
  /** Set on a hub's sidebar row and its other pages. */
  hub?: string;
  /** Other names search matches, such as a hub row's first page (Finance: Expenses). */
  aliases?: readonly string[];
};
export type NavGroup = {
  id: string;
  label: string;
  icon: Icon;
  children: NavItem[];
  domain: WayfindingDomain | null;
  defaultFolded: boolean;
  to?: LinkProps["to"];
};

/**
 * Components for the icon names the sidebar manifest and wayfinding domains
 * declare. Hub rows draw their tabs' icons and entities bring their own, so
 * only names a sidebar row can reach directly are listed.
 */
const navIcons: Partial<Record<CrossPlatformIconName, Icon>> = {
  today: TodayIcon,
  calendar: CalendarIcon,
  labels: LabelsIcon,
  graph: GraphIcon,
  plan: PlanIcon,
  cook: CookIcon,
  pantry: PantryIcon,
  garden: GardenIcon,
  house: HouseIcon,
  purchases: PurchasesIcon,
  finance: FinanceIcon,
  records: RecordsIcon,
  system: SystemIcon,
};
const navIcon = (name: CrossPlatformIconName): Icon =>
  navIcons[name] ?? LayoutIcon;
const sectionIconNames: Record<
  (typeof SIDEBAR_SECTIONS)[number]["id"],
  CrossPlatformIconName
> = {
  top: "today",
  ...mapRecord(
    WAYFINDING_DOMAINS,
    (domain) => WAYFINDING_DOMAIN_PRESENTATION[domain].icon,
  ),
  records: "records",
  system: "system",
};

function hubRow(hub: Hub, domain: WayfindingDomain | null): NavItem {
  const [first] = hub.tabs;
  return {
    to: first.to,
    label: hub.label,
    icon: first.icon,
    domain,
    hub: hub.id,
    ...(first.name !== hub.label ? { aliases: [first.name] } : {}),
    ...(first.entity ? { entity: first.entity } : {}),
  };
}

function destinationItem(
  destination: (typeof SIDEBAR_SECTIONS)[number]["destinations"][number],
  domain: WayfindingDomain | null,
): NavItem {
  return {
    to: destination.route,
    label: destination.label,
    domain,
    ...("entity" in destination
      ? {
          entity: destination.entity,
          icon: entityIdentity[destination.entity].icon,
        }
      : { icon: navIcon(destination.icon) }),
  };
}

/**
 * Web adds glyph components and collapses each hub's destinations into one row
 * at its first member's position, even across sections; ordering, labels, membership and defaults
 * stay shared with native, which keeps every destination. Native-only rows stay
 * off the web sidebar but remain search destinations.
 */
const seenHubs = new Set<string>();
export const sidebarSections: NavGroup[] = SIDEBAR_SECTIONS.map((section) => {
  const children: NavItem[] = [];
  for (const destination of section.destinations) {
    if ("nativeOnly" in destination) continue;
    const hub = hubForRoute(destination.route);
    if (hub) {
      if (!seenHubs.has(hub.id)) children.push(hubRow(hub, section.domain));
      seenHubs.add(hub.id);
      continue;
    }
    children.push(destinationItem(destination, section.domain));
  }
  if (section.id === "top")
    children.push({
      to: "/explore",
      label: "Explore",
      icon: InsightsIcon,
      domain: null,
      aliases: ["Plot", "Charts", "Analytics", "Compare"],
    });
  if (section.id === "plan")
    children.push({
      to: "/health",
      label: "Health",
      icon: ActivityIcon,
      domain: section.domain,
      aliases: ["Apple Health", "Measurements", "Nutrition trends", "Sleep"],
    });
  return {
    id: section.id,
    label: section.label,
    domain: section.domain,
    defaultFolded: section.defaultFolded,
    icon: navIcon(sectionIconNames[section.id]),
    children,
  };
});
export const navGroups = sidebarSections.filter(
  (section) => section.id !== "top",
);
export const topNavItems = sidebarSections
  .filter((section) => section.id === "top")
  .flatMap((section) => section.children);
const todayNavItem: NavItem = { to: "/", label: "Today", icon: TodayIcon };
export const settingsNavItem: NavItem = {
  to: "/settings/account",
  label: "Settings",
  icon: SettingsIcon,
  hub: "settings",
};
/** Hub pages beyond each hub's first tab, so search still finds every page. */
export const hubPageLeaves: NavItem[] = HUBS.flatMap((hub) => {
  const domain =
    sidebarSections.find((section) =>
      section.children.some((item) => item.hub === hub.id),
    )?.domain ?? null;
  return hub.tabs.slice(1).map((tab): NavItem => ({
    to: tab.to,
    label: tab.name,
    icon: tab.icon,
    domain,
    hub: hub.id,
    ...(tab.entity ? { entity: tab.entity } : {}),
    ...(tab.aliases ? { aliases: tab.aliases } : {}),
  }));
});
/** Rows native keeps and the web reaches from System, record links and search. */
const offSidebarLeaves: NavItem[] = SIDEBAR_SECTIONS.flatMap((section) =>
  section.destinations
    .filter((destination) => "nativeOnly" in destination)
    .map((destination) => destinationItem(destination, section.domain)),
);
export const completeNavLeaves = [
  ...sidebarSections.flatMap((section) => section.children),
  ...hubPageLeaves,
  ...offSidebarLeaves,
  settingsNavItem,
];
export function navIconClass(node: NavItem | NavGroup): string {
  const domain =
    node.domain !== undefined
      ? node.domain
      : "children" in node
        ? null
        : node.entity
          ? domainForEntity(node.entity)
          : domainForRoute(node.to ?? "/");
  return domainIconClass(domain) || "text-muted-foreground";
}
/**
 * The current destination in the rail, its flyouts and the More navigator: a
 * solid primary row. Drop `navIconClass` on that row so the icon, label and
 * count all take `primary-foreground`; a domain hue on the fill falls below
 * contrast. Hover keeps the fill, so the you-are-here cue never flickers.
 * Inactive rows keep their domain-hued icon as the wayfinding cue.
 */
export const navCurrentClass =
  "bg-primary font-semibold text-primary-foreground hover:bg-primary hover:text-primary-foreground";
export function navItemLinkProps(item: NavItem, active: boolean) {
  return {
    to: item.to,
    preload: "intent" as const,
    preloadDelay: 40,
    "aria-current": active ? ("page" as const) : undefined,
  };
}
export const bottomNavItems: NavItem[] = [
  { to: "/", label: "Today", icon: TodayIcon },
  {
    to: "/inventory",
    entity: "inventory",
    label: "Inventory",
    icon: entityIdentity.inventory.icon,
  },
  { to: "/search", label: "Search", icon: SearchIcon },
];
export const publicNavItems: NavItem[] = [
  todayNavItem,
  { to: "/docs", label: "Docs", icon: DocsIcon },
];
export function getEntityNavGroup(
  entity: BrowserRoutedEntity,
): NavGroup | undefined {
  const hub = HUBS.find((entry) =>
    entry.tabs.some((tab) => tab.entity === entity),
  );
  return sidebarSections.find((section) =>
    section.children.some(
      (item) => item.entity === entity || (hub && item.hub === hub.id),
    ),
  );
}
/** Every reachable nav target, deduped — the universe active matching resolves over. */
const allTargets: string[] = uniq(
  [...completeNavLeaves, ...bottomNavItems, ...publicNavItems].map((leaf) =>
    String(leaf.to),
  ),
);

/**
 * A path a hub owns activates the hub's row, whichever tab or record it shows.
 * Otherwise the active target is the longest *segment* prefix of the pathname. The
 * `to === path || path.startsWith(`${to}/`)` test makes `/` exact for free
 * (`"/" + "/"` never prefixes a subpath), so no per-leaf match logic is needed.
 * Returns the matching `to`; consumers compare their own `to` against it.
 */
export function findActiveTo(pathname: string): string | undefined {
  const hub = hubForPath(pathname);
  if (hub) return String(hub.tabs[0].to);
  let best: string | undefined;
  for (const to of allTargets) {
    if (
      (pathname === to || pathname.startsWith(`${to}/`)) &&
      (best === undefined || to.length > best.length)
    ) {
      best = to;
    }
  }
  return best;
}

/** Reactive {@link findActiveTo} keyed on the current pathname. */
export function useActiveTo(): string | undefined {
  return useLocation({ select: (location) => findActiveTo(location.pathname) });
}

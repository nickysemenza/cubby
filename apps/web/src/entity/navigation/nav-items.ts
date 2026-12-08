import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import type { WayfindingDomain } from "@cubby/schemas/entity-summary";
import { SIDEBAR_SECTIONS } from "@cubby/schemas/sidebar-manifest";
import { CalendarBlankIcon } from "@phosphor-icons/react/dist/csr/CalendarBlank";
import { ChefHatIcon } from "@phosphor-icons/react/dist/csr/ChefHat";
import { CreditCardIcon } from "@phosphor-icons/react/dist/csr/CreditCard";
import { DatabaseIcon } from "@phosphor-icons/react/dist/csr/Database";
import { FileTextIcon } from "@phosphor-icons/react/dist/csr/FileText";
import { GaugeIcon } from "@phosphor-icons/react/dist/csr/Gauge";
import { GearIcon } from "@phosphor-icons/react/dist/csr/Gear";
import { LayoutIcon } from "@phosphor-icons/react/dist/csr/Layout";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { NetworkIcon } from "@phosphor-icons/react/dist/csr/Network";
import { PlantIcon } from "@phosphor-icons/react/dist/csr/Plant";
import { QrCodeIcon } from "@phosphor-icons/react/dist/csr/QrCode";
import { ShoppingBagIcon } from "@phosphor-icons/react/dist/csr/ShoppingBag";
import { SunHorizonIcon } from "@phosphor-icons/react/dist/csr/SunHorizon";
import { WarehouseIcon } from "@phosphor-icons/react/dist/csr/Warehouse";
import { WrenchIcon } from "@phosphor-icons/react/dist/csr/Wrench";
import type { Icon } from "@phosphor-icons/react/lib";
import { type LinkProps, useLocation } from "@tanstack/react-router";
import { uniq } from "es-toolkit";

import { entityIdentity } from "~/entity/entity-identity";
import {
  HUBS,
  type Hub,
  hubForPath,
  hubForRoute,
} from "~/entity/navigation/hubs";
import {
  domainForEntity,
  domainForRoute,
  domainIconClass,
  domainSurfaceClass,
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

/** Glyphs for specialist routes outside any hub; entities bring their own. */
const routeIcons = new Map<string, Icon>([
  ["/", SunHorizonIcon],
  ["/calendar", CalendarBlankIcon],
  ["/labels", QrCodeIcon],
  ["/graph", NetworkIcon],
]);
const sectionIcons = {
  top: SunHorizonIcon,
  plan: CalendarBlankIcon,
  cook: ChefHatIcon,
  pantry: WarehouseIcon,
  garden: PlantIcon,
  house: WrenchIcon,
  purchases: ShoppingBagIcon,
  finance: CreditCardIcon,
  records: DatabaseIcon,
  system: GaugeIcon,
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
          icon: entityIdentity[destination.entity].phosphorIcon,
        }
      : {
          icon: routeIcons.get(destination.route) ?? LayoutIcon,
        }),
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
  return {
    id: section.id,
    label: section.label,
    domain: section.domain,
    defaultFolded: section.defaultFolded,
    icon: sectionIcons[section.id],
    children,
  };
});
export const navGroups = sidebarSections.filter(
  (section) => section.id !== "top",
);
export const topNavItems = sidebarSections
  .filter((section) => section.id === "top")
  .flatMap((section) => section.children);
const todayNavItem: NavItem = { to: "/", label: "Today", icon: SunHorizonIcon };
export const settingsNavItem: NavItem = {
  to: "/settings",
  label: "Settings",
  icon: GearIcon,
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
/** Current rows use the section hue, including entity destinations filed outside their identity domain. */
export function navActiveClass(node: NavItem | NavGroup): string {
  return domainSurfaceClass(node.domain);
}
export function navItemLinkProps(item: NavItem, active: boolean) {
  return {
    to: item.to,
    preload: "intent" as const,
    preloadDelay: 40,
    "aria-current": active ? ("page" as const) : undefined,
  };
}
export const bottomNavItems: NavItem[] = [
  { to: "/", label: "Today", icon: SunHorizonIcon },
  {
    to: "/inventory",
    entity: "inventory",
    label: "Inventory",
    icon: entityIdentity.inventory.phosphorIcon,
  },
  { to: "/search", label: "Search", icon: MagnifyingGlassIcon },
];
export const publicNavItems: NavItem[] = [
  todayNavItem,
  { to: "/docs", label: "Docs", icon: FileTextIcon },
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

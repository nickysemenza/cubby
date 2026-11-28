import { capitalize } from "@cubby/shared";
import type { LinkProps } from "@tanstack/react-router";

import { entities } from "~/entity/entities";

import { hubTabForPath, owningHubTab } from "./hubs";
import { completeNavLeaves, findActiveTo } from "./nav-items";

type MobileTabId = "today" | "inventory" | "search" | "more";
type MobilePresentation = "standard" | "immersive";

export interface MobileRouteDescriptor {
  label: string;
  parentTo: LinkProps["to"] | null;
  tab: MobileTabId;
  presentation: MobilePresentation;
}

const INVENTORY_PREFIXES = ["/inventory", "/products", "/locations"] as const;

const IMMERSIVE_PREFIXES = ["/inventory/pantry-view"] as const;

function segmentMatches(pathname: string, prefix: string) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function titleFromPath(pathname: string) {
  const segment = pathname.split("/").filter(Boolean)[0];
  if (!segment) return "Cubby";
  return segment.split("-").map(capitalize).join(" ");
}

function labelForPath(pathname: string) {
  if (segmentMatches(pathname, "/account")) return "Account";
  // A hub's tabs share its name; its records name their owning tab.
  const hubTab = hubTabForPath(pathname);
  if (hubTab) return hubTab.hub.label;
  const owner = owningHubTab(pathname);
  if (owner) return owner.name;
  const activeTo = findActiveTo(pathname);
  const item = completeNavLeaves.find((entry) => entry.to === activeTo);
  return item?.entity
    ? entities[item.entity].pluralLabel
    : (item?.label ?? titleFromPath(pathname));
}

function parentForPath(pathname: string): LinkProps["to"] | null {
  if (pathname === "/") return null;
  if (segmentMatches(pathname, "/account")) return "/settings";
  if (hubTabForPath(pathname)) return "/";
  const owner = owningHubTab(pathname);
  if (owner) return owner.to;

  const activeTo = findActiveTo(pathname);
  const activeItem = completeNavLeaves.find((item) => item.to === activeTo);
  if (activeItem && pathname !== activeTo) return activeItem.to;
  return "/";
}

/**
 * Resolve phone chrome from URL semantics instead of component ancestry. Every
 * authenticated route receives a descriptor, including direct deep links and
 * utility routes that are intentionally grouped under More.
 */
export function resolveMobileRoute(pathname: string): MobileRouteDescriptor {
  const inventoryOwned = INVENTORY_PREFIXES.some((prefix) =>
    segmentMatches(pathname, prefix),
  );
  const presentation = IMMERSIVE_PREFIXES.some((prefix) =>
    segmentMatches(pathname, prefix),
  )
    ? "immersive"
    : "standard";

  if (pathname === "/") {
    return {
      label: "Today",
      parentTo: null,
      tab: "today",
      presentation,
    };
  }
  if (segmentMatches(pathname, "/search")) {
    return { label: "Search", parentTo: "/", tab: "search", presentation };
  }
  return {
    label: labelForPath(pathname),
    parentTo: parentForPath(pathname),
    tab: inventoryOwned ? "inventory" : "more",
    presentation,
  };
}

export const mobileInventoryPrefixesForTest = INVENTORY_PREFIXES;

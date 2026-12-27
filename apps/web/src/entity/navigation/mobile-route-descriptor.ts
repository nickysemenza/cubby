import type { NavRootId } from "@cubby/schemas/sidebar-manifest";
import { capitalize } from "@cubby/schemas/values/text-case";
import type { LinkProps } from "@tanstack/react-router";

import { entityIdentity } from "~/entity/entity-identity";

import { hubTabForPath } from "./hubs";
import { navLeafForPath, navRootForPath, navRoots } from "./nav-items";

export interface MobileRouteDescriptor {
  label: string;
  /** Null on a root, which the tab bar already reaches. */
  parentTo: LinkProps["to"] | null;
  /** The highlighted tab; none on Search, Settings and System tools. */
  root: NavRootId | undefined;
}

function titleFromPath(pathname: string) {
  const segment = pathname.split("/").filter(Boolean)[0];
  if (!segment) return "Cubby";
  return segment.split("-").map(capitalize).join(" ");
}

/**
 * Resolve phone chrome from URL semantics instead of component ancestry. Every
 * authenticated route receives a descriptor, including direct deep links and
 * utility routes no root owns.
 */
export function resolveMobileRoute(pathname: string): MobileRouteDescriptor {
  const root = navRootForPath(pathname);
  const rootItem = navRoots.find((item) => item.root === root);
  if (rootItem && pathname === rootItem.to)
    return { label: rootItem.label, parentTo: null, root };

  const rootTo = rootItem?.to ?? "/";
  // A hub's tabs share its name; its records name their owning tab.
  const hubTab = hubTabForPath(pathname);
  if (hubTab) return { label: hubTab.hub.label, parentTo: rootTo, root };

  const leaf = navLeafForPath(pathname);
  if (!leaf) return { label: titleFromPath(pathname), parentTo: "/", root };
  return {
    label: leaf.entity ? entityIdentity[leaf.entity].pluralLabel : leaf.label,
    parentTo: pathname === leaf.to ? rootTo : leaf.to,
    root,
  };
}

import type { Entity } from "@cubby/schemas/entity";
import {
  WAYFINDING_DOMAINS,
  type WayfindingDomain,
  WAYFINDING_DOMAIN_PRESENTATION,
} from "@cubby/schemas/entity-definitions/definition-constants";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { SIDEBAR_SECTIONS } from "@cubby/schemas/sidebar-manifest";
import { mapRecord } from "@cubby/schemas/values/record";

/** Inactive navigation icons use their domain color. */
const DOMAIN_ICON_CLASSES = {
  cook: "text-(--brand-domain-cook)",
  pantry: "text-(--brand-domain-pantry)",
  plan: "text-(--brand-domain-plan)",
  garden: "text-(--brand-domain-garden)",
  house: "text-(--brand-domain-house)",
  purchases: "text-(--brand-domain-purchases)",
  finance: "text-(--brand-domain-finance)",
} satisfies Record<WayfindingDomain, string>;

export function domainIconClass(
  domain: WayfindingDomain | null | undefined,
): string {
  return domain ? DOMAIN_ICON_CLASSES[domain] : "";
}

/** The stable wayfinding families used by the Field Guide shell. */
export type { WayfindingDomain };

export type DomainWayfinding = {
  id: WayfindingDomain;
  label: string;
  /** Route roots are kept here so shell and page identity share one taxonomy. */
  routeRoots: readonly string[];
};

const DOMAIN_WAYFINDING = mapRecord(
  WAYFINDING_DOMAINS,
  (domain): DomainWayfinding => ({
    id: domain,
    label: WAYFINDING_DOMAIN_PRESENTATION[domain].label,
    routeRoots: SIDEBAR_SECTIONS.filter(
      (section) => section.domain === domain,
    ).flatMap((section) =>
      section.destinations.map((destination) => destination.route),
    ),
  }),
);

const domainRoutes = Object.values(DOMAIN_WAYFINDING)
  .flatMap((domain) =>
    domain.routeRoots.map((root) => ({ domain: domain.id, root })),
  )
  .sort((left, right) => right.root.length - left.root.length);

const routePath = (pathname: string): string => {
  const path = pathname.split(/[?#]/, 1)[0] || "/";
  const withLeadingSlash = path.startsWith("/") ? path : `/${path}`;
  return withLeadingSlash.length > 1
    ? withLeadingSlash.replace(/\/+$/, "")
    : withLeadingSlash;
};

const matchesRouteRoot = (path: string, root: string) =>
  path === root || path.startsWith(`${root}/`);

/** Return null for utility, home, auth, and otherwise unclassified routes. */
export function domainForRoute(pathname: string): WayfindingDomain | null {
  const path = routePath(pathname);
  const match = domainRoutes.find(({ root }) => matchesRouteRoot(path, root));
  return match?.domain ?? null;
}

/** Product classification intentionally resolves to Pantry. */
export function domainForEntity(entity: Entity): WayfindingDomain | null {
  return entityRoster[entity].domain;
}

export function domainWayfinding(domain: WayfindingDomain): DomainWayfinding {
  return DOMAIN_WAYFINDING[domain];
}

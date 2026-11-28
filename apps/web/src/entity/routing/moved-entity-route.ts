import type { ParsedLocation } from "@tanstack/react-router";

import { generatedBrowserRoutes } from "~/entity/generated/entity-routes.gen";
import { redirectMoved } from "~/lib/moved-route";

/**
 * Route options for a splat route at an entity's former base path
 * (`plantings.$.tsx`). It swaps the former prefix for the entity's declared
 * list path and keeps the rest: the list, `/new`, a record, the search string
 * and the hash. A splat also matches the bare root.
 */
export const movedEntityRoute = (
  formerBasePath: string,
  entity: keyof typeof generatedBrowserRoutes,
) => ({
  beforeLoad: ({ location }: { location: ParsedLocation }): never =>
    redirectMoved(
      `${generatedBrowserRoutes[entity].routes.list}${location.pathname.slice(formerBasePath.length + 1)}`,
      location,
    ),
});

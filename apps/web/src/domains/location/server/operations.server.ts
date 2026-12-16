import type { ActorContext } from "@cubby/schemas/context";
import type { locationFiltersSchema } from "@cubby/schemas/location";
import { locationWithParentNameOut } from "@cubby/schemas/location";
import type { z } from "zod";

import { locationContract } from "~/domains/location/location.contract";
import {
  ensureGlobalUnknownLocation,
  locationSearch,
} from "~/domains/location/server/repo/crud";
import { getLocationsByShortcodes } from "~/domains/location/server/repo/lookup";
import {
  buildLocationTree,
  getLocationInventoryBreakdown,
} from "~/domains/location/server/repo/tree";
import { getLocationValuationSummary } from "~/domains/location/server/repo/valuation";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { recordChange } from "~/server/generic/changes/repo/change";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import {
  readPublicEntityRows,
  readPublicEntityRow,
} from "~/server/generic/derived/service/public-read";
import { bindShortcodeResolver } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export type LocationWorkflowContext = {
  db: Database;
  actorContext: ActorContext;
};

const shortcodes = bindShortcodeResolver("location");
const rosterFilters = (filters: z.infer<typeof locationFiltersSchema>) => ({
  nameFilter: filters.nameFilter,
  itemTypeFilter: filters.itemTypeFilter,
  parentId: filters.parentId,
  parentPresenceFilter: filters.parentPresenceFilter,
  includeSubLocations: filters.includeSubLocations,
  inventoryPresenceFilter: filters.inventoryPresenceFilter,
  productId: filters.productId,
  productPresenceFilter: filters.productPresenceFilter,
});

/** The upsert and source intent share one commit. */
function ensureGlobalUnknownWorkflow(context: LocationWorkflowContext) {
  return withTransactionDatabase(context.db, async (db) => {
    const location = await ensureGlobalUnknownLocation(
      db,
      context.actorContext,
    );
    await recordChange(db, { kind: "source", categories: ["location"] });
    return location;
  });
}

export const locationHandlers = implementOperationDomain(locationContract, {
  makeTree: async (context) =>
    readPublicEntityRows({
      db: context.db,
      entity: "location",
      projection: "detail",
      rows: await buildLocationTree(context.db),
    }),
  valuationSummary: (context) => getLocationValuationSummary(context.db),
  subtree: async (context, input) =>
    readPublicEntityRows({
      db: context.db,
      entity: "location",
      projection: "detail",
      rows: await buildLocationTree(
        context.db,
        await shortcodes.one(context.db, input.shortcode),
      ),
    }),
  inventoryBreakdown: async (context, input) =>
    getLocationInventoryBreakdown(
      context.db,
      await shortcodes.one(context.db, input.shortcode),
    ),
  ensureGlobalUnknown: async (context) =>
    readPublicEntityRow({
      db: context.db,
      entity: "location",
      projection: "detail",
      row: await ensureGlobalUnknownWorkflow(context),
    }),
  getByShortcodes: async (context, input) =>
    publicFieldEnvelopeRows({
      db: context.db,
      entity: "location",
      schema: locationWithParentNameOut,
      rows: await getLocationsByShortcodes(context.db, input.shortcodes),
    }),
  search: (context, input) =>
    locationSearch(
      context.db,
      rosterFilters(input.filters),
      [input.sort],
      input.pagination,
    ),
});

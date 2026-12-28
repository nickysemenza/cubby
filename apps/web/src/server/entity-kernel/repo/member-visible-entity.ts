import { entitySchema } from "@cubby/schemas/entity";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";

const kind = entitySchema.enum;

/**
 * Whether a member may read the `Entity` row aliased `e`: vendor accounts,
 * email, shop orders and member runs belong to one person. Reads that reach a
 * record by code alone need this; without a member, none of those are visible.
 */
export const memberVisibleEntitySql = (member: LedgerPartyId | null) => sql`(
  (e.kind<>${kind.vendorAccount} OR EXISTS(SELECT FROM "VendorAccount" va WHERE va.id=e.id AND ${notDeleted("va")} AND va."ledgerPartyId"=${member}::uuid))
  AND (e.kind<>${kind.email} OR EXISTS(SELECT FROM "Email" m WHERE ${notDeleted("m")} AND m.id=e.id AND m."ledgerPartyId"=${member}::uuid))
  AND (e.kind<>${kind.shopOrder} OR EXISTS(SELECT FROM "ShopOrder" o WHERE ${notDeleted("o")} AND o.id=e.id AND o."ledgerPartyId"=${member}::uuid))
  AND (e.kind<>${kind.run} OR EXISTS(SELECT FROM "Run" r WHERE ${notDeleted("r")} AND r.id=e.id AND (r."ledgerPartyId" IS NULL OR r."ledgerPartyId"=${member}::uuid)))
)`;

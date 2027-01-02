import { entitySchema } from "@cubby/schemas/entity";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { notDeleted } from "~/server/db/helpers/predicates";

const kind = entitySchema.enum;

/**
 * Entities whose live rows belong to a single member (or shared system rows
 * when `Run.ledgerPartyId IS NULL`). Single owner shared by `memberVisibleEntitySql`,
 * Work All records, Work Checklists, and Work Receipts.
 */
export const MEMBER_PRIVATE_ENTITIES = [
  kind.vendorAccount,
  kind.email,
  kind.shopOrder,
  kind.run,
] as const;

export type MemberPrivateEntity = (typeof MEMBER_PRIVATE_ENTITIES)[number];

const MEMBER_PRIVATE_SET: ReadonlySet<string> = new Set(
  MEMBER_PRIVATE_ENTITIES,
);

export const isMemberPrivateEntity = (
  entity: string,
): entity is MemberPrivateEntity => MEMBER_PRIVATE_SET.has(entity);

/**
 * Per-table SQL predicate matching `memberVisibleEntitySql` for direct queries
 * against one of the member-private tables. Returns `undefined` for shared
 * household entities.
 */
export function memberVisibleTableSql(
  entity: string,
  table: PgTable,
  member: LedgerPartyId | null,
): SQL | undefined {
  if (!isMemberPrivateEntity(entity)) return undefined;
  if (entity === kind.run) {
    return member === null
      ? sql`(${table}."ledgerPartyId" IS NULL)`
      : sql`(${table}."ledgerPartyId" IS NULL OR ${table}."ledgerPartyId" = ${member}::uuid)`;
  }
  return member === null
    ? sql`false`
    : sql`(${table}."ledgerPartyId" = ${member}::uuid)`;
}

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

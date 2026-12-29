import type { LedgerPartyId, ProductId } from "@cubby/schemas/identifiers";
import { and, eq, exists, inArray, or, sql } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityLink,
  inventorySet,
  productFit,
  productUse,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

const mergeHold = () =>
  createAppError(
    "CONSTRAINT_VIOLATION",
    "A record being merged has fit judgments, logged wear days, or saved looks. That merge needs an undo that can restore their original attribution.",
  );

/** Caller holds the source Product rows through finalization. */
export async function assertWardrobeProductMergeAllowed(
  tx: DrizzleTransaction,
  donors: ProductId[],
) {
  if (!donors.length) return;
  const blocked = or(
    exists(
      tx
        .select({ id: productFit.id })
        .from(productFit)
        .where(
          and(inArray(productFit.productId, donors), notDeleted(productFit)),
        ),
    ),
    exists(
      tx
        .select({ id: productUse.id })
        .from(productUse)
        .where(
          and(inArray(productUse.productId, donors), notDeleted(productUse)),
        ),
    ),
    exists(
      tx
        .select({ id: entityLink.id })
        .from(entityLink)
        .where(
          and(
            inArray(entityLink.toEntityId, donors),
            eq(entityLink.kind, "inventorySetProduct"),
            notDeleted(entityLink),
          ),
        ),
    ),
  );
  const result = await tx.execute<{ blocked: boolean }>(
    sql`SELECT ${blocked} AS blocked`,
  );
  if (result.rows[0]?.blocked) throw mergeHold();
}

/** Caller holds the source LedgerParty rows through finalization. */
export async function assertWardrobeMemberMergeAllowed(
  tx: DrizzleTransaction,
  donors: LedgerPartyId[],
) {
  if (!donors.length) return;
  const blocked = or(
    exists(
      tx
        .select({ id: productFit.id })
        .from(productFit)
        .where(
          and(inArray(productFit.memberId, donors), notDeleted(productFit)),
        ),
    ),
    exists(
      tx
        .select({ id: productUse.id })
        .from(productUse)
        .where(
          and(inArray(productUse.memberId, donors), notDeleted(productUse)),
        ),
    ),
    exists(
      tx
        .select({ id: inventorySet.id })
        .from(inventorySet)
        .where(
          and(
            inArray(inventorySet.authorMemberId, donors),
            notDeleted(inventorySet),
          ),
        ),
    ),
  );
  const result = await tx.execute<{ blocked: boolean }>(
    sql`SELECT ${blocked} AS blocked`,
  );
  if (result.rows[0]?.blocked) throw mergeHold();
}

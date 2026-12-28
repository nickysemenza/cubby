import type { ActorContext } from "@cubby/schemas/context";
import type { InventoryId, ProductId } from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { categoryFeatureSql } from "~/domains/product-category/server/repo/category-feature";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import type { Database, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { liveProductAndLocation } from "~/server/db/computed/inventory-placement";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  decision,
  inventoryEntry,
  inventoryWardrobeCare,
  ledgerParty,
  product,
  task,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import { loadEffectiveInventoryOwnership } from "./ownership";

export const wardrobeStale = () =>
  createAppError(
    "INVENTORY_STALE",
    "Wardrobe changed. Refresh the item and try again.",
  );

export const wardrobeHold = (message: string) =>
  createAppError("CONSTRAINT_VIOLATION", message);

export async function requireWardrobeMember(
  tx: DrizzleTransaction,
  actor: ActorContext,
) {
  const member = await currentMemberLedgerParty(tx, actor);
  const [current] = member
    ? await tx
        .select({ id: ledgerParty.id })
        .from(ledgerParty)
        .where(
          and(
            eq(ledgerParty.id, member.id),
            eq(ledgerParty.userId, actor.userId),
            notDeleted(ledgerParty),
          ),
        )
        .for("share")
    : [];
  if (!current || !member || actor.channel === "system")
    throw wardrobeHold("Sign in as a household member to edit Wardrobe.");
  return member;
}

const wardrobeProductFields = [
  "name",
  "garmentType",
  "colorFamily",
  "secondaryColorFamily",
  "colorSwatchHex",
  "size",
  "brandId",
] as const;

export const wardrobeRevision = (table: PgTable) =>
  sql<string>`${table}.${sql.identifier("xmin")}::text`;

const assignmentSubject = (id: ProductId) => recordScopeKey("product", id);

/** Latest decision per field, including releases and same-value reassignments. */
export async function loadWardrobeAssignments(db: Database, ids: ProductId[]) {
  return getDb(db)
    .selectDistinctOn([decision.subject, decision.slot], {
      id: decision.id,
      subject: decision.subject,
      slot: decision.slot,
      kind: decision.kind,
      value: decision.value,
      proposalHash: decision.proposalHash,
    })
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        inArray(decision.subject, ids.map(assignmentSubject)),
        inArray(decision.slot, wardrobeProductFields),
      ),
    )
    .orderBy(
      decision.subject,
      decision.slot,
      sql`${decision.at} DESC`,
      sql`${decision.id} DESC`,
    );
}

/**
 * The read and write paths share the version. It covers the product, complete
 * variant impact, source stock including a pending tombstone, the care row,
 * and its reminder's revision. Callers on the write path already hold locks.
 */
export async function loadWardrobeVersions(db: Database, ids: InventoryId[]) {
  if (!ids.length) return new Map<InventoryId, string>();
  const query = getDb(db);
  const productIds = query
    .select({ productId: inventoryEntry.productId })
    .from(inventoryEntry)
    .where(inArray(inventoryEntry.id, ids));
  const rows = await query
    .select({
      stock: inventoryEntry,
      stockRevision: wardrobeRevision(inventoryEntry),
      care: inventoryWardrobeCare,
      reminder: { dueDate: task.dueDate, deletedAt: task.deletedAt },
      productRevision: wardrobeRevision(product),
      variant: {
        name: product.name,
        garmentType: product.garmentType,
        colorFamily: product.colorFamily,
        secondaryColorFamily: product.secondaryColorFamily,
        colorSwatchHex: product.colorSwatchHex,
        size: product.size,
        brandId: product.brandId,
        color: product.color,
      },
      productDeletedAt: product.deletedAt,
      careRevision: sql<string | null>`${inventoryWardrobeCare}.xmin::text`,
      reminderRevision: wardrobeRevision(task),
      feature: effectiveFieldSql("productCategory", "feature", {
        id: sql`${product.categoryId}`,
      }),
    })
    .from(inventoryEntry)
    .innerJoin(product, eq(inventoryEntry.productId, product.id))
    .leftJoin(
      inventoryWardrobeCare,
      eq(inventoryWardrobeCare.inventoryEntryId, inventoryEntry.id),
    )
    .leftJoin(task, eq(task.id, inventoryWardrobeCare.reminderTaskId))
    .where(
      and(
        inArray(inventoryEntry.productId, productIds),
        or(notDeleted(inventoryEntry), inArray(inventoryEntry.id, ids)),
      ),
    )
    .orderBy(asc(inventoryEntry.id));
  const variants = [...new Set(rows.map(({ stock }) => stock.productId))];
  const owners = await loadEffectiveInventoryOwnership(
    db,
    rows.map(({ stock }) => stock),
  );
  const assignments = await loadWardrobeAssignments(db, variants);
  const impact = new Map<ProductId, unknown[]>();
  for (const { stock, stockRevision } of rows) {
    if (stock.deletedAt) continue;
    const siblings = impact.get(stock.productId) ?? [];
    siblings.push([
      stock.id,
      stockRevision,
      owners.get(stock.id)?.effectiveOwner?.id ?? null,
    ]);
    impact.set(stock.productId, siblings);
  }
  const requested = new Set(ids);
  return new Map(
    await Promise.all(
      rows.flatMap((row) => {
        if (!requested.has(row.stock.id)) return [];
        const {
          stock,
          stockRevision,
          productRevision,
          productDeletedAt,
          careRevision,
          reminderRevision,
          feature,
        } = row;
        return [
          sha256CanonicalJson(
            jsonSnapshot.parse({
              id: stock.id,
              stockRevision,
              stock,
              productRevision,
              variant: row.variant,
              productDeletedAt,
              careRevision,
              care: row.care,
              reminderRevision,
              reminder: row.reminder,
              feature,
              owner: owners.get(stock.id)?.evidenceFingerprint,
              impact: impact.get(stock.productId),
              assignments: assignments
                .filter(
                  ({ subject }) =>
                    subject === assignmentSubject(stock.productId),
                )
                .map(({ id }) => id),
            }),
          ).then((version) => [stock.id, version] as const),
        ];
      }),
    ),
  );
}

export async function lockWardrobeProducts(
  tx: DrizzleTransaction,
  ids: ProductId[],
) {
  return tx
    .select()
    .from(product)
    .where(inArray(product.id, ids))
    .orderBy(asc(product.id))
    .for("update");
}

export async function lockWardrobeStock(
  tx: DrizzleTransaction,
  ids: ProductId[],
  include: InventoryId[],
) {
  return tx
    .select()
    .from(inventoryEntry)
    .where(
      and(
        inArray(inventoryEntry.productId, ids),
        or(notDeleted(inventoryEntry), inArray(inventoryEntry.id, include)),
      ),
    )
    .orderBy(asc(inventoryEntry.id))
    .for("update");
}

export async function assertWardrobeStock(
  tx: DrizzleTransaction,
  id: InventoryId,
  productId: ProductId,
) {
  const [entry] = await tx
    .select({ id: inventoryEntry.id })
    .from(inventoryEntry)
    .innerJoin(product, eq(product.id, inventoryEntry.productId))
    .where(
      and(
        eq(inventoryEntry.id, id),
        eq(inventoryEntry.productId, productId),
        eq(inventoryEntry.placement, "stock"),
        notDeleted(inventoryEntry),
        liveProductAndLocation(),
        categoryFeatureSql(sql`${product.categoryId}`, "apparel"),
      ),
    );
  if (!entry) throw wardrobeStale();
}

/** Freeze independent Task edits before checking the stock's displayed version. */
export async function lockWardrobeReminders(
  tx: DrizzleTransaction,
  ids: InventoryId[],
) {
  await tx
    .select({ id: task.id })
    .from(task)
    .innerJoin(
      inventoryWardrobeCare,
      eq(inventoryWardrobeCare.reminderTaskId, task.id),
    )
    .where(inArray(inventoryWardrobeCare.inventoryEntryId, ids))
    .orderBy(asc(task.id))
    .for("update", { of: task });
}
